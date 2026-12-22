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
  console.log(`diyaa: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((err) => {
  console.error('selftest fatal:', err);
  process.exit(1);
});
