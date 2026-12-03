import { can } from '../src/lib/rbac';
import {
  groupKeyOf,
  normalizeProspectInput,
  editBlock,
  canSeeProspect,
  claimBlock,
  releaseBlock,
  parseProspectFilters,
  prospectInputSchema,
  prospectSettingsError,
  SETTINGS_MESSAGES,
  sourceChoices,
  PROSPECT_SOURCES,
  prospectSourcesError,
  stageMoveBlock,
  type ProspectCard,
} from '../src/lib/prospects/rules';
import { promoteBlock } from '../src/lib/prospects/promote/rules';

/**
 * Pure self-test for the Prospect Board rules (no DB).
 *   tsx scripts/selftest-prospects.ts
 */
let exitCode = 0;
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown) {
  results.push({ name, ok, detail: detail === undefined ? undefined : JSON.stringify(detail) });
  if (!ok) exitCode = 1;
}

const base = { companyName: 'Acme Pvt Ltd', sourceTag: 'expo' };
const parse = (extra: Record<string, unknown>) => prospectInputSchema.safeParse({ ...base, ...extra });

check('input: blank company rejected', prospectInputSchema.safeParse({ companyName: '   ', sourceTag: 'x' }).success === false);
{
  const r = parse({ clusterTags: [' SaaS', 'saas', 'Pune ', ''] });
  check('input: tags cleaned', r.success && JSON.stringify(r.data.clusterTags) === '["saas","pune"]', r.success ? r.data.clusterTags : r.error.issues);
  const many = parse({ clusterTags: Array.from({ length: 25 }, (_, i) => `t${i}`) });
  check('input: 25 tags capped at 20', many.success && many.data.clusterTags.length === 20);
  check('input: 60-char tag rejected', parse({ clusterTags: ['a'.repeat(60)] }).success === false);
  const e = parse({ contactEmail: '' });
  check('input: empty string -> null', e.success && e.data.contactEmail === null, e.success ? e.data.contactEmail : e.error.issues);
}
{
  const r = parse({ contactPhone: '098765 43210', domain: 'https://www.Acme.com/about', contactEmail: ' Foo@Acme.COM ' });
  if (!r.success) check('normalize: parse', false, r.error.issues);
  else {
    const v = normalizeProspectInput(r.data);
    check('normalize: phone', v.phoneNormalized === '+919876543210', v.phoneNormalized);
    check('normalize: domain', v.domain === 'acme.com', v.domain);
    check('normalize: name', v.normalizedName === 'acme', v.normalizedName);
    check('normalize: email', v.emailNormalized === 'foo@acme.com', v.emailNormalized);
  }
}

const mk = (o: Partial<{ claimedBy: string | null; claimExpiresAt: Date | null; promotedDealId: string | null; deletedAt: Date | null; stage: 'dump' | 'researching' | 'qualified' | 'ready' | 'parked' }> = {}) => ({
  claimedBy: null, claimExpiresAt: null, promotedDealId: null, deletedAt: null, stage: 'dump' as const, ...o,
});
const me = { userId: 'u1', role: 'member' as const };
{
  const day = 86_400_000;
  check("move: member moves other's EXPIRED claim -> null", stageMoveBlock(mk({ claimedBy: 'u2', claimExpiresAt: new Date(Date.now() - day) }), 'qualified', me) === null);
  check("move: member moves other's active claim -> 'claimed_by_other'", stageMoveBlock(mk({ claimedBy: 'u2', claimExpiresAt: new Date(Date.now() + day) }), 'qualified', me) === 'claimed_by_other');
}
check('move: member moves own claimed card', stageMoveBlock(mk({ claimedBy: 'u1' }), 'qualified', me) === null);
check("move: member moves other's claimed", stageMoveBlock(mk({ claimedBy: 'u2' }), 'qualified', me) === 'claimed_by_other');
check("move: manager moves other's claimed", stageMoveBlock(mk({ claimedBy: 'u2' }), 'qualified', { userId: 'm', role: 'manager' }) === null);
check('move: promoted', stageMoveBlock(mk({ promotedDealId: 'd' }), 'qualified', me) === 'promoted');
check('move: deleted', stageMoveBlock(mk({ deletedAt: new Date() }), 'qualified', me) === 'deleted');
check('move: viewer', stageMoveBlock(mk(), 'qualified', { userId: 'v', role: 'viewer' }) === 'no_permission');
check('move: same stage', stageMoveBlock(mk(), 'dump', me) === 'same_stage');
check("edit: member edits other's claimed card", editBlock(mk({ claimedBy: 'u2' }), me) === null);
check('edit: promoted blocked', editBlock(mk({ promotedDealId: 'd' }), me) === 'promoted');
check('edit: viewer blocked', editBlock(mk(), { userId: 'v', role: 'viewer' }) === 'no_permission');

const f = parseProspectFilters({ stage: 'won', groupBy: 'x', mine: '1' });
check('filters: junk ignored', JSON.stringify(f) === JSON.stringify({ mine: true }), f);

