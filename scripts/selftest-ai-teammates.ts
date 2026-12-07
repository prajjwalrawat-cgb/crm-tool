/**
 * Pure self-test for AI Teammates (no DB, no network, no Claude).
 *
 *   npx tsx --require ./scripts/_shim-server-only.cjs scripts/selftest-ai-teammates.ts
 */
process.env.DATABASE_URL ||= 'postgres://unused:unused@127.0.0.1:1/unused';
process.env.ANTHROPIC_API_KEY = '';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail !== undefined ? `  ${JSON.stringify(detail)}` : ''}`);
}

async function sectionLlm() {
  const { z } = await import('zod');
  const { callStructured } = await import('../src/lib/ai-teammates/core/llm');
  const { costUsd } = await import('../src/lib/ai-teammates/core/cost');
  type Msg = import('@anthropic-ai/sdk').default.Message;
  type Params = import('@anthropic-ai/sdk').default.MessageCreateParamsNonStreaming;

  const msg = (text: string, o: { stop?: string; inTok?: number; outTok?: number } = {}) =>
    ({
      id: 'm',
      type: 'message',
      role: 'assistant',
      model: 'stub',
      stop_reason: o.stop ?? 'end_turn',
      content: [{ type: 'text', text }],
      usage: { input_tokens: o.inTok ?? 10, output_tokens: o.outTok ?? 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: null },
    }) as unknown as Msg;
  const stub = (answers: Msg[]) => {
    const calls: Params[] = [];
    const create = async (p: Params) => {
      calls.push(structuredClone(p));
      return answers[Math.min(calls.length - 1, answers.length - 1)]!;
    };
    return { calls, create };
  };
  const schema = z.object({ x: z.number() });
  const base = { model: 'claude-sonnet-5-5', system: 'sys', user: 'hello', schema };

  const a = stub([msg('{"x":1}')]);
  const ra = await callStructured({ ...base, create: a.create });
  check('llm: valid json first try', a.calls.length === 1 && ra.ok && ra.data.x === 1, ra);

  const b = stub([msg('{"x":"no"}', { inTok: 10, outTok: 5 }), msg('{"x":2}', { inTok: 20, outTok: 7 })]);
  const rb = await callStructured({ ...base, create: b.create });
  const last = b.calls[1]?.messages.at(-1);
  check(
    'llm: invalid json retried once with errors',
    b.calls.length === 2 && rb.ok && rb.data.x === 2 && last?.role === 'user' && JSON.stringify(last.content).includes('failed validation') && rb.usage.inputTokens === 30 && rb.usage.outputTokens === 12 && b.calls[1]?.messages.at(-2)?.role === 'assistant' && JSON.stringify(b.calls[1]?.messages.at(-2)?.content).includes('no'),
    { n: b.calls.length, rb },
  );

  const c = stub([msg('{"x":"no"}')]);
  const rc = await callStructured({ ...base, create: c.create });
  check('llm: still invalid -> invalid_output', c.calls.length === 2 && !rc.ok && rc.error === 'invalid_output', rc);

  const d2 = stub([msg('', { stop: 'refusal' })]);
  const rd = await callStructured({ ...base, create: d2.create });
  check('llm: refusal not parsed', d2.calls.length === 1 && !rd.ok && rd.error === 'refusal' && rd.retryable === false, rd);

  const e = stub([msg('{"x":1}')]);
  await callStructured({ ...base, cacheableBlocks: ['ctx1', 'ctx2'], create: e.create });
  const sys = e.calls[0]?.system as Array<{ text: string; cache_control?: { type: string } }>;
  check(
    'llm: cache_control on last cacheable block',
    Array.isArray(sys) && sys.length === 3 && sys.at(-1)?.cache_control?.type === 'ephemeral' && !JSON.stringify(sys).includes('hello'),
    sys,
  );

  const f = stub([msg('{"x":1}')]);
  await callStructured({ ...base, model: 'claude-haiku-5-5', create: f.create });
  const g = stub([msg('{"x":1}')]);
  await callStructured({ ...base, create: g.create });
  check(
    'llm: haiku has no fallbacks',
    !('fallbacks' in (f.calls[0] ?? {})) && (g.calls[0] as unknown as { fallbacks?: string }).fallbacks === 'default',
  );

  const total = costUsd('claude-sonnet-5-5', { inputTokens: 1e6, outputTokens: 1e5, cacheReadTokens: 1e6, cacheWriteTokens: 0, webSearchUses: 3 });
  check('llm: cost', Math.abs(total - (2 + 1 + 0.1 + 0.03)) < 1e-9, total);
  check('llm: cost cache write 1.25x + unknown model as sonnet', costUsd('mystery', { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1e6, webSearchUses: 0 }) === 2.5);
  const h1 = { inputTokens: 1e6, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, webSearchUses: 0 };
  check('llm: dated haiku id prices as haiku', costUsd('claude-haiku-5-5-20261201', h1) === 0.1, costUsd('claude-haiku-5-5-20261201', h1));
  const ms = (model: string, text: string) => ({ ...msg(text, { inTok: 1e6, outTok: 0 }), model }) as unknown as Msg;
  const hh = stub([ms('claude-sonnet-5-5', '{"x":1}')]);
  const rh = await callStructured({ ...base, model: 'claude-haiku-5-5', create: hh.create });
  check('llm: priced by requested model, not response model', rh.ok && rh.usage.costUsd === 0.1 && rh.usage.model === 'claude-sonnet-5-5', rh.usage);

  const pz = stub([msg('', { stop: 'pause_turn' })]);
  const rpz = await callStructured({ ...base, create: pz.create });
  check('llm: pause_turn retryable, no correction call', pz.calls.length === 1 && !rpz.ok && rpz.error === 'api_error' && rpz.retryable === true && rpz.message === 'pause_turn', rpz);
  const cw = stub([msg('{"x":1}', { stop: 'model_context_window_exceeded' })]);
  const rcw = await callStructured({ ...base, create: cw.create });
  check('llm: context window exceeded not parsed', cw.calls.length === 1 && !rcw.ok && rcw.error === 'max_tokens' && rcw.retryable === false, rcw);
}

async function sectionPrompts() {
  const { contentHash, idempotencyKey } = await import('../src/lib/ai-teammates/core/runs');
  const { loadPrompt } = await import('../src/lib/ai-teammates/core/prompts');
  const h1 = contentHash([{ b: 1, a: 2 }, 'x']);
  const h2 = contentHash([{ a: 2, b: 1 }, 'x']);
  check('contentHash stable', h1 === h2 && /^[0-9a-f]{16}$/.test(h1) && contentHash([{ a: 3 }]) !== h1, { h1, h2 });
  check('idempotencyKey format', idempotencyKey('vedaa', 'research', 'e1', 'h') === 'vedaa:research:e1:h');
  const p = loadPrompt('vedaa/prompts/research.md');
  check('loadPrompt version', /^vedaa-research@\d+$/.test(p.version) && p.text.length > 0 && !p.text.includes('version:'), p);
  check('loadPrompt cached', loadPrompt('vedaa/prompts/research.md') === p);
  let threw = false;
  try {
    loadPrompt('vedaa/prompts/does-not-exist.md');
  } catch {
    threw = true;
  }
  check('loadPrompt missing file throws', threw);
}

async function sectionPii() {
  const { toResearchSubject } = await import('../src/lib/ai-teammates/core/tools/types');
  const { AnthropicWebSearchProvider } = await import('../src/lib/ai-teammates/core/tools/anthropic-web');
  type Msg = import('@anthropic-ai/sdk').default.Message;
  type Params = import('@anthropic-ai/sdk').default.MessageCreateParamsNonStreaming;

  const input = {
    companyName: 'Acme',
    domain: 'acme.in',
    personName: 'Ravi',
    personTitle: 'CFO',
    phone: '+91 98765 43210',
    email: 'ravi@gmail.com',
    notes: 'secret note',
    transcript: 'call transcript',
  };
  const subj = toResearchSubject(input);
  check('toResearchSubject strips PII', Object.keys(subj).sort().join(',') === 'companyName,domain,personName,personTitle', subj);
  check('domain that is an email dropped', toResearchSubject({ companyName: 'A', domain: 'ravi@acme.in' }).domain === null);
  check('domain that is a phone dropped', toResearchSubject({ companyName: 'A', domain: '+91 98765 43210' }).domain === null);
  check('personName email/phone nulled', toResearchSubject({ companyName: 'A', personName: 'ravi@gmail.com' }).personName === null && toResearchSubject({ companyName: 'A', personName: '98765 43210' }).personName === null);
  check('fields trimmed to 200', toResearchSubject({ companyName: 'x'.repeat(300) }).companyName.length === 200);

  const mk = (content: unknown[], o: { stop?: string; ws?: number } = {}) =>
    ({
      id: 'm', type: 'message', role: 'assistant', model: 'stub', stop_reason: o.stop ?? 'end_turn', content,
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: o.ws ?? 0 } },
    }) as unknown as Msg;
  const stub = (m: Msg) => {
    const calls: Params[] = [];
    return { calls, create: async (p: Params) => (calls.push(structuredClone(p)), m) };
  };

  const s1 = stub(mk([]));
  await new AnthropicWebSearchProvider({ create: s1.create }).gather(subj, {});
  const payload = JSON.stringify(s1.calls[0]);
  check('web provider payload has no PII', !payload.includes('98') && !payload.includes('gmail') && !payload.includes('secret note') && payload.includes('Acme') && payload.includes('acme.in'), payload.slice(0, 200));
  const tools = (s1.calls[0]?.tools ?? []) as unknown as { type: string; max_uses: number }[];
  check('web provider tools', tools.some((t) => t.type === 'web_search_20260318' && t.max_uses === 5) && tools.some((t) => t.type === 'web_fetch_20260318' && t.max_uses === 5));
  check('web provider no fallbacks/forced tool_choice', !('fallbacks' in (s1.calls[0] as object)) && !('tool_choice' in (s1.calls[0] as object)));

  const s2 = stub(
    mk(
      [
        { type: 'web_search_tool_result', tool_use_id: 'a', content: [
          { type: 'web_search_result', url: 'https://n.example/1', title: 'One', page_age: null, encrypted_content: 'x' },
          { type: 'web_search_result', url: 'https://n.example/2', title: 'Two', page_age: null, encrypted_content: 'y' } ] },
        { type: 'web_search_tool_result', tool_use_id: 'b', content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } },
      ],
      { ws: 2 },
    ),
  );
  const r2 = await new AnthropicWebSearchProvider({ create: s2.create }).gather(subj, {});
  check('web provider parses results and skips errors', r2.sources.length === 2 && r2.sources[0]?.kind === 'search', r2.sources);
  check('web provider usage', r2.usage?.webSearchUses === 2 && (r2.usage?.costUsd ?? 0) > 0.02, r2.usage);

  const s3 = stub(
    mk([
      { type: 'web_fetch_tool_result', tool_use_id: 'c', content: { type: 'web_fetch_result', url: 'https://acme.in', retrieved_at: '2026-01-01T00:00:00Z', content: { type: 'document', title: 'Home', source: { type: 'text', media_type: 'text/plain', data: 'We build pumps' } } } },
      { type: 'web_fetch_tool_result', tool_use_id: 'd', content: { type: 'web_fetch_tool_error', error_code: 'url_not_accessible' } },
    ]),
  );
  const r3 = await new AnthropicWebSearchProvider({ create: s3.create }).gather(subj, {});
  check('web provider parses fetch results', r3.sources.length === 1 && r3.sources[0]?.kind === 'website' && r3.sources[0].text === 'We build pumps', r3.sources);

  const s4 = stub(mk([{ type: 'web_search_tool_result', tool_use_id: 'a', content: [{ type: 'web_search_result', url: 'https://x.example', title: 'X', page_age: null, encrypted_content: 'x' }] }], { stop: 'refusal' }));
  const r4 = await new AnthropicWebSearchProvider({ create: s4.create }).gather(subj, {});
  check('refusal -> no sources', r4.sources.length === 0);
  // fix round 1
  const s5 = stub(mk([
    { type: 'web_search_tool_result', tool_use_id: 'a', content: [{ type: 'web_search_result', url: 'https://n.example/1/', title: 'One', page_age: null, encrypted_content: 'x' }] },
    { type: 'text', text: 'Acme is expanding.', citations: [{ type: 'web_search_result_location', url: 'https://N.example/1#frag', title: 'One title', cited_text: 'Acme opens new plant', encrypted_index: 'i' }] },
    { type: 'text', text: ' Hiring up.', citations: [{ type: 'web_search_result_location', url: 'https://other.example/', title: 'Other', cited_text: 'Hiring 200', encrypted_index: 'j' }] },
  ]));
  const r5 = await new AnthropicWebSearchProvider({ create: s5.create }).gather(subj, {});
  const one = r5.sources.find((x) => x.url.includes('n.example'));
  check('citations merged into same-url source', r5.sources.length === 2 && !!one && one.text.includes('Acme opens new plant') && one.title === 'One title', r5.sources);
  check('note returned', r5.note === 'Acme is expanding. Hiring up.', r5.note);

  const s6 = stub(mk([{ type: 'web_fetch_tool_result', tool_use_id: 'c', content: { type: 'web_fetch_result', url: 'https://acme.in/a.pdf', retrieved_at: 't', content: { type: 'document', title: 'P', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0x' } } } }]));
  const r6 = await new AnthropicWebSearchProvider({ create: s6.create }).gather(subj, {});
  check('base64 pdf fetch skipped', r6.sources.length === 0, r6.sources);

  const fetchBlk = (url: string, data: string) => ({ type: 'web_fetch_tool_result', tool_use_id: 'f', content: { type: 'web_fetch_result', url, retrieved_at: 't', content: { type: 'document', title: 'F', source: { type: 'text', media_type: 'text/plain', data } } } });
  const searchBlk = (url: string) => ({ type: 'web_search_tool_result', tool_use_id: 's', content: [{ type: 'web_search_result', url, title: 'S', page_age: null, encrypted_content: 'x' }] });
  for (const order of ['search-first', 'fetch-first']) {
    const blocks = order === 'search-first' ? [searchBlk('https://Acme.in/page/'), fetchBlk('https://acme.in/page#x', 'FETCHED')] : [fetchBlk('https://acme.in/page#x', 'FETCHED'), searchBlk('https://Acme.in/page/')];
    const r = await new AnthropicWebSearchProvider({ create: stub(mk(blocks)).create }).gather(subj, {});
    check(`dedupe prefers fetched text (${order})`, r.sources.length === 1 && r.sources[0]?.text === 'FETCHED' && r.sources[0].kind === 'website', r.sources);
  }
  const r7 = await new AnthropicWebSearchProvider({ create: stub(mk([fetchBlk('https://acme.in/big', 'x'.repeat(50_000))])).create }).gather(subj, {});
  check('fetch text capped at 8000', r7.sources[0]?.text.length === 8000);

  const s8 = stub(mk([]));
  const r8 = await new AnthropicWebSearchProvider({ create: s8.create }).gather(toResearchSubject({ companyName: '  ' }), {});
  check('empty companyName -> no call', r8.sources.length === 0 && s8.calls.length === 0);
}

async function main() {
  const { AgentSettingsSchema } = await import('../src/lib/ai-teammates/core/settings');
  const c = await import('../src/lib/ai-teammates/core/constants');

  const d = AgentSettingsSchema.parse({});
  check('settings defaults', d.idleDays === 7 && d.autofillEmptyFields === false && d.firstTouchEnabled === false, d);
  check(
    'settings defaults: every skill disabled + draft_only',
    c.SKILLS.every((k) => d.skills[k]?.enabled === false && d.skills[k]?.autonomy === 'draft_only'),
    d.skills,
  );
  check(
    'settings defaults: vedaa triggers on',
    (['lead_created', 'csv_import', 'manual', 'scheduled_refresh'] as const).every((t) => d.triggers[t] === true),
    d.triggers,
  );
  check('idleDays out of range rejected', !AgentSettingsSchema.safeParse({ idleDays: 0 }).success);
  check('idleDays 61 rejected', !AgentSettingsSchema.safeParse({ idleDays: 61 }).success);
  check('dailyCostCapUsd bounds', AgentSettingsSchema.safeParse({ dailyCostCapUsd: 5 }).success && !AgentSettingsSchema.safeParse({ dailyCostCapUsd: 0.1 }).success && !AgentSettingsSchema.safeParse({ dailyCostCapUsd: 501 }).success);
  check('partial skills fill defaults', AgentSettingsSchema.parse({ skills: { research: { enabled: true } } }).skills.enrich.autonomy === 'draft_only');
  check('bad autonomy rejected', !AgentSettingsSchema.safeParse({ skills: { research: { enabled: true, autonomy: 'yolo' } } }).success);
  const p = c.MODEL_PRICES['claude-sonnet-5-5'];
  check('prices', p?.in === 2 && p?.out === 10 && p?.cacheRead === 0.1, p);
  const h = c.MODEL_PRICES['claude-haiku-5-5'];
  check('prices haiku', h?.in === 0.1 && h?.out === 0.5 && h?.cacheRead === 0.01, h);
  check('constants', c.VEDAA_ACTOR === 'agent:vedaa' && c.DIYAA_ACTOR === 'agent:diyaa' && c.WEB_SEARCH_USD_PER_USE === 0.01);
  check('skills/triggers', c.SKILLS.length === 6 && c.TRIGGERS.length === 10);
  check('display', c.AGENT_KEYS.every((k) => c.AGENT_DISPLAY[k].avatar === `/agents/${k}.svg`));
  delete process.env.AGENT_MODEL_REASONING;
  delete process.env.AGENT_MODEL_FAST;
  check('model defaults', c.reasoningModel() === 'claude-sonnet-5-5' && c.fastModel() === 'claude-haiku-5-5');
  process.env.AGENT_MODEL_FAST = 'x-fast';
  check('model env override', c.fastModel() === 'x-fast');

  await sectionLlm();

  await sectionPrompts();

  await sectionPii();

  console.log(`ai-teammates: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});

export {};
