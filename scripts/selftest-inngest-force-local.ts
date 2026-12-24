/**
 * Self-test for INNGEST_FORCE_LOCAL. No database.
 *
 *   tsx --require ./scripts/_shim-server-only.cjs scripts/selftest-inngest-force-local.ts
 *
 * When forced, events skip Inngest entirely and go to the local dispatcher;
 * when not forced, Inngest is tried first and the dispatcher is untouched.
 */

export {};

// send -> observability -> db-context -> db demands a URL at import; nothing here queries.
process.env.DATABASE_URL ??= 'postgres://selftest@127.0.0.1:1/never-connected';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) passed++;
  else {
    failed++;
    console.error(`FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail));
  }
}

async function main() {
  const { inngestForcedLocal, sendWorkflowEvents } = await import('../src/lib/inngest/send');

  // 1. The flag.
  check('unset → off', inngestForcedLocal({}) === false);
  check('"1" → on', inngestForcedLocal({ INNGEST_FORCE_LOCAL: '1' }) === true);
  check('"true" → on', inngestForcedLocal({ INNGEST_FORCE_LOCAL: ' TRUE ' }) === true);
  check('"0" → off', inngestForcedLocal({ INNGEST_FORCE_LOCAL: '0' }) === false);
  check('"" → off', inngestForcedLocal({ INNGEST_FORCE_LOCAL: '' }) === false);

  const events = [
    { name: 'ai/vedaa.research_requested', data: { tenantId: 't', entityType: 'company', entityId: 'c1', trigger: 'manual', requestedBy: 'u' } },
    { name: 'ai/vedaa.research_requested', data: { tenantId: 't', entityType: 'company', entityId: 'c2', trigger: 'manual', requestedBy: 'u' } },
  ] as Parameters<typeof sendWorkflowEvents>[0];

  // 2. Forced: Inngest never called, every event dispatched locally.
  {
    let sent = 0;
    const dispatched: string[] = [];
    await sendWorkflowEvents(events, {
      forceLocal: true,
      send: async () => {
        sent++;
      },
      dispatch: async (_name, data) => {
        dispatched.push((data as { entityId: string }).entityId);
      },
    });
    await new Promise((r) => setTimeout(r, 10)); // local dispatch is fire-and-forget
    check('forced: no Inngest send', sent === 0, { sent });
    check('forced: both dispatched locally', dispatched.sort().join(',') === 'c1,c2', dispatched);
  }

  // 3. Not forced, Inngest accepts: no local dispatch.
  {
    let sent = 0;
    let dispatched = 0;
    await sendWorkflowEvents(events, {
      forceLocal: false,
      send: async () => {
        sent++;
      },
      dispatch: async () => {
        dispatched++;
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    check('not forced: sent to Inngest once', sent === 1, { sent });
    check('not forced: nothing dispatched locally', dispatched === 0, { dispatched });
  }

  console.log(`inngest-force-local: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