const card = (o: Partial<ProspectCard>): ProspectCard => ({
  id: 'p', companyName: 'A', contactName: null, contactEmail: null, sourceTag: 's', clusterTags: [],
  industry: null, city: null, state: null, sizeBand: null, productFitOfferingId: null, productFitName: null,
  icpScore: null, stage: 'dump', claimedBy: null, claimExpiresAt: null, votesKnowSomeone: 0, votesPriority: 0,
  promotedDealId: null, lastActivityAt: new Date(), ...o,
});
check('group: null industry -> None lane', groupKeyOf(card({}), 'industry').key === '__none' && groupKeyOf(card({}), 'industry').label === 'None');
check('group: industry case-insensitive', groupKeyOf(card({ industry: 'Textiles' }), 'industry').key === groupKeyOf(card({ industry: 'textiles ' }), 'industry').key && groupKeyOf(card({ industry: ' Textiles ' }), 'industry').label === 'Textiles');
check('group: source_tag case-insensitive', groupKeyOf(card({ sourceTag: 'Expo' }), 'source_tag').key === groupKeyOf(card({ sourceTag: 'expo' }), 'source_tag').key);
check('group: territory', groupKeyOf(card({ state: 'MH', city: 'Pune' }), 'territory').label === 'MH · Pune', groupKeyOf(card({ state: 'MH', city: 'Pune' }), 'territory'));
check('group: product_fit', groupKeyOf(card({ productFitOfferingId: 'o1', productFitName: 'CRM' }), 'product_fit').label === 'CRM');

const dayMs = 86_400_000;
check('claim: member on unclaimed', claimBlock(mk(), me) === null);
check("claim: member on other's active", claimBlock(mk({ claimedBy: 'u2', claimExpiresAt: new Date(Date.now() + dayMs) }), me) === 'claimed_by_other');
check("claim: member on other's expired", claimBlock(mk({ claimedBy: 'u2', claimExpiresAt: new Date(Date.now() - dayMs) }), me) === null);
check('claim: viewer', claimBlock(mk(), { userId: 'v', role: 'viewer' }) === 'no_permission');
check('claim: own active claim extends', claimBlock(mk({ claimedBy: 'u1', claimExpiresAt: new Date(Date.now() + dayMs) }), me) === null);
check('claim: promoted/deleted', claimBlock(mk({ promotedDealId: 'd' }), me) === 'promoted' && claimBlock(mk({ deletedAt: new Date() }), me) === 'deleted');
check("release: manager on other's claim", releaseBlock(mk({ claimedBy: 'u2', claimExpiresAt: new Date(Date.now() + dayMs) }), { userId: 'm', role: 'manager' }) === null);
check("release: member on other's claim", releaseBlock(mk({ claimedBy: 'u2', claimExpiresAt: new Date(Date.now() + dayMs) }), me) === 'claimed_by_other');
check('release: unclaimed', releaseBlock(mk(), me) === 'not_claimed');
check('release: own claim', releaseBlock(mk({ claimedBy: 'u1' }), me) === null);

check('rbac: viewer manageProspects', can('viewer', 'manageProspects') === false);
check('rbac: member manageProspectClaims', can('member', 'manageProspectClaims') === false);
check('rbac: manager bulkParkProspects', can('manager', 'bulkParkProspects') === true);

// ---- promote preconditions ----
{
  const pr = (o: Record<string, unknown> = {}) => ({ ...mk(), companyName: 'Acme', emailNormalized: 'a@acme.in' as string | null, phoneNormalized: null as string | null, ...o });
  const active = new Date(Date.now() + dayMs);
  const scoped = { holderInScope: true };
  const out = { holderInScope: false };
  check('promote: ok', promoteBlock(pr(), me, scoped) === null);
  check('promote: viewer', promoteBlock(pr(), { userId: 'v', role: 'viewer' }, scoped) === 'no_permission');
  check('promote: deleted/promoted', promoteBlock(pr({ deletedAt: new Date() }), me, scoped) === 'deleted' && promoteBlock(pr({ promotedDealId: 'd' }), me, scoped) === 'promoted');
  check('promote: parked', promoteBlock(pr({ stage: 'parked' }), me, scoped) === 'parked');
  check('promote: no email/phone', promoteBlock(pr({ emailNormalized: null }), me, scoped) === 'missing_contact');
  check('promote: phone only ok', promoteBlock(pr({ emailNormalized: null, phoneNormalized: '+919845012345' }), me, scoped) === null);
  check('promote: blank company', promoteBlock(pr({ companyName: '  ' }), me, scoped) === 'missing_contact');
  check("promote: member on other's active claim", promoteBlock(pr({ claimedBy: 'u2', claimExpiresAt: active }), me, scoped) === 'claimed_by_other');
  check("promote: member on other's expired claim", promoteBlock(pr({ claimedBy: 'u2', claimExpiresAt: new Date(Date.now() - dayMs) }), me, scoped) === null);
  check('promote: member own claim', promoteBlock(pr({ claimedBy: 'u1', claimExpiresAt: active }), me, scoped) === null);
  check('promote: manager out of scope', promoteBlock(pr({ claimedBy: 'u2', claimExpiresAt: active }), { userId: 'm', role: 'manager' }, out) === 'out_of_scope');
  check('promote: manager in scope', promoteBlock(pr({ claimedBy: 'u2', claimExpiresAt: active }), { userId: 'm', role: 'manager' }, scoped) === null);
  check("promote: owner on other's claim", promoteBlock(pr({ claimedBy: 'u2', claimExpiresAt: active }), { userId: 'o', role: 'owner' }, out) === null);
}

