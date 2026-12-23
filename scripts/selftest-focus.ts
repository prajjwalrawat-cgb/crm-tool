process.env.DATABASE_URL ??= 'postgres://selftest@127.0.0.1:1/never';

import { FOCUS_DEFAULTS, TYPE_ORDER, type DealFacts, type FocusSettings } from '../src/lib/focus/types';
import { evaluateDeal, isWarm } from '../src/lib/focus/rules';
import { diffReminders } from '../src/lib/focus/lifecycle';
import { reasonText, toDealRows, type DealSummary } from '../src/lib/focus/rows';
import { focusSettingsPatch } from '../src/lib/focus/settings-schema';

/**
 * Pure self-test for Today's Focus rules, lifecycle and rows (no DB).
 *   tsx scripts/selftest-focus.ts
 */
let exitCode = 0;
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown) {
  results.push({ name, ok, detail: detail === undefined ? undefined : JSON.stringify(detail) });
  if (!ok) exitCode = 1;
}

const DAY = 86_400_000;
const NOW = new Date('2026-11-27T10:00:00Z');
const TODAY = '2026-11-27';
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const S: FocusSettings = { ...FOCUS_DEFAULTS };
const ymd = (offset: number) => new Date(Date.UTC(2026, 10, 27 + offset)).toISOString().slice(0, 10);

function deal(over: Partial<DealFacts> = {}): DealFacts {
  return {
    dealId: 'd1', ownerId: 'u1', stage: 'qualified', probability: null, stageDefaultProbability: 20,
    amountMinor: 100000, currency: 'INR', createdAt: ago(30), expectedCloseDate: null,
    lastActivityAt: ago(1), openTasks: [{ id: 't0', title: 'Future', dueDate: ymd(3) }],
    hasUpcomingMeeting: false, latestQuote: null, hotReply: null, ...over,
  };
}
const types = (d: DealFacts, s = S, today = TODAY) => evaluateDeal(d, s, today, NOW).map((r) => r.type);
const fires = (d: DealFacts, t: string, s = S, today = TODAY) => (types(d, s, today) as string[]).includes(t);
const quote = (over: Partial<NonNullable<DealFacts['latestQuote']>> = {}) => ({
  id: 'q1', status: 'sent', sentAt: ago(5), replyRecordedAt: null, inboundSince: false, ...over,
});

