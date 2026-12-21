import 'server-only';

import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';

import { answerText } from '@/lib/prospects/import/parse';

import { costUsd } from './cost';

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
/**
 * Wall-clock budget for one callStructured (both the first call and the
 * validation retry, including SDK retries). Vedaa's research step runs inside
 * an Inngest function with maxDuration 300s and spends up to 90s on providers
 * first: 90s + 150s leaves ~60s for context, DB writes and finishRun.
 */
export const LLM_TIMEOUT_MS = 150_000;

/** Haiku has no server-side refusal fallback. */
const supportsServerFallback = (model: string) => !model.startsWith('claude-haiku');

export type LlmCreate = (p: Anthropic.MessageCreateParamsNonStreaming, o?: Anthropic.RequestOptions) => Promise<Anthropic.Message>;

export type LlmUsage = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  webSearchUses: number;
  latencyMs: number;
  costUsd: number;
};

export type StructuredResult<T> =
  | { ok: true; data: T; usage: LlmUsage; raw: Anthropic.Message }
  | { ok: false; error: 'refusal' | 'max_tokens' | 'invalid_output' | 'api_error'; retryable: boolean; message: string; usage: LlmUsage };

let client: Anthropic | undefined;
const defaultCreate: LlmCreate = (p, o) => {
  client ??= new Anthropic();
  return client.messages.stream(p, o).finalMessage();
};

type Counts = Omit<LlmUsage, 'model' | 'latencyMs' | 'costUsd'>;
const zeroCounts = (): Counts => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, webSearchUses: 0 });

function addUsage(c: Counts, m: Anthropic.Message) {
  const u = m.usage;
  c.inputTokens += u?.input_tokens ?? 0;
  c.outputTokens += u?.output_tokens ?? 0;
  c.cacheReadTokens += u?.cache_read_input_tokens ?? 0;
  c.cacheWriteTokens += u?.cache_creation_input_tokens ?? 0;
  c.webSearchUses += u?.server_tool_use?.web_search_requests ?? 0;
}

const issuesText = (e: z.ZodError) => e.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');

export async function callStructured<T>(args: {
  model: string;
  system: string;
  cacheableBlocks?: string[];
  user: string;
  schema: z.ZodType<T>;
  tools?: Anthropic.ToolUnion[];
  maxTokens?: number;
  effort?: 'low' | 'medium' | 'high';
  create?: LlmCreate;
}): Promise<StructuredResult<T>> {
  const create = args.create ?? defaultCreate;
  const fallback = supportsServerFallback(args.model);
  const texts = [args.system, ...(args.cacheableBlocks ?? [])];
  const system: Anthropic.TextBlockParam[] = texts.map((text, i) =>
    i === texts.length - 1 ? { type: 'text', text, cache_control: { type: 'ephemeral' } } : { type: 'text', text },
  );
  const format: Anthropic.JSONOutputFormat = { type: 'json_schema', schema: zodOutputFormat(args.schema).schema };
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: args.user }];

  // `timeout` is the SDK's per-request option, but it stops at the response
  // headers; the shared deadline signal also bounds the streamed body and any
  // SDK retries, across both attempts.
  const deadline = AbortSignal.timeout(LLM_TIMEOUT_MS);
  const counts = zeroCounts();
  let model = args.model; // reported label only
  let cost = 0; // each call priced by the requested model
  const t0 = Date.now();
  const usage = (): LlmUsage => ({ model, ...counts, latencyMs: Date.now() - t0, costUsd: Math.round(cost * 1e6) / 1e6 });
  const fail = (error: 'refusal' | 'max_tokens' | 'invalid_output' | 'api_error', retryable: boolean, message: string): StructuredResult<T> => ({
    ok: false,
    error,
    retryable,
    message,
    usage: usage(),
  });

  const call = () => {
    const params = {
      model: args.model,
      max_tokens: args.maxTokens ?? 16_000,
      system,
      messages,
      output_config: { effort: args.effort ?? 'medium', format },
      ...(args.tools && { tools: args.tools }),
      ...(fallback && { fallbacks: 'default' as const }),
    } as Anthropic.MessageCreateParamsNonStreaming;
    const opts: Anthropic.RequestOptions = { timeout: LLM_TIMEOUT_MS, signal: deadline };
    return create(params, fallback ? { ...opts, headers: { 'anthropic-beta': FALLBACK_BETA } } : opts);
  };

  let raw: Anthropic.Message | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Anthropic.Message;
    try {
      res = await call();
    } catch (err) {
      // Our deadline fired (the SDK reports it as a user abort): a timeout, so retryable.
      if (deadline.aborted) return fail('api_error', true, `Claude call timed out after ${LLM_TIMEOUT_MS / 1000}s`);
      const busy =
        err instanceof Anthropic.RateLimitError || err instanceof Anthropic.InternalServerError || err instanceof Anthropic.APIConnectionError;
      const retryable = busy || !(err instanceof Anthropic.APIError);
      return fail('api_error', retryable, err instanceof Error ? err.message : 'Claude call failed');
    }
    raw = res;
    const before = { ...counts };
    addUsage(counts, res);
    cost += costUsd(args.model, {
      inputTokens: counts.inputTokens - before.inputTokens,
      outputTokens: counts.outputTokens - before.outputTokens,
      cacheReadTokens: counts.cacheReadTokens - before.cacheReadTokens,
      cacheWriteTokens: counts.cacheWriteTokens - before.cacheWriteTokens,
      webSearchUses: counts.webSearchUses - before.webSearchUses,
    });
    if (res.model) model = res.model;

    // stop_reason first: a refused or truncated answer is never parsed.
    if (res.stop_reason === 'refusal') return fail('refusal', false, 'The model declined to answer.');
    if (res.stop_reason === 'pause_turn') return fail('api_error', true, 'pause_turn');
    if (res.stop_reason === 'max_tokens' || (res.stop_reason as string) === 'model_context_window_exceeded') return fail('max_tokens', false, 'The answer was cut off (max_tokens).');

    const text = answerText(res.content ?? []);
    let problem: string;
    try {
      const parsed = args.schema.safeParse(JSON.parse(text));
      if (parsed.success) return { ok: true, data: parsed.data, usage: usage(), raw: res };
      problem = issuesText(parsed.error);
    } catch {
      problem = 'The answer was not valid JSON.';
    }
    if (attempt === 1) return fail('invalid_output', true, problem);
    messages.push({ role: 'assistant', content: text || '(empty)' });
    messages.push({ role: 'user', content: `Your answer failed validation:\n${problem}\nReturn corrected JSON only.` });
  }
  return fail('invalid_output', true, raw ? 'invalid output' : 'no response');
}
