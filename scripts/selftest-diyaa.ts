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
  console.log(`diyaa: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((err) => {
  console.error('selftest fatal:', err);
  process.exit(1);
});