async function main() {
  // hot_reply
  const hot = { emailId: 'e1', at: ago(1), label: 'interested' as const };
  const hr = evaluateDeal(deal({ hotReply: hot, openTasks: [] }), S, TODAY, NOW);
  check('evaluateDeal with hotReply -> first entry hot_reply', hr[0]?.type === 'hot_reply' && hr.length > 1, hr.map((r) => r.type));
  check('hot_reply details', hr[0]?.details.emailId === 'e1' && hr[0]?.details.label === 'interested' && hr[0]?.details.at === hot.at.toISOString(), hr[0]);
  check('no hotReply -> no hot_reply', !fires(deal(), 'hot_reply'));
  check('TYPE_ORDER[0] === hot_reply', TYPE_ORDER[0] === 'hot_reply', TYPE_ORDER);
  check('reasonText hot_reply', reasonText('hot_reply', { label: 'meeting_request', at: ago(2).toISOString() }).includes('asked for a meeting'));

  // warmth
  check('warm by stage', isWarm(deal({ stage: 'proposal', probability: 10 }), S));
  check('warm by probability 40 yes', isWarm(deal({ probability: 40 }), S));
  check('warm by probability 80 no', !isWarm(deal({ probability: 80 }), S));
  check('warm null prob uses stage default (50 yes)', isWarm(deal({ probability: null, stageDefaultProbability: 50 }), S));
  check('warm null prob stage default 20 no', !isWarm(deal({ probability: null, stageDefaultProbability: 20 }), S));

  // overdue
  const od = (due: string) => deal({ openTasks: [{ id: 't1', title: 'Call', dueDate: due }] });
  check('overdue: due yesterday fires', fires(od(ymd(-1)), 'overdue_followup'));
  check('overdue: due today does not', !fires(od(ymd(0)), 'overdue_followup'));
  const odr = evaluateDeal(od(ymd(-3)), S, TODAY, NOW).find((r) => r.type === 'overdue_followup');
  check('overdue details', odr?.details.daysOverdue === 3 && odr.details.id === 't1' && odr.details.title === 'Call', odr);
  check('overdue uses tenant-local today',
    fires(od('2026-11-27'), 'overdue_followup', S, '2026-11-28') && !fires(od('2026-11-27'), 'overdue_followup', S, '2026-11-27'));

  // closing soon
  const cl = (off: number) => deal({ expectedCloseDate: ymd(off) });
  check('closing_soon: today+7 fires', fires(cl(7), 'closing_soon'));
  check('closing_soon: today+8 does not', !fires(cl(8), 'closing_soon'));
  check('closing_soon: passed fires', fires(cl(-2), 'closing_soon'));
  check('closing_soon daysUntil negative when passed',
    evaluateDeal(cl(-2), S, TODAY, NOW).find((r) => r.type === 'closing_soon')?.details.daysUntil === -2);

  // warm_stale
  const ws = (over: Partial<DealFacts>) => deal({ stage: 'proposal', ...over });
  check('warm_stale: 7 days fires', fires(ws({ lastActivityAt: ago(7) }), 'warm_stale'));
  check('warm_stale: 6 days does not', !fires(ws({ lastActivityAt: ago(6) }), 'warm_stale'));
  check('warm_stale: never touched, older than 7d fires', fires(ws({ lastActivityAt: null, createdAt: ago(10) }), 'warm_stale'));
  check('warm_stale: never touched, new deal no', !fires(ws({ lastActivityAt: null, createdAt: ago(3) }), 'warm_stale'));
  check('warm_stale: non-warm does not', !fires(deal({ lastActivityAt: ago(30) }), 'warm_stale'));

  // quote
  const qd = (q: ReturnType<typeof quote> | null) => deal({ latestQuote: q as DealFacts['latestQuote'] });
  check('quote: 5 days fires', fires(qd(quote()), 'quote_unanswered'));
  check('quote: 4 days does not', !fires(qd(quote({ sentAt: ago(4) })), 'quote_unanswered'));
  check('quote: reply recorded after sent does not', !fires(qd(quote({ replyRecordedAt: ago(1) })), 'quote_unanswered'));
  check('quote: inbound since does not', !fires(qd(quote({ inboundSince: true })), 'quote_unanswered'));
  check('quote: superseded does not', !fires(qd(quote({ status: 'superseded' })), 'quote_unanswered'));
  check('quote reply applies only to its own sent quote',
    fires(qd(quote({ replyRecordedAt: ago(9) })), 'quote_unanswered'));

  // no_next_step
  const nn = (over: Partial<DealFacts>) => deal({ openTasks: [], ...over });
  check('no_next_step: no tasks fires', fires(nn({}), 'no_next_step'));
  check('no_next_step: future task does not', !fires(nn({ openTasks: [{ id: 't', title: 'x', dueDate: ymd(2) }] }), 'no_next_step'));
  check('no_next_step: task due today does not', !fires(nn({ openTasks: [{ id: 't', title: 'x', dueDate: ymd(0) }] }), 'no_next_step'));
  check('no_next_step: upcoming meeting does not', !fires(nn({ hasUpcomingMeeting: true }), 'no_next_step'));
  check('no_next_step: created 1 day ago does not', !fires(nn({ createdAt: ago(1) }), 'no_next_step'));
  check('no_next_step: undated task is not a next step', fires(nn({ openTasks: [{ id: 't', title: 'x', dueDate: null }] }), 'no_next_step'));

  // lifecycle
  const D = { dealId: 'd1', type: 'warm_stale' as const, details: { daysSinceActivity: 9 } };
  const ex = (over: Record<string, unknown>) => ({
    id: 'r1', dealId: 'd1', type: 'warm_stale' as const, status: 'open' as const, snoozedUntil: null,
    updatedAt: ago(1), resolvedAt: null, createdAt: ago(5), details: D.details, ...over,
  }) as Parameters<typeof diffReminders>[0][number];
  const diff = (e: Parameters<typeof diffReminders>[0], f = [D]) => diffReminders(e, f, NOW);
  check('lifecycle: create new', diff([]).create.length === 1);
  check('lifecycle: no duplicate for open', diff([ex({})]).create.length === 0);
  check('lifecycle: open details change updates', diff([ex({ details: { daysSinceActivity: 8 } })]).updateDetails.length === 1);
  check('lifecycle: open same details no update', diff([ex({})]).updateDetails.length === 0);
  check('lifecycle: resolve when cleared', diff([ex({})], []).resolve.join() === 'r1');
  const sn = (until: Date) => ex({ status: 'snoozed', snoozedUntil: until });
  check('lifecycle: snoozed not yet due stays', diff([sn(new Date(NOW.getTime() + DAY))]).reopen.length === 0);
  check('lifecycle: snoozed past and firing reopens', diff([sn(ago(0.1))]).reopen.join() === 'r1');
  check('lifecycle: snoozed past and cleared resolves', diff([sn(ago(0.1))], []).resolve.join() === 'r1');
  check('lifecycle: done within 3 days no create', diff([ex({ status: 'done', updatedAt: ago(2) })]).create.length === 0);
  check('lifecycle: done after 3 days creates new', diff([ex({ status: 'done', updatedAt: ago(3) })]).create.length === 1);
  check('lifecycle: done not reopened itself', diff([ex({ status: 'done', updatedAt: ago(4) })]).reopen.length === 0);
  const dis = ex({ status: 'dismissed' });
  check('lifecycle: dismissed hidden while firing', diff([dis]).create.length === 0 && diff([dis]).resolve.length === 0);
  check('lifecycle: dismissed resolves when cleared', diff([dis], []).resolve.join() === 'r1');
  check('lifecycle: new occurrence after dismissal resolved creates',
    diff([ex({ status: 'resolved', resolvedAt: ago(1) })]).create.length === 1);

  // rows
  const sum = (id: string, name: string, amt: number | null): [string, DealSummary] => [id, {
    dealId: id, name, companyName: 'Co', amountMinor: amt, currency: 'INR', stage: 'proposal',
    ownerId: 'u1', lastActivityDays: 10, nextStep: null,
  }];
  const deals = new Map([sum('a', 'A', 100), sum('b', 'B', 900), sum('c', 'C', 500)]);
  const rem = (dealId: string, type: (typeof TYPE_ORDER)[number], details: Record<string, unknown> = {}, status = 'open') =>
    ({ dealId, type, details, status }) as Parameters<typeof toDealRows>[0][number];
  const rows = toDealRows([
    rem('a', 'no_next_step'), rem('a', 'warm_stale', { daysSinceActivity: 10 }),
    rem('b', 'closing_soon', { daysUntil: 3 }), rem('c', 'closing_soon', { daysUntil: 2 }),
    rem('c', 'overdue_followup', { title: 'X', daysOverdue: 1 }), rem('b', 'warm_stale', {}, 'done'),
  ], deals);
  check('rows: one row per deal', rows.length === 3, rows.map((r) => r.dealId));
  check('rows: all reasons on row, type ordered', rows.find((r) => r.dealId === 'a')?.reasons.map((x) => x.type).join() === 'warm_stale,no_next_step');
  check('rows: ordered by top type then amount', rows.map((r) => r.dealId).join() === 'c,b,a', rows.map((r) => r.dealId));
  check('rows: ignores non-open reminders', rows.find((r) => r.dealId === 'b')?.reasons.length === 1);
  check('rows: topType', rows[0].topType === 'overdue_followup');
  // tiebreak: same top type and amount → deal name, then id (input order must not matter)
  const tieDeals = new Map([sum('z2', 'Beta', 500), sum('z1', 'Beta', 500), sum('y', 'Alpha', 500), sum('x', 'Gamma', 500)]);
  const tieIn = [rem('x', 'no_next_step'), rem('z2', 'no_next_step'), rem('z1', 'no_next_step'), rem('y', 'no_next_step')];
  const tie1 = toDealRows(tieIn, tieDeals).map((r) => r.dealId).join();
  const tie2 = toDealRows([...tieIn].reverse(), tieDeals).map((r) => r.dealId).join();
  check('rows: tiebreak by deal name then id', tie1 === 'y,z1,z2,x' && tie2 === tie1, { tie1, tie2 });
  check('copy overdue 1', reasonText('overdue_followup', { title: 'Call', daysOverdue: 1 }) === 'Task "Call" overdue by 1 day');
  check('copy overdue 3', reasonText('overdue_followup', { title: 'Call', daysOverdue: 3 }) === 'Task "Call" overdue by 3 days');
  check('copy closing in', reasonText('closing_soon', { daysUntil: 1 }) === 'Close date in 1 day' && reasonText('closing_soon', { daysUntil: 5 }) === 'Close date in 5 days');
  check('copy closing today', reasonText('closing_soon', { daysUntil: 0 }) === 'Close date today');
  check('copy closing passed', reasonText('closing_soon', { daysUntil: -2 }) === 'Close date passed 2 days ago' && reasonText('closing_soon', { daysUntil: -1 }) === 'Close date passed 1 day ago');
  check('copy warm_stale', reasonText('warm_stale', { daysSinceActivity: 10 }) === 'No activity for 10 days');
  check('copy warm_stale none', reasonText('warm_stale', { daysSinceActivity: null }) === 'No activity yet');
  check('copy quote', reasonText('quote_unanswered', { daysWaiting: 6 }) === 'No reply recorded since the quote was sent 6 days ago');
  check('copy no_next_step', reasonText('no_next_step', {}) === 'No next step planned');

  // settings schema
  check('settings patch ok', focusSettingsPatch.safeParse({ warmStaleDays: 10 }).success);
  check('settings patch rejects 0 days', !focusSettingsPatch.safeParse({ warmStaleDays: 0 }).success);
  check('settings patch rejects min>=max', !focusSettingsPatch.safeParse({ warmProbMin: 80, warmProbMax: 40 }).success);
  check('settings patch rejects bad time', !focusSettingsPatch.safeParse({ digestTime: '25:00' }).success);
  check('digest time accepts :00 and :30', ['00:00', '08:30', '09:00', '23:30'].every((t) => focusSettingsPatch.safeParse({ digestTime: t }).success));
  check('digest time rejects other minutes', ['08:15', '08:45', '08:01', '23:59'].every((t) => !focusSettingsPatch.safeParse({ digestTime: t }).success));
  const nanMsg = focusSettingsPatch.safeParse({ warmStaleDays: Number.NaN });
  check('blank number gets a friendly message', !nanMsg.success && nanMsg.error.issues[0]!.message === 'Enter a whole number between 1 and 90', !nanMsg.success ? nanMsg.error.issues : null);
  const nanPct = focusSettingsPatch.safeParse({ warmProbMin: Number.NaN, noNextStepGraceDays: 31 });
  check('friendly messages for pct and grace', !nanPct.success && nanPct.error.issues.every((i) => /^Enter a whole number between \d+ and \d+$/.test(i.message)), !nanPct.success ? nanPct.error.issues : null);

  // morning emails (pure render)
  {
    const er = await import('../src/lib/focus/email-render');
    const ctx = { appUrl: 'https://crm.test', tenantCurrency: 'INR' };
    const mk = (id: string, name: string, o: Partial<import('../src/lib/focus/rows').DealRow> = {}): import('../src/lib/focus/rows').DealRow => ({
      dealId: id, name, companyName: 'Acme', amountMinor: 500000, currency: 'INR', stage: 'proposal', ownerId: 'u1', ownerName: 'Rep One',
      reasons: [{ type: 'warm_stale', text: 'No activity for 9 days', details: {} }], topType: 'warm_stale', lastActivityDays: 9, nextStep: null, ...o,
    });
    const one = er.renderFocusEmail([mk('d1', 'Big <b>deal</b> & co')], ctx);
    check('email subject singular', one.subject === "Today's Focus: 1 deal needs you", one.subject);
    check('email subject plural', er.renderFocusEmail([mk('a', 'A'), mk('b', 'B'), mk('c', 'C')], ctx).subject === "Today's Focus: 3 deals need you");
    check('email links deal', one.html.includes('href="https://crm.test/dashboard/deals/d1"') && one.text.includes('https://crm.test/dashboard/deals/d1'));
    check('email escapes names', one.html.includes('Big &lt;b&gt;deal&lt;/b&gt; &amp; co') && !one.html.includes('<b>deal'));
    check('email has reason, company, footer', one.html.includes('No activity for 9 days') && one.html.includes('Acme') && one.html.includes('href="https://crm.test/dashboard?focus=1"') && one.text.includes('https://crm.test/dashboard?focus=1') && one.html.includes('Manage emails: Settings → Digests'));
    const rows = [
      mk('1', 'a', { ownerId: 'x', ownerName: 'X', reasons: [{ type: 'no_next_step', text: 'n', details: {} }] }),
      mk('2', 'b', { ownerId: 'y', ownerName: 'Y' }),
      mk('3', 'c', { ownerId: 'y', ownerName: 'Y' }),
      mk('4', 'd', { ownerId: 'z', ownerName: 'Z <i>', currency: 'USD', amountMinor: 999 }),
      mk('5', 'e', { ownerId: 'z', ownerName: 'Z <i>', amountMinor: null }),
    ];
    const ru = er.buildRollup(rows, 'INR');
    check('rollup ranks by stale warm then open', ru.reps.map((r) => r.userId).join() === 'y,z,x', ru.reps);
    check('rollup value at risk tenant currency only', ru.valueAtRiskMinor === 1500000 && ru.otherCurrencyDeals === 1, ru);
    const rr = er.renderFocusRollup(ru, ctx);
    check('rollup subject + other currencies + escaping', rr.subject === 'Team focus: 3 reps with deals needing attention' && rr.html.includes('+1 deal in other currencies') && rr.html.includes('Z &lt;i&gt;'));
    check('rollup subject singular', er.rollupSubject(1) === 'Team focus: 1 rep with deals needing attention');
  }

  // panel UI helpers + route helpers (pure)
  {
    const ui = await import('../src/lib/focus/ui');
    const http = await import('../src/app/api/focus/_lib/http');
    const { FocusError } = await import('../src/lib/focus/constants');
    check('ui snooze labels', ui.SNOOZE_OPTIONS.map((o) => `${o.until}=${o.label}`).join() === '1d=1 day,3d=3 days,1w=1 week', ui.SNOOZE_OPTIONS);
    // 20:00Z on 27 Nov is already 28 Nov 01:30 in Kolkata.
    const late = new Date('2026-11-27T20:00:00Z');
    const kb = ui.nextStepDateBounds(late, 'Asia/Kolkata');
    check('ui next-step bounds tenant-local (Kolkata rolls over)', kb.min === '2026-11-28' && kb.defaultDate === '2026-11-29', kb);
    const ub = ui.nextStepDateBounds(late, 'America/New_York');
    check('ui next-step bounds tenant-local (NY same day)', ub.min === '2026-11-27' && ub.defaultDate === '2026-11-28', ub);
    const eom = ui.nextStepDateBounds(new Date('2026-12-31T12:00:00Z'), 'UTC');
    check('ui next-step default crosses year', eom.defaultDate === '2027-01-01', eom);
    check('ui tenantToday', ui.tenantToday(late, 'Asia/Kolkata') === '2026-11-28');
    check('ui formatHm tz', ui.formatHm('2026-11-27T03:05:00Z', 'Asia/Kolkata') === '08:35' && ui.formatHm(new Date('2026-11-27T23:59:00Z'), 'UTC') === '23:59', ui.formatHm('2026-11-27T03:05:00Z', 'Asia/Kolkata'));
    check('ui formatHm midnight is 00', ui.formatHm('2026-11-27T18:30:00Z', 'Asia/Kolkata') === '00:00', ui.formatHm('2026-11-27T18:30:00Z', 'Asia/Kolkata'));
    check('ui formatHm null/bad', ui.formatHm(null, 'UTC') === null && ui.formatHm('nope', 'UTC') === null);
    check('ui last activity copy', ui.lastActivityLabel(null) === 'No activity yet' && ui.lastActivityLabel(0) === 'Last activity: today' && ui.lastActivityLabel(1) === 'Last activity: 1 day ago' && ui.lastActivityLabel(12) === 'Last activity: 12 days ago');
    check('ui next step copy', ui.nextStepLabel(null) === 'No next step' && ui.nextStepLabel('  ') === 'No next step' && ui.nextStepLabel('Call · 20 Dec') === 'Next step: Call · 20 Dec');
    const byType = ui.countByTopType([{ topType: 'no_next_step' }, { topType: 'warm_stale' }, { topType: 'no_next_step' }, { topType: 'overdue_followup' }]);
    check('ui counts by top type in urgency order', byType.map((b) => `${b.type}:${b.count}`).join() === 'overdue_followup:1,warm_stale:1,no_next_step:2', byType);
    check('ui counts empty', ui.countByTopType([]).length === 0);
    check('ui quoteIdOf', ui.quoteIdOf({ reasons: [{ type: 'warm_stale', text: '', details: {} }, { type: 'quote_unanswered', text: '', details: { id: 'q-9' } }] }) === 'q-9');
    check('ui quoteIdOf none', ui.quoteIdOf({ reasons: [{ type: 'warm_stale', text: '', details: {} }] }) === null && ui.quoteIdOf({ reasons: [{ type: 'quote_unanswered', text: '', details: {} }] }) === null);
    check('ui badge', ui.badgeText(0) === null && ui.badgeText(-1) === null && ui.badgeText(3) === '3' && ui.badgeText(120) === '99+');

    const { refreshIntervalMs } = await import('../src/lib/focus/constants');
    check('refresh interval: default 5 min, force 0, floor 2 s', refreshIntervalMs({}) === 300_000 && refreshIntervalMs({ force: true }) === 0 && refreshIntervalMs({ minIntervalMs: 0 }) === 2_000 && refreshIntervalMs({ minIntervalMs: 60_000 }) === 60_000);
    const st = (e: unknown) => http.focusErrorResponse(e).status;
    check('http FocusError → 403/404/400', st(new FocusError('forbidden', 'x')) === 403 && st(new FocusError('not_found', 'x')) === 404 && st(new FocusError('validation', 'x')) === 400);
    check('http unknown error → 500', st(new Error('boom')) === 500);
    const body = await http.focusErrorResponse(new FocusError('not_found', 'Nothing to act on for this deal.')).json();
    check('http error body', body.error === 'Nothing to act on for this deal.' && body.code === 'not_found', body);
    check('http no-store', http.focusErrorResponse(new Error('x')).headers.get('Cache-Control') === 'no-store');
    let zodStatus = 0;
    try { http.parseActionBody({ kind: 'snooze', until: '2w' }); } catch (e) { zodStatus = st(e); }
    check('http bad snooze → 400', zodStatus === 400);
    const ok = (f: () => unknown) => { try { f(); return true; } catch { return false; } };
    check('http action bodies', ok(() => http.parseActionBody({ kind: 'snooze', until: '1w' })) && ok(() => http.parseActionBody({ kind: 'done' })) && ok(() => http.parseActionBody({ kind: 'dismiss', reason: 'wrong_data' })));
    check('http rejects bad dismiss / unknown kind', !ok(() => http.parseActionBody({ kind: 'dismiss', reason: 'meh' })) && !ok(() => http.parseActionBody({ kind: 'nuke' })) && !ok(() => http.parseActionBody({})));
    check('http next-step body', ok(() => http.parseNextStepBody({ text: 'Call', dueDate: '2026-12-01' })) && !ok(() => http.parseNextStepBody({ text: 'Call', dueDate: '1/12/2026' })));
    check('http reply body', ok(() => http.parseReplyBody({})) && ok(() => http.parseReplyBody(null)) && ok(() => http.parseReplyBody({ note: 'ok' })) && !ok(() => http.parseReplyBody({ note: 5 })));
    check('http view', http.parseView(new URLSearchParams('view=team')) === 'team' && http.parseView(new URLSearchParams('view=x')) === 'mine' && http.parseView(new URLSearchParams('')) === 'mine');
    let badJson = 0;
    try { await http.readJson(new Request('http://x', { method: 'POST', body: '{nope' })); } catch (e) { badJson = st(e); }
    check('http malformed JSON → 400', badJson === 400);
  }

  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? `  ${r.detail}` : ''}`);
  const passed = results.filter((r) => r.ok).length;
  console.log(`\nfocus selftest: ${passed} passed, ${results.length - passed} failed`);
  process.exit(exitCode);
}
main().catch((e) => { console.error(e); process.exit(1); });
