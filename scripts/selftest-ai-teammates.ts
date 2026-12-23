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
  const { callStructured, LLM_TIMEOUT_MS } = await import('../src/lib/ai-teammates/core/llm');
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

  // I1: every Claude call carries the SDK per-request timeout and one shared deadline signal.
  type Opts = import('@anthropic-ai/sdk').default.RequestOptions;
  const seenOpts: Array<Opts | undefined> = [];
  const answers = [msg('{"x":"no"}'), msg('{"x":3}')];
  const to = await callStructured({ ...base, create: async (_p: Params, o?: Opts) => { seenOpts.push(o); return answers[seenOpts.length - 1]!; } });
  check(
    'llm: request timeout + shared deadline signal on every call',
    to.ok && LLM_TIMEOUT_MS === 150_000 && seenOpts.length === 2 && seenOpts.every((o) => o?.timeout === LLM_TIMEOUT_MS && o.signal instanceof AbortSignal) &&
      seenOpts[0]!.signal === seenOpts[1]!.signal && (seenOpts[0]!.headers as Record<string, string>)['anthropic-beta'] !== undefined,
    seenOpts.map((o) => ({ timeout: o?.timeout })),
  );
  const ab = await callStructured({ ...base, create: async () => { throw new Error('socket hang up'); } });
  check('llm: a non-API failure stays retryable', !ab.ok && ab.error === 'api_error' && ab.retryable === true, ab);
  check('llm: timeout fits the step budget (90s providers + LLM < 300s)', 90_000 + LLM_TIMEOUT_MS <= 240_000);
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

async function sectionBudget() {
  const { fitToBudget } = await import('../src/lib/ai-teammates/core/context-builder');
  const mk = (i: number) => ({ eventId: `note:${i}`, type: 'note' as const, at: new Date(2026, 0, 20 - i).toISOString(), text: 'x'.repeat(1000) });
  const events = Array.from({ length: 10 }, (_, i) => mk(i));
  const r = fitToBudget(events, 1000);
  check('fitToBudget keeps newest', r.events.length === 4 && r.truncated && r.events[0]!.eventId === 'note:0' && r.events[3]!.eventId === 'note:3', { n: r.events.length, t: r.truncated });
  check('fitToBudget no truncation when it fits', !fitToBudget(events, 100000).truncated && fitToBudget(events, 100000).events.length === 10);
  const call = { eventId: 'call:1', type: 'call' as const, at: '2026-01-01T00:00:00.000Z', text: `Summary: short
[transcript] ${'t'.repeat(4000)}` };
  const c = fitToBudget([call], 100);
  check('fitToBudget cuts call transcript, keeps summary', c.events.length === 1 && c.events[0]!.text === 'Summary: short' && !c.truncated, c);
}

