import { config } from 'dotenv';

config({ path: '.env.local' });
config();
// .env.local may hold a real key: no test path here may reach Claude.
process.env.ANTHROPIC_API_KEY = '';

/**
 * No-DB unit suite for Diyaa (AI Teammates PR 2). Later tasks append checks.
 *
 *   npx tsx --require ./scripts/_shim-server-only.cjs scripts/selftest-diyaa.ts
 */

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.log(`FAIL  ${name}${detail === undefined ? '' : ' ' + JSON.stringify(detail)}`);
  }
}

async function main() {
  const s = await import('../src/db/schema');
  check('schema: classify_reply is an agent skill', (s.AGENT_SKILLS as readonly string[]).includes('classify_reply'));
  check('schema: reply labels', s.REPLY_LABELS.length === 8 && s.REPLY_LABELS.includes('unsubscribe'));
  const tok = await import('../src/lib/ai-teammates/diyaa/unsubscribe-token');
  const prevSecret = process.env.UNSUBSCRIBE_SECRET;
  process.env.UNSUBSCRIBE_SECRET = 'test-secret-one';
  const T = '11111111-1111-1111-1111-111111111111';
  const t1 = tok.signUnsubscribeToken({ tenantId: T, email: ' Bob@X.com ' });
  const v1 = t1 ? tok.verifyUnsubscribeToken(t1) : null;
  check('token: sign->verify round-trips and normalises email', !!t1 && v1?.tenantId === T && v1?.email === 'bob@x.com', v1);
  if (t1) {
    const [pl, sg] = t1.split('.');
    const flip = (x: string) => x.slice(0, 2) + (x[2] === 'A' ? 'B' : 'A') + x.slice(3);
    check('token: flipped byte in sig -> null', tok.verifyUnsubscribeToken(`${pl}.${flip(sg!)}`) === null);
    check('token: flipped byte in payload -> null', tok.verifyUnsubscribeToken(`${flip(pl!)}.${sg}`) === null);
    check('token: truncated -> null', tok.verifyUnsubscribeToken(t1.slice(0, -4)) === null);
    process.env.UNSUBSCRIBE_SECRET = 'another-secret';
    check('token: signed with another secret -> null', tok.verifyUnsubscribeToken(t1) === null);
  }
  process.env.UNSUBSCRIBE_SECRET = 'test-secret-one';
  check('token: garbage -> null', ['', '.', 'a.b.c', 'x'.repeat(5000), '.'.repeat(5000), 'a.'].every((g) => tok.verifyUnsubscribeToken(g) === null));
  process.env.UNSUBSCRIBE_SECRET = '  ';
  check('token: blank secret -> sign null, verify null', tok.signUnsubscribeToken({ tenantId: T, email: 'a@b.com' }) === null && (!t1 || tok.verifyUnsubscribeToken(t1) === null));
  delete process.env.UNSUBSCRIBE_SECRET;
  check('token: missing secret -> sign returns null', tok.signUnsubscribeToken({ tenantId: T, email: 'a@b.com' }) === null);
  if (prevSecret === undefined) delete process.env.UNSUBSCRIBE_SECRET;
  else process.env.UNSUBSCRIBE_SECRET = prevSecret;
  check('maskEmail', tok.maskEmail('jane.doe@acme.com') === 'j•••@acme.com', tok.maskEmail('jane.doe@acme.com'));
  check('maskEmail: malformed input does not throw', typeof tok.maskEmail('nonsense') === 'string');
  check('urls: api and page paths', tok.unsubscribeUrl('abc').endsWith('/api/public/unsubscribe/abc') && tok.unsubscribePageUrl('abc').endsWith('/unsubscribe/abc'));
  check('normaliseEmail trims and lower-cases', (await import('../src/lib/ai-teammates/diyaa/suppressions')).normaliseEmail(' Bob@X.com ') === 'bob@x.com');
  const fromMod = await import('../src/lib/email/from');
  const asha = fromMod.buildFromHeader('Asha Rao', 'Saleinx <noreply@saleinx.com>');
  check('buildFromHeader: name + Name <addr>', asha === '"Asha Rao" <noreply@saleinx.com>', asha);
  const evil = fromMod.buildFromHeader('Evil"\r\nBcc: x@y', 'noreply@s.com');
  check('buildFromHeader: hostile name -> one line, quote escaped, addr kept', !/[\r\n]/.test(evil) && evil.startsWith('"Evil\\"') && evil.endsWith('" <noreply@s.com>'), evil);
  const bs = fromMod.buildFromHeader('A\\B', 'n@s.com');
  check('buildFromHeader: backslash escaped', bs === '"A\\\\B" <n@s.com>', bs);
  check('buildFromHeader: empty/null name -> bare address', fromMod.buildFromHeader('', 'noreply@s.com') === 'noreply@s.com' && fromMod.buildFromHeader(null, 'X <noreply@s.com>') === 'noreply@s.com');
  const om = fromMod.readOutboundMeta({ outbound: { from: '"A" <a@b.com>', replyTo: 5, headers: { 'List-Unsubscribe': '<https://x>', Bad: 1, 'X-Inj': 'a\r\nBcc: z@z' } } });
  check('readOutboundMeta: keeps valid strings, drops malformed', om.from === '"A" <a@b.com>' && om.replyTo === undefined && om.headers?.['List-Unsubscribe'] === '<https://x>' && Object.keys(om.headers ?? {}).length === 1, om);
  check('readOutboundMeta: junk input -> {}', [null, 'x', 3, [], { outbound: 'x' }, { outbound: [] }].every((m) => Object.keys(fromMod.readOutboundMeta(m)).length === 0));
  // Task 4: draft schema + guardrails
  const sch = await import('../src/lib/ai-teammates/diyaa/schema');
  const { checkDraft } = await import('../src/lib/ai-teammates/diyaa/check-draft');
  const { loadPrompt } = await import('../src/lib/ai-teammates/core/prompts');
  const offers = [{ offerKey: 'o1', approved: ['Cuts audit time by half'], banned: ['guaranteed roi'] }];
  const words = (n: number) => Array.from({ length: n }, () => 'word').join(' ');
  const good = {
    subject: 'Next steps',
    body: 'Thanks for the call. ' + words(20),
    claims: [{ text: 'They run two plants', event_id: 'call:1' }, { text: 'Opened a plant', source_url: 'https://Example.com/news/?utm_source=x' }],
    about_us: ['cuts audit time by half'],
    hook: 'new plant',
    cta: 'Book a call',
    next_step: { text: 'Send quote', date: '2026-12-30' },
    reasoning: 'Cited call.',
    confidence: 0.8,
  };
  const dctx = (over: Record<string, unknown> = {}) => ({
    kind: 'post_call' as const,
    allowedEventIds: new Set(['call:1']),
    allowedUrls: new Set(['https://example.com/news']),
    offers,
    today: '2026-12-22',
    ...over,
  });
  check('checkDraft accepts a fully cited draft', checkDraft(good, dctx()).ok === true, checkDraft(good, dctx()));
  const uncited = checkDraft({ ...good, claims: [{ text: 'x' }] }, dctx());
  check('uncited claim -> soft error', !uncited.ok && !uncited.hard, uncited);
  const badEv = checkDraft({ ...good, claims: [{ text: 'x', event_id: 'call:99' }] }, dctx());
  check('event id not given -> soft', !badEv.ok && !badEv.hard, badEv);
  const badUrl = checkDraft({ ...good, claims: [{ text: 'x', source_url: 'https://other.com/a' }] }, dctx());
  check('source url not given -> soft', !badUrl.ok && !badUrl.hard, badUrl);
  const banned = checkDraft({ ...good, body: 'We offer Guaranteed ROI for you.' }, dctx());
  check('banned claim -> hard', !banned.ok && banned.hard, banned);
  const bannedAbout = checkDraft({ ...good, about_us: ['guaranteed roi in 3 months'] }, dctx());
  check('banned claim in about_us -> hard', !bannedAbout.ok && bannedAbout.hard, bannedAbout);
  const unapproved = checkDraft({ ...good, about_us: ['Free for life'] }, dctx());
  check('about_us not approved -> soft', !unapproved.ok && !unapproved.hard, unapproved);
  const ft = (n: number, kind: 'first_touch' | 'post_call') => checkDraft({ ...good, body: words(n) }, dctx({ kind }));
  const ft121 = ft(121, 'first_touch');
  const pc151 = ft(151, 'post_call');
  check('121-word first_touch -> soft', !ft121.ok && !ft121.hard, ft121);
  check('120-word first_touch ok', ft(120, 'first_touch').ok === true);
  check('150-word followup ok', ft(150, 'post_call').ok === true);
  check('151-word followup -> soft', !pc151.ok && !pc151.hard, pc151);
  const past = checkDraft({ ...good, next_step: { text: 'x', date: '2026-12-21' } }, dctx());
  check('past next_step date -> soft', !past.ok && !past.hard, past);
  check('next_step today is ok', checkDraft({ ...good, next_step: { text: 'x', date: '2026-12-22' } }, dctx()).ok === true);
  const { next_step: _ns, ...noNext } = good;
  check('DraftOutputSchema rejects a missing next_step', !sch.DraftOutputSchema.safeParse(noNext).success);
  check('DraftOutputSchema accepts a good draft', sch.DraftOutputSchema.safeParse(good).success);
  const eo = await import('../src/lib/ai-teammates/diyaa/email-origin');
  check('isDiyaaDraftEmail: true only for a row with metadata.diyaaSuggestionId', eo.isDiyaaDraftEmail({ diyaaSuggestionId: 'abc' }) && !eo.isDiyaaDraftEmail({}) && !eo.isDiyaaDraftEmail(null) && !eo.isDiyaaDraftEmail({ diyaaSuggestionId: '' }) && !eo.isDiyaaDraftEmail({ outbound: {} }));
  check('DraftOutputSchema rejects an impossible next_step date (2026-02-31)', !sch.DraftOutputSchema.safeParse({ ...good, next_step: { text: 'x', date: '2026-02-31' } }).success);
  check('ClassifyOutputSchema rejects an impossible return_date', !sch.ClassifyOutputSchema.safeParse({ label: 'ooo', confidence: 0.9, return_date: '2026-13-01', reasoning: 'r' }).success);
  check('ClassifyOutputSchema accepts a real return_date', sch.ClassifyOutputSchema.safeParse({ label: 'ooo', confidence: 0.9, return_date: '2026-12-30', reasoning: 'r' }).success);
  check('DraftOutputSchema rejects a bad date format', !sch.DraftOutputSchema.safeParse({ ...good, next_step: { text: 'x', date: '30/12/2026' } }).success);
  check('ClassifyOutputSchema: label enum + nullable date', sch.ClassifyOutputSchema.safeParse({ label: 'ooo', confidence: 0.9, return_date: null, reasoning: 'auto reply' }).success && !sch.ClassifyOutputSchema.safeParse({ label: 'maybe', confidence: 0.9, return_date: null, reasoning: '' }).success);
  check('prompts load with current versions', loadPrompt('diyaa/prompts/draft.md').version === 'diyaa-draft@3' && loadPrompt('diyaa/prompts/classify.md').version === 'diyaa-classify@1');
  // Task 7: run-time Gmail body fetch (stubbed fetch, fixture payload)
  const gm = await import('../src/lib/email/gmail/client');
  const b64u = (t: string) => Buffer.from(t, 'utf8').toString('base64url');
  const realFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  const serve = (payload: unknown) => {
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      seenUrls.push(`${String(url)} ${(init?.headers as Record<string, string> | undefined)?.Authorization ?? ''}`);
      return new Response(JSON.stringify({ id: 'm1', payload }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
  };
  try {
    const plain = 'Hi Asha,\nYes — send the ₹ quote? Thanks!\n> quoted inline line\nRegards, Ravi\n\nOn Mon, 22 Dec 2026 at 10:00, Asha <asha@acme.com> wrote:\nearlier text\n> more earlier';
    serve({
      mimeType: 'multipart/mixed',
      parts: [
        { mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain', body: { data: b64u(plain) } }, { mimeType: 'text/html', body: { data: b64u('<p>HTML VERSION</p>') } }] },
        { mimeType: 'application/pdf', filename: 'a.pdf', body: { attachmentId: 'x' } },
      ],
    });
    const body = await gm.getMessageBodyText('tok-1', 'm1');
    check('gmail body: plain part extracted (nested multipart, utf-8 base64url)', body.includes('Yes — send the ₹ quote? Thanks!') && body.includes('Regards, Ravi') && !body.includes('HTML VERSION'), body);
    check('gmail body: quoted ">" lines and "On … wrote:" tail removed', !body.includes('quoted inline') && !body.includes('wrote:') && !body.includes('earlier text') && !body.includes('more earlier'), body);
    check('gmail body: format=full with the bearer token', /\/messages\/m1\?format=full Bearer tok-1$/.test(seenUrls.at(-1) ?? ''), seenUrls.at(-1));
    serve({ mimeType: 'text/plain', body: { data: b64u('a'.repeat(9000)) } });
    const long = await gm.getMessageBodyText('tok-1', 'm1');
    check('gmail body: 9,000-char body capped to 8,000', long.length === 8000, long.length);
    serve({ mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/html', body: { data: b64u('<style>p{color:red}</style><div>Call me &amp; Bob<br>tomorrow</div><blockquote>old thread</blockquote>') } }] });
    const html = await gm.getMessageBodyText('tok-1', 'm1');
    check('gmail body: html-only falls back to stripped text', html.includes('Call me & Bob') && html.includes('tomorrow') && !html.includes('<') && !html.includes('color:red') && !html.includes('old thread'), html);
  } finally {
    globalThis.fetch = realFetch;
  }
  const { looksLikeUnsubscribe } = await import('../src/lib/ai-teammates/diyaa/classify');
  const yes = ['Please UNSUBSCRIBE me', 'Remove me from your list.', 'take me off this list', 'Stop emailing me', 'stop sending these', 'Do not email me again', 'don’t contact me', 'I want to opt-out', 'opt out please'];
  const no = ["I'll subscribe next quarter", "please don't stop", 'Send the quote', 'Stop by our office on Friday', 'We opted for the other vendor', ''];
  check('looksLikeUnsubscribe: positive phrases match', yes.every(looksLikeUnsubscribe), yes.filter((t) => !looksLikeUnsubscribe(t)));
  check('looksLikeUnsubscribe: neutral text does not match', no.every((t) => !looksLikeUnsubscribe(t)), no.filter(looksLikeUnsubscribe));
  console.log(`diyaa: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((err) => {
  console.error('selftest fatal:', err);
  process.exit(1);
});
