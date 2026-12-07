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

  console.log(`ai-teammates: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});

export {};
