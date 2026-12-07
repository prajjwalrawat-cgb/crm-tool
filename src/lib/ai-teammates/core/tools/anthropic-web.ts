import 'server-only';

import Anthropic from '@anthropic-ai/sdk';

import { fastModel } from '../constants';
import { costUsd } from '../cost';
import type { LlmCreate, LlmUsage } from '../llm';
import type { ResearchProvider, ResearchSource, ResearchSubject } from './types';

let client: Anthropic | undefined;
const defaultCreate: LlmCreate = (p, o) => {
  client ??= new Anthropic();
  return client.messages.stream(p, o).finalMessage();
};

/** SDK 0.94 has no types for the 20260318 web tool variants; narrow local shape, cast once below. */
type WebTool = { type: 'web_search_20260318' | 'web_fetch_20260318'; name: 'web_search' | 'web_fetch'; max_uses: number };

const SYSTEM =
  'You are a sales-research assistant. Use web search and fetch to gather public facts about the company. ' +
  'Finish with a short plain-text note of what you found. Do not speculate.';

function buildPrompt(s: ResearchSubject): string {
  const who = [s.personName, s.personTitle].filter(Boolean).join(', ');
  return [
    `Research this company for a sales team: ${s.companyName}${s.domain ? ` (website: ${s.domain})` : ''}.`,
    who ? `Key contact (public role only): ${who}.` : '',
    'Find: recent news; expansions, new plants and projects; leadership changes; hiring and technology signals;',
    'and, if this is an industrial account, any regulatory or safety incidents.',
    'Prefer sources from the last 12 months. Cite every source.',
  ]
    .filter(Boolean)
    .join('\n');
}

type Block = { type?: string; content?: unknown; text?: unknown; citations?: unknown };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

const MAX_TEXT = 8_000;

/** Lowercase host, drop hash and trailing slash. */
function normUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    return u.toString().replace(/\/+$/, '');
  } catch {
    return raw.trim().toLowerCase().replace(/#.*$/, '').replace(/\/+$/, '');
  }
}

function parseBlocks(blocks: unknown[], now: string): { sources: ResearchSource[]; note: string } {
  const map = new Map<string, ResearchSource>();
  let note = '';
  const addSearch = (url: string, title: string | null, snippet: string | null) => {
    const key = normUrl(url);
    const cur = map.get(key);
    if (!cur) {
      map.set(key, { url, title, text: (snippet ?? title ?? '').slice(0, MAX_TEXT), fetchedAt: now, kind: 'search' });
      return;
    }
    if (cur.kind === 'website') return; // fetched text wins
    if (title) cur.title = title;
    if (snippet && !cur.text.includes(snippet)) {
      cur.text = (cur.text && cur.text !== cur.title && cur.text !== title ? `${cur.text}
${snippet}` : snippet).slice(0, MAX_TEXT);
    }
  };
  for (const b of blocks as Block[]) {
    if (!isObj(b)) continue;
    if (b.type === 'text') {
      if (typeof b.text === 'string') note += b.text;
      if (Array.isArray(b.citations)) {
        for (const c of b.citations) {
          if (!isObj(c)) continue;
          const url = str(c.url);
          if (url) addSearch(url, str(c.title), str(c.cited_text));
        }
      }
    } else if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
      for (const r of b.content) {
        if (!isObj(r) || r.type !== 'web_search_result') continue;
        const url = str(r.url);
        if (url) addSearch(url, str(r.title), null);
      }
    } else if (b.type === 'web_fetch_tool_result' && isObj(b.content) && b.content.type === 'web_fetch_result') {
      const c = b.content;
      const url = str(c.url);
      const doc = isObj(c.content) ? c.content : null;
      const src = doc && isObj(doc.source) ? doc.source : null;
      const text = src && src.type === 'text' ? str(src.data) : null; // PDFs arrive as base64: skip
      if (!url || !text) continue;
      map.set(normUrl(url), { url, title: doc ? str(doc.title) : null, text: text.slice(0, MAX_TEXT), fetchedAt: str(c.retrieved_at) ?? now, kind: 'website' });
    }
    // anything else, including error objects in `content`, is skipped
  }
  return { sources: [...map.values()], note: note.trim() };
}

export class AnthropicWebSearchProvider implements ResearchProvider {
  readonly id = 'anthropic-web';
  private readonly create: LlmCreate;
  private readonly model: string;
  private readonly maxSearches: number;

  constructor(opts: { create?: LlmCreate; model?: string; maxSearches?: number } = {}) {
    this.create = opts.create ?? defaultCreate;
    this.model = opts.model ?? fastModel();
    this.maxSearches = opts.maxSearches ?? 5;
  }

  async gather(subject: ResearchSubject, opts: { signal?: AbortSignal }): Promise<{ sources: ResearchSource[]; usage?: Partial<LlmUsage>; note?: string }> {
    if (!subject.companyName.trim()) return { sources: [] };
    const tools: WebTool[] = [
      { type: 'web_search_20260318', name: 'web_search', max_uses: this.maxSearches },
      { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 5 },
    ];
    const params = {
      model: this.model,
      max_tokens: 8_000,
      system: SYSTEM,
      messages: [{ role: 'user', content: buildPrompt(subject) }],
      tools,
    } as unknown as Anthropic.MessageCreateParamsNonStreaming;

    const t0 = Date.now();
    const res = await this.create(params, opts.signal ? { signal: opts.signal } : {});
    const u = res.usage;
    const counts = {
      inputTokens: u?.input_tokens ?? 0,
      outputTokens: u?.output_tokens ?? 0,
      cacheReadTokens: u?.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
      webSearchUses: u?.server_tool_use?.web_search_requests ?? 0,
    };
    const usage: Partial<LlmUsage> = {
      model: res.model || this.model,
      ...counts,
      latencyMs: Date.now() - t0,
      costUsd: costUsd(this.model, counts),
    };
    // A refusal yields nothing usable; pause_turn returns what was gathered so far.
    if (res.stop_reason === 'refusal') return { sources: [], usage };
    const parsed = parseBlocks(res.content ?? [], new Date().toISOString());
    return { sources: parsed.sources, usage, ...(parsed.note && { note: parsed.note }) };
  }
}