/* ---------------- settings validation (final review M5) ---------------- */
{
  const ok = { claimDays: 14, claimExpiryEnabled: true, autoParkDays: 45, autoParkEnabled: true, enrichmentEnabled: false };
  check('settings: valid input -> null', prospectSettingsError(ok) === null);
  check('settings: bounds accepted (1, 90, 7, 365)', prospectSettingsError({ ...ok, claimDays: 1, autoParkDays: 7 }) === null && prospectSettingsError({ ...ok, claimDays: 90, autoParkDays: 365 }) === null);
  for (const bad of [0, 91, 1.5, Number.NaN]) {
    check(`settings: claimDays ${bad} -> friendly message`, prospectSettingsError({ ...ok, claimDays: bad }) === SETTINGS_MESSAGES.claimDays, prospectSettingsError({ ...ok, claimDays: bad }));
  }
  for (const bad of [6, 366, 10.5, Number.NaN]) {
    check(`settings: autoParkDays ${bad} -> friendly message`, prospectSettingsError({ ...ok, autoParkDays: bad }) === SETTINGS_MESSAGES.autoParkDays, prospectSettingsError({ ...ok, autoParkDays: bad }));
  }
  check('settings: claim length is 1–90 days', SETTINGS_MESSAGES.claimDays === 'Claim length must be 1–90 days.' && SETTINGS_MESSAGES.autoParkDays === 'Auto-park must be 7–365 days.');
}

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? `  ${r.detail}` : ''}`);
// ---- visibility ----
{
  const live = new Date(Date.now() + dayMs);
  const gone = new Date(Date.now() - dayMs);
  const v = (createdBy: string | null, claimedBy: string | null = null, claimExpiresAt: Date | null = null) => ({ createdBy, claimedBy, claimExpiresAt });
  check('see: own unclaimed (also what Ask Mira adds)', canSeeProspect(v('u1'), 'u1'));
  check("see: not another rep's unclaimed", !canSeeProspect(v('u2'), 'u1'));
  check('see: live claim, and one that never expires', canSeeProspect(v('u2', 'u1', live), 'u1') && canSeeProspect(v('u2', 'u1'), 'u1'));
  check('see: not through an expired claim', !canSeeProspect(v('u2', 'u1', gone), 'u1'));
  check('see: creator still sees it when someone else claims it', canSeeProspect(v('u1', 'u2', live), 'u1'));
  check('see: no creator and no claim is hidden from reps', !canSeeProspect(v(null), 'u1'));
  check('see: no restriction (manager, admin, owner) sees everything', canSeeProspect(v(null), null) && canSeeProspect(v('u2', 'u3', live), null));
}

// ---- source choices ----
{
  const ws = ['WhatsApp', 'Call', 'Trade show'];
  const plain = sourceChoices(ws);
  check('sources: the workspace list in order', JSON.stringify(plain) === JSON.stringify(ws), plain);
  const withOld = sourceChoices(ws, ['call', ' Pune expo ', null, 'pune expo', '']);
  check(
    'sources: older values appended once, case-insensitive, list ones not repeated',
    JSON.stringify(withOld) === JSON.stringify([...ws, 'Pune expo']),
    withOld,
  );
  check('sources: default list has the five standard sources', PROSPECT_SOURCES.length === 5);
  const blank = prospectInputSchema.safeParse({ companyName: 'Acme', sourceTag: '' });
  check('sources: blank source -> "Pick a source."', !blank.success && blank.error.issues[0]?.message === 'Pick a source.', blank);
  check('source list: valid', prospectSourcesError(['WhatsApp', 'Mail']) === null);
  check('source list: empty rejected', prospectSourcesError([]) === 'Keep at least one source.');
  check('source list: blank rejected', prospectSourcesError(['Mail', '  ']) === 'A source cannot be blank.');
  check('source list: case-insensitive repeat rejected', prospectSourcesError(['Mail', 'mail']) === 'Each source must be different.');
  check('source list: 31 rejected', prospectSourcesError(Array.from({ length: 31 }, (_, i) => `s${i}`)) === 'At most 30 sources.');
}

const passed = results.filter((r) => r.ok).length;
console.log(`\nprospects selftest: ${passed} passed, ${results.length - passed} failed`);
process.exit(exitCode);