async function sectionFetch() {
  const { WebsiteFetchProvider, htmlToText, pathMatches } = await import('../src/lib/ai-teammates/core/tools/website-fetch');
  const pub = async () => ['93.184.216.34'];
  const html = (body: string, status = 200, ct = 'text/html; charset=utf-8') => new Response(body, { status, headers: { 'content-type': ct } });
  const mk = (handler: (url: string, init?: RequestInit) => Response | Promise<Response>, o: Record<string, unknown> = {}) => {
    const calls: string[] = [];
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      return handler(url, init);
    }) as unknown as typeof fetch;
    return { calls, p: new WebsiteFetchProvider({ fetchImpl, resolveHost: pub, ...o }) };
  };
  const run = (p: InstanceType<typeof WebsiteFetchProvider>, domain: string | null) => p.gather({ companyName: 'Acme', domain }, {});

  // refuses private/malformed
  {
    let ok = true;
    const bad = ['localhost', '10.0.0.5', 'ftp://x.com', 'acme', '', '[::1]', 'http://a@b.com', 'acme.com:8080', 'http://[::ffff:10.0.0.1]/'];
    const seen: unknown[] = [];
    for (const d of bad) {
      const { calls, p } = mk(() => html('x'));
      try {
        const r = await run(p, d);
        if (r.sources.length !== 0 || calls.length !== 0) { ok = false; seen.push([d, calls]); }
      } catch (e) { ok = false; seen.push([d, String(e)]); }
    }
    check('fetch refuses private and malformed hosts', ok, seen);
  }
  // null domain
  check('fetch null domain empty', (await run(mk(() => html('x')).p, null)).sources.length === 0);
  // resolved IP checks
  {
    const priv = ['127.0.0.1', '10.1.1.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::', '::1', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1', '::ffff:10.0.0.1', '::ffff:7f00:1'];
    const bad: string[] = [];
    for (const ip of priv) {
      const calls: string[] = [];
      const p = new WebsiteFetchProvider({ fetchImpl: (async (u: unknown) => { calls.push(String(u)); return html('x'); }) as unknown as typeof fetch, resolveHost: async () => [ip] });
      const r = await run(p, 'acme.com');
      if (r.sources.length || calls.length) bad.push(ip);
    }
    check('fetch refuses non-public resolved IPs', bad.length === 0, bad);
    const calls: string[] = [];
    const p = new WebsiteFetchProvider({ fetchImpl: (async (u: unknown) => { calls.push(String(u)); return html('x'); }) as unknown as typeof fetch, resolveHost: async () => ['93.184.216.34', '10.0.0.1'] });
    const r = await run(p, 'acme.com');
    check('fetch refuses host with one public + one private IP', r.sources.length === 0 && calls.length === 0, calls);
    const m = mk(() => html('<p>hi</p>'), { resolveHost: async () => ['93.184.216.34', '2606:2800:220:1::1'] });
    check('fetch allows public v4+v6', (await run(m.p, 'acme.com')).sources.length === 1);
  }
  // redirect to private
  {
    const { calls, p } = mk((u) => (u.endsWith('/robots.txt') ? html('', 404) : new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })));
    const r = await run(p, 'acme.com');
    check('redirect to private host is refused', r.sources.length === 0 && !calls.some((c) => c.includes('169.254')), calls);
  }
  // relative redirect followed, hop limit
  {
    const { calls, p } = mk((u) => {
      if (u.endsWith('/robots.txt')) return html('', 404);
      if (u === 'https://acme.com/') return new Response(null, { status: 301, headers: { location: '/home' } });
      return html('<p>Welcome home</p>');
    });
    const r = await run(p, 'acme.com');
    check('relative redirect followed', r.sources.length === 1 && r.sources[0].url === 'https://acme.com/home' && r.sources[0].text.includes('Welcome'), { calls, r });
    let calls_n = 0;
    const loop = mk((u) => (u.endsWith('/robots.txt') ? html('', 404) : new Response(null, { status: 302, headers: { location: `/n${calls_n++}` } })));
    const r2 = await run(loop.p, 'acme.com');
    check('redirect hop limit 3', r2.sources.length === 0 && loop.calls.filter((c) => !c.endsWith('/robots.txt')).length <= 4, loop.calls);
    const port = mk((u) => (u.endsWith('/robots.txt') ? html('', 404) : new Response(null, { status: 302, headers: { location: 'https://acme.com:8443/x' } })));
    const r3 = await run(port.p, 'acme.com');
    check('redirect to bad port refused', r3.sources.length === 0 && !port.calls.some((c) => c.includes('8443')), port.calls);
  }
  // body cap
  {
    const big = 'a'.repeat(1_000_000);
    const { p } = mk((u) => (u.endsWith('/robots.txt') ? html('', 404) : html(`<p>${big}</p>`)));
    const r = await run(p, 'acme.com');
    check('body capped at 200KB', r.sources.length === 1 && r.sources[0].text.length <= 200_000, r.sources[0]?.text.length);
    check('text capped at 8000 chars', r.sources[0].text.length <= 8_000, r.sources[0]?.text.length);
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(c) { pulled += 100_000; c.enqueue(new Uint8Array(100_000).fill(97)); if (pulled > 5_000_000) c.close(); } });
    const m = mk((u) => (u.endsWith('/robots.txt') ? html('', 404) : new Response(stream, { headers: { 'content-type': 'text/plain' } })));
    const r2 = await run(m.p, 'acme.com');
    check('stream stops at maxBytes', r2.sources.length === 1 && pulled < 1_000_000, pulled);
  }
  // timeout
  {
    const { p } = mk((_u, init) => new Promise<Response>((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted')))), { timeoutMs: 50 });
    const t0 = Date.now();
    const r = await run(p, 'acme.com');
    check('timeout at 10s', r.sources.length === 0 && Date.now() - t0 < 500, Date.now() - t0);
    const stuck = mk(() => new Promise<Response>(() => {}), { timeoutMs: 50 });
    const t1 = Date.now();
    const r2 = await run(stuck.p, 'acme.com');
    check('timeout even if fetch ignores abort', r2.sources.length === 0 && Date.now() - t1 < 500, Date.now() - t1);
  }
  // opts.signal
  {
    const ac = new AbortController();
    ac.abort();
    const { calls, p } = mk(() => html('x'));
    const r = await p.gather({ companyName: 'A', domain: 'acme.com' }, { signal: ac.signal });
    check('pre-aborted signal yields nothing', r.sources.length === 0 && calls.length === 0, calls);
  }
  // robots
  {
    const { calls, p } = mk((u) => (u.endsWith('/robots.txt') ? html('User-agent: *\nDisallow: /', 200, 'text/plain') : html('<p>x</p>')));
    const r = await run(p, 'acme.com');
    check('robots disallow honoured', r.sources.length === 0 && calls.length === 1 && calls[0].endsWith('/robots.txt'), calls);
    const b = mk((u) => (u.endsWith('/robots.txt') ? html('User-agent: SaleinxBot\nDisallow: /\n\nUser-agent: *\nAllow: /', 200, 'text/plain') : html('<p>x</p>')));
    check('robots SaleinxBot group honoured', (await run(b.p, 'acme.com')).sources.length === 0);
    const c = mk((u) => (u.endsWith('/robots.txt') ? html('User-agent: googlebot\nDisallow: /', 200, 'text/plain') : html('<p>x</p>')));
    check('robots other agents ignored', (await run(c.p, 'acme.com')).sources.length === 1);
    const d = mk((u) => (u.endsWith('/robots.txt') ? html('User-agent: *\nDisallow: /private', 200, 'text/plain') : html('<a href="/about">a</a><a href="/private/products">p</a>')));
    const r4 = await run(d.p, 'acme.com');
    check('robots path-specific disallow', r4.sources.length === 2 && !d.calls.some((x) => x.includes('/private')), d.calls);
    check('robots fetched once per host', d.calls.filter((x) => x.endsWith('/robots.txt')).length === 1, d.calls);
  }
  // pdf
  {
    const { p } = mk((u) => (u.endsWith('/robots.txt') ? html('', 404) : html('%PDF-1.4', 200, 'application/pdf')));
    check('pdf skipped', (await run(p, 'acme.com')).sources.length === 0);
  }
  // crawl
  {
    const home = '<title>Acme Corp</title><a href="/about-us">A</a><a href="/blog/x">B</a><a href="https://evil.com/about">C</a><a href="/products">P</a><a href="//evil.com/careers">D</a>';
    const { calls, p } = mk((u) => (u.endsWith('/robots.txt') ? html('', 404) : u === 'https://acme.com/' ? html(home) : html('<p>sub</p>')));
    const r = await run(p, 'https://acme.com');
    const urls = r.sources.map((s) => s.url);
    check('crawl picks same-host matching links', urls.length === 3 && urls.includes('https://acme.com/about-us') && urls.includes('https://acme.com/products') && !calls.some((c) => c.includes('evil')), calls);
    check('source fields', r.sources[0].kind === 'website' && r.sources[0].title === 'Acme Corp' && !!r.sources[0].fetchedAt, r.sources[0]);
    const lim = mk((u) => (u.endsWith('/robots.txt') ? html('', 404) : u === 'https://acme.com/' ? html(['about', 'company', 'products', 'services', 'careers', 'news'].map((x) => `<a href="/${x}">x</a>`).join('')) : html('<p>s</p>')), { maxPages: 3 });
    check('maxPages respected', (await run(lim.p, 'acme.com')).sources.length === 3);
    const err = mk((u) => { if (u.endsWith('/robots.txt')) return html('', 404); throw new Error('boom'); });
    let threw = false;
    try { await run(err.p, 'acme.com'); } catch { threw = true; }
    check('fetch errors do not throw', !threw);
  }

  // fix round 1
  {
    const timed = async (fn: () => unknown) => { const t = Date.now(); await fn(); return Date.now() - t; };
    // 1. robots wildcard matcher is linear
    const evil = '/*a*a*a*a*a*a*a*a*a*a*a*a*b';
    const path = '/about' + 'a'.repeat(5000);
    let res = true as boolean;
    const ms = await timed(() => { res = pathMatches(evil, path) as boolean; });
    check('robots wildcard matcher linear and correct', ms < 50 && res === false, { ms, res });
    check('pathMatches semantics', pathMatches('/a*c', '/abbc') && !pathMatches('/a*c$', '/abbcd') && pathMatches('/a*c$', '/abbc') && pathMatches('/x', '/xy') && !pathMatches('/x$', '/xy') && pathMatches('/*.pdf$', '/a/b.pdf') && !pathMatches('/y', '/x'));
    // 2. hostile html
    const hostile: [string, string][] = [['links', '<a b'.repeat(50_000)], ['title', '<title>'.repeat(28_000)], ['svg', '<svg '.repeat(40_000)]];
    for (const [n, body] of hostile) {
      const m = mk((u) => (u.endsWith('/robots.txt') ? html('', 404) : html(body)));
      const t = await timed(() => run(m.p, 'acme.com'));
      check(`hostile html (${n}) fast`, t < 200, t);
    }
    // 3. attempts bounded
    {
      const links = Array.from({ length: 1000 }, (_, i) => `<a href="/about/${i}">x</a>`).join('');
      const m = mk((u) => (u.endsWith('/robots.txt') ? html('', 404) : u === 'https://acme.com/' ? html(links) : html('nope', 404)), { maxPages: 5 });
      await run(m.p, 'acme.com');
      check('crawl attempts capped at maxPages (+robots)', m.calls.length <= 6, m.calls.length);
    }
    {
      const ac = new WebsiteFetchProvider({ fetchImpl: (async () => html('x')) as unknown as typeof fetch, resolveHost: pub, totalTimeoutMs: 1 });
      check('totalTimeoutMs option accepted', (await run(ac, 'acme.com')).sources.length <= 1);
      const stuck = mk(() => new Promise<Response>(() => {}), { timeoutMs: 10_000, totalTimeoutMs: 60 });
      const t = await timed(() => run(stuck.p, 'acme.com'));
      check('total gather deadline', t < 500, t);
    }
    // 4. robots content-type
    for (const [label, ct] of [['octet-stream', 'application/octet-stream'], ['missing', null]] as const) {
      const m = mk((u) => {
        if (!u.endsWith('/robots.txt')) return html('<p>x</p>');
        const r = new Response('User-agent: *\nDisallow: /');
        if (ct) r.headers.set('content-type', ct);
        else r.headers.delete('content-type');
        return r;
      });
      const r = await run(m.p, 'acme.com');
      check(`robots disallow honoured (${label} content-type)`, r.sources.length === 0 && m.calls.length === 1, m.calls);
    }
    // minors
    for (const d of ['http://2130706433/', 'http://0x7f.1/', 'localhost.']) {
      const m = mk(() => html('x'));
      check(`refused ${d}`, (await run(m.p, d)).sources.length === 0 && m.calls.length === 0, m.calls);
    }
    {
      const m = mk((u) => (u.endsWith('/robots.txt') ? new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/robots.txt' } }) : html('x')));
      const r = await run(m.p, 'acme.com');
      check('robots redirect to private refused', r.sources.length === 0 && !m.calls.some((c) => c.includes('10.0.0.1')) && m.calls.length === 1, m.calls);
    }
    {
      const hdrs: RequestInit[] = [];
      const m = mk((u, init) => { if (init) hdrs.push(init); return html('<p>x</p>'); });
      await run(m.p, 'acme.com');
      check('fetch uses cache no-store', hdrs.length > 0 && hdrs.every((h) => h.cache === 'no-store'));
      const trail = mk(() => html('<p>x</p>'), { resolveHost: async (h: string) => (h.endsWith('.') ? ['10.0.0.1'] : ['93.184.216.34']) });
      check('trailing dot stripped before resolve', (await run(trail.p, 'acme.com.')).sources.length === 1);
    }
    {
      const stall = mk((u) => (u.endsWith('/robots.txt') ? html('', 404) : new Response(new ReadableStream<Uint8Array>({ start() {} }), { headers: { 'content-type': 'text/html' } })), { timeoutMs: 50 });
      const t = await timed(() => run(stall.p, 'acme.com'));
      check('timeout when body stalls after headers', t < 500, t);
    }
    {
      const body = 'ab '.repeat(400_000);
      const m = mk((u) => (u.endsWith('/robots.txt') ? html('', 404) : html(body, 200, 'text/plain')), { maxBytes: 5000 });
      const r = await run(m.p, 'acme.com');
      check('body capped at maxBytes (bytes actually read)', r.sources[0]?.text.length === 5000, r.sources[0]?.text.length);
    }
  }
  // htmlToText
  {
    const t = htmlToText('<html><head><style>.a{color:red}</style><script>alert(1)</script></head><body><nav>MENU</nav><h1>Hello</h1>\n\n<p>World   &amp; co</p><footer>FOOT</footer></body></html>');
    check('htmlToText strips scripts', t === 'Hello World & co', t);
  }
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

async function sectionGuardrails() {
  const g = await import('../src/lib/ai-teammates/core/guardrails');
  const r = g.keepSourced(
    [{ source_url: 'https://a.com/x' }, { source_url: null }, { source_url: 'https://evil.com' }],
    new Set([g.normaliseUrl('https://a.com/x')]),
  );
  check('guardrails: unsourced signal stripped', r.kept.length === 1 && r.dropped === 2, r);
  check(
    'guardrails: url normalisation matches',
    g.keepSourced([{ source_url: 'https://A.com/x/?utm_source=z#top' }], new Set([g.normaliseUrl('https://a.com/x')])).kept.length === 1,
  );
  check('guardrails: http equals https', g.normaliseUrl('http://a.com/') === g.normaliseUrl('https://A.com'));
  check('guardrails: normalise keeps non-utm params, bad url lowercased', g.normaliseUrl('https://a.com/x?id=1&utm_z=2') === 'https://a.com/x?id=1' && g.normaliseUrl(' Not A URL ') === 'not a url');
  check(
    'guardrails: non-http schemes never normalise to a match',
    g.normaliseUrl('javascript://ACME.test/about/?utm_a=%0aalert(1)#x') === '' && g.normaliseUrl('data:text/html,hi') === '' && g.normaliseUrl('ftp://a.com/x') === '' &&
      g.keepSourced([{ source_url: 'javascript://a.com/x' }], new Set(['https://a.com/x'])).kept.length === 0,
  );
  check('guardrails: banned claim is a hard fail', g.bannedClaimHit('We are ISO 27001 certified', [{ offerKey: 'o', approved: [], banned: ['iso 27001'] }]) === 'iso 27001');
  check('guardrails: no banned claim', g.bannedClaimHit('hello', [{ offerKey: 'o', approved: [], banned: ['iso 27001'] }]) === null);
  const w = (n: number) => Array.from({ length: n }, () => 'w').join(' ');
  check('guardrails: length limits hold', !g.withinLimit('outreach', w(121)) && g.withinLimit('outreach', w(120)) && !g.withinLimit('whatsapp', w(61)));
  check('guardrails: wordCount ignores blanks', g.wordCount('  a  b\n c ') === 3 && g.wordCount('') === 0);
}

function vedaaCard(over: Record<string, unknown> = {}) {
  return {
    company: { name: 'Acme', domain: 'acme.test', summary: null, industry: 'Steel', sub_industry: null, size_band: null, hq: null, locations: [] },
    signals: [
      { type: 'expansion', summary: 'New plant', date: '2026-10-01', source_url: 'https://acme.test/news' },
      { type: 'hiring', summary: 'Hiring', date: '2026-09-01', source_url: 'https://evil.test/x' },
      { type: 'news', summary: 'Award', date: '2026-08-01', source_url: 'https://acme.test/press' },
    ],
    pain_hypotheses: [{ pain: 'Capacity', why_we_think_so: 'Plant + award', linked_signal_idx: [0, 1, 2] }],
    offer_fit: [{ offer_key: 'off-1', fit_score: 80, rationale: 'fits' }],
    icp_score: 70,
    icp_reasons: ['big'],
    personalisation_hooks: [{ hook: 'New plant', source_url: 'https://acme.test/news' }],
    recommended_first_touch: { channel: 'email', angle: 'plant' },
    field_suggestions: [{ field: 'industry', current_value: null, suggested_value: 'Steel', source_url: 'https://acme.test/news', confidence: 0.9 }],
    open_questions: [],
    confidence: 0.7,
    ...over,
  };
}

async function sectionVedaa() {
  const { ResearchCardSchema, postProcessCard } = await import('../src/lib/ai-teammates/vedaa/schema');
  const allowedUrls = new Set(['https://acme.test/news', 'https://acme.test/press']);
  const now = new Date('2026-12-07T00:00:00Z');
  const card = ResearchCardSchema.parse(vedaaCard());

  const r1 = postProcessCard(card, { allowedUrls, offeringIds: new Set(), now });
  check('vedaa: offer_fit dropped when no offerings', r1.card.offer_fit.length === 0 && r1.dropped.offer_fit === 1, r1.dropped);

  const r2 = postProcessCard(card, { allowedUrls, offeringIds: new Set(['off-1']), now });
  check(
    'vedaa: signal without allowed url discarded',
    card.signals.length === 3 && r2.card.signals.length === 2 && r2.dropped.signals === 1 &&
      JSON.stringify(r2.card.pain_hypotheses[0]?.linked_signal_idx) === '[0,1]' && r2.card.signals[1]?.summary === 'Award' && r2.card.offer_fit.length === 1,
    { signals: r2.card.signals, ph: r2.card.pain_hypotheses, dropped: r2.dropped },
  );

  const old = ResearchCardSchema.parse(vedaaCard({ signals: [{ type: 'news', summary: 'Old', date: '2025-10-01', source_url: 'https://acme.test/news' }, { type: 'news', summary: 'New', date: '2026-11-01', source_url: 'https://acme.test/news' }] }));
  const r3 = postProcessCard(old, { allowedUrls, offeringIds: new Set(), now });
  check('vedaa: old signal flagged stale', r3.card.signals[0]?.stale === true && r3.card.signals[1]?.stale !== true, r3.card.signals);

  const hook = { hook: 'h', source_url: 'https://acme.test/news' };
  const four = ResearchCardSchema.safeParse(vedaaCard({ personalisation_hooks: [hook, hook, hook, hook] }));
  const three = ResearchCardSchema.safeParse(vedaaCard({ personalisation_hooks: [hook, hook, hook] }));
  check('vedaa: hooks capped at 3 by schema', !four.success && three.success);

  const bad = ResearchCardSchema.safeParse(vedaaCard({ field_suggestions: [{ field: 'stage', current_value: null, suggested_value: 'won', source_url: 'https://acme.test/news', confidence: 0.9 }] }));
  const range = ResearchCardSchema.safeParse(vedaaCard({ icp_score: 101 }));
  check('vedaa: schema rejects unknown field and out-of-range icp', !bad.success && !range.success);

  const r4 = postProcessCard(
    ResearchCardSchema.parse(vedaaCard({ personalisation_hooks: [{ hook: 'x', source_url: 'https://other.test' }], field_suggestions: [{ field: 'industry', current_value: null, suggested_value: 'S', source_url: 'https://other.test', confidence: 0.9 }] })),
    { allowedUrls, offeringIds: new Set(), now },
  );
  const evil = 'javascript://ACME.test/about/?utm_a=%0aalert(1)#%0aalert(document.cookie)';
  const allowAbout = new Set(['https://acme.test/about']);
  const sigs = (urls: string[]) => urls.map((u, i) => ({ type: 'news', summary: `s${i}`, date: '2026-11-01', source_url: u }));
  const r5 = postProcessCard(ResearchCardSchema.parse(vedaaCard({ signals: sigs([evil]), personalisation_hooks: [{ hook: 'h', source_url: evil }], field_suggestions: [{ field: 'industry', current_value: null, suggested_value: 'S', source_url: evil, confidence: 0.9 }] })), { allowedUrls: allowAbout, offeringIds: new Set(), now });
  check('vedaa: javascript: url dropped', r5.card.signals.length === 0 && r5.card.personalisation_hooks.length === 0 && r5.card.field_suggestions.length === 0, r5.card);
  const r6 = postProcessCard(ResearchCardSchema.parse(vedaaCard({ signals: sigs(['data:text/html,<script>alert(1)</script>']) })), { allowedUrls: new Set(['data:text/html,<script>alert(1)</script>']), offeringIds: new Set(), now });
  check('vedaa: data: url dropped', r6.card.signals.length === 0, r6.card.signals);
  const variant = 'http://ACME.test/about/?utm_x=1#fragment';
  const r7 = postProcessCard(ResearchCardSchema.parse(vedaaCard({ signals: sigs([variant]), personalisation_hooks: [{ hook: 'h', source_url: variant }], field_suggestions: [{ field: 'industry', current_value: null, suggested_value: 'S', source_url: variant, confidence: 0.9 }] })), { allowedUrls: allowAbout, offeringIds: new Set(), now });
  check(
    'vedaa: kept url stored as the provider url',
    r7.card.signals[0]?.source_url === 'https://acme.test/about' && r7.card.personalisation_hooks[0]?.source_url === 'https://acme.test/about' && r7.card.field_suggestions[0]?.source_url === 'https://acme.test/about',
    r7.card,
  );
  const ok = 'https://acme.test/news';
  const r8 = postProcessCard(ResearchCardSchema.parse(vedaaCard({ signals: sigs([ok, 'https://bad.test/1', 'https://bad.test/2', ok]), pain_hypotheses: [{ pain: 'p', why_we_think_so: 'w', linked_signal_idx: [0, 1, 2, 3] }] })), { allowedUrls, offeringIds: new Set(), now });
  check('vedaa: multi-drop re-index', r8.card.signals.length === 2 && JSON.stringify(r8.card.pain_hypotheses[0]?.linked_signal_idx) === '[0,1]' && r8.card.signals[1]?.summary === 's3', r8.card);

  check('vedaa: unsourced hooks and field suggestions dropped', r4.card.personalisation_hooks.length === 0 && r4.card.field_suggestions.length === 0 && r4.dropped.personalisation_hooks === 1 && r4.dropped.field_suggestions === 1, r4.dropped);
}

async function sectionView() {
  const { toSuggestionView, evidenceSources, evidenceQuote } = await import('../src/lib/ai/suggestions/view');
  const base = {
    id: 's1',
    field: 'industry' as const,
    entityType: 'prospect' as const,
    entityId: 'e1',
    entityName: 'Acme',
    dealId: null,
    currentValueAtSuggestion: null,
    suggestedValue: 'Textiles',
    evidenceQuote: 'we weave cloth',
    confidence: 0.8,
    sourceType: 'enrichment' as const,
    sourceId: 'e1',
    createdAt: new Date('2026-12-01T00:00:00Z'),
    model: 'm',
  };
  const v = toSuggestionView({ ...base, agentKey: 'vedaa', evidence: [{ source_url: 'https://acme.in/about' }] });
  check('vedaa view has agent and source', v.agent?.name === 'Vedaa' && v.agent.avatar === '/agents/vedaa.svg' && v.evidence[0]?.source_url === 'https://acme.in/about', v);

  const legacy = toSuggestionView({ ...base, agentKey: null, evidence: [] });
  const plain = toSuggestionView(base);
  const rest: Record<string, unknown> = { ...legacy };
  delete rest.agent;
  delete rest.evidence;
  check(
    'legacy row unchanged',
    legacy.agent === null &&
      legacy.evidence.length === 0 &&
      plain.agent === null &&
      JSON.stringify(rest) ===
        JSON.stringify({
          id: 's1', field: 'industry', fieldLabel: 'Industry', entityType: 'prospect', entityId: 'e1', entityName: 'Acme',
          entityHref: '/dashboard/prospects?p=e1', current: null, suggested: 'Textiles', quote: 'we weave cloth',
          citations: { fallbackHref: '/dashboard/prospects?p=e1', threads: {} }, confidence: 0.8,
          sourceType: 'enrichment', sourceHref: null, createdAt: '2026-12-01T00:00:00.000Z', model: 'm', valueLabels: null, options: null,
        }),
    rest,
  );
  check('unknown agent key is not an agent', toSuggestionView({ ...base, agentKey: 'nobody' }).agent === null);
  const srcs = evidenceSources([
    { source_url: 'https://www.acme.in/about' },
    { source_url: 'javascript:alert(1)' },
    { source_url: 'not a url' },
    { source_url: 'http://news.example.com/x' },
    { source_url: 'https://www.acme.in/about' },
    { quote: 'no url' },
  ]);
  // M4: view.ts is imported by client components: its only value import is the import-free display module.
  const { readFileSync } = await import('node:fs');
  const valueImports = (f: string) => [...readFileSync(f, 'utf8').matchAll(/^import\s+(?!type\s)[^;]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
  const viewImports = valueImports('src/lib/ai/suggestions/view.ts');
  const displayImports = valueImports('src/lib/ai-teammates/core/display.ts');
  check('view.ts value-imports only the import-free display module', JSON.stringify(viewImports) === JSON.stringify(['@/lib/ai-teammates/core/display']) && displayImports.length === 0, { viewImports, displayImports });
  const co = toSuggestionView({ ...base, entityType: 'company', entityId: 'c1', field: 'company_industry', agentKey: 'vedaa' });
  check('company suggestion links to the company page', co.entityHref === '/dashboard/companies/c1', co.entityHref);
  check(
    'evidenceQuote: first non-empty quote, else null',
    evidenceQuote([{ source_url: 'https://a.test' }, { quote: '  ' }, { quote: ' We make steel ', source_url: 'https://a.test' }]) === 'We make steel' && evidenceQuote([{ source_url: 'https://a.test' }]) === null,
  );
  check('sources: http(s) only, deduped, www stripped', srcs.length === 2 && srcs[0]!.host === 'acme.in' && srcs[1]!.host === 'news.example.com', srcs);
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
  check('skills/triggers', c.SKILLS.length === 7 && c.TRIGGERS.length === 10);
  check('display', c.AGENT_KEYS.every((k) => c.AGENT_DISPLAY[k].avatar === `/agents/${k}.svg`));
  delete process.env.AGENT_MODEL_REASONING;
  delete process.env.AGENT_MODEL_FAST;
  check('model defaults', c.reasoningModel() === 'claude-sonnet-5-5' && c.fastModel() === 'claude-haiku-5-5');
  process.env.AGENT_MODEL_FAST = 'x-fast';
  check('model env override', c.fastModel() === 'x-fast');

  await sectionLlm();

  await sectionPrompts();

  await sectionPii();

  await sectionFetch();

  await sectionBudget();

  await sectionGuardrails();

  await sectionVedaa();

  await sectionView();

  console.log(`ai-teammates: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});

export {};
