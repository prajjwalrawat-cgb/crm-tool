import type { MembershipRole } from '@/db/schema';

/**
 * Role → permission map. The single source of truth for what each role can do.
 * Adding a new permission is a one-line edit here; nothing else in the app
 * needs to know.
 *
 * Role intent:
 *   - owner: everything, including managing roles and removing other owners.
 *   - admin: CRM management + member management (invite/remove). Cannot
 *     change roles to/from owner.
 *   - manager: team-visibility tier — sees reports, team performance, can
 *     invite members, but cannot edit infrastructure (workflows / AI /
 *     org settings).
 *   - member: read/write basic CRM data. No destructive admin operations.
 *   - viewer: read-only (reserved; not in any write permission).
 */
const PERMISSIONS = {
  manageMembers: ['owner', 'admin'],
  inviteMembers: ['owner', 'admin', 'manager'],
  revokeInvitations: ['owner', 'admin'],
  removeMembers: ['owner', 'admin'],
  /** Only owners may promote/demote roles. Admins cannot mint new admins. */
  manageRoles: ['owner'],

  manageCompanies: ['owner', 'admin', 'manager', 'member'],
  deleteCompanies: ['owner', 'admin'],
  // Restore mirrors delete: anyone authorized to soft-delete may
  // recover their own (or a peer's) action. Without this, admins
  // who deleted a row by mistake cannot recover it themselves.
  restoreCompanies: ['owner', 'admin'],
  // Permanent delete is destructive and irreversible — owner only.
  hardDeleteCompanies: ['owner'],

  manageContacts: ['owner', 'admin', 'manager', 'member'],
  deleteContacts: ['owner', 'admin'],
  restoreContacts: ['owner', 'admin'],
  hardDeleteContacts: ['owner'],

  manageDeals: ['owner', 'admin', 'manager', 'member'],
  // Managers may soft-delete deals (recoverable by owner/admin from
  // Recently deleted). Restore and permanent delete stay admin-level.
  deleteDeals: ['owner', 'admin', 'manager'],
  restoreDeals: ['owner', 'admin'],
  hardDeleteDeals: ['owner'],
  /**
   * Assigning a deal owner to *someone else*. Only owner + manager. A
   * manager additionally cannot assign to an owner (enforced separately,
   * since that depends on the target's role, not just the actor's).
   */
  assignDeals: ['owner', 'manager'],
  /**
   * Approving (or rejecting) a deal at the Won stage. Managers and above.
   * A deal moved to Won by a plain member sits 'pending' until one of these
   * roles approves it; approval is what makes it count toward sales targets.
   */
  approveDeals: ['owner', 'admin', 'manager'],
  /** Setting per-member annual sales targets. Admin tier only. */
  manageTargets: ['owner', 'admin'],
  /**
   * Defining per-stage entry requirements ("Stage Gates" / Path, Module 1)
   * and toggling per-workspace Phase-2 feature flags. Admin tier only —
   * these change the rules every rep's deals are validated against.
   */
  manageStageGates: ['owner', 'admin'],
  /**
   * Overriding a deal's forecast category (Module 4). Manager tier and above —
   * the forecast is a manager-owned view, but reps don't reclassify it.
   */
  manageForecast: ['owner', 'admin', 'manager'],
  /**
   * Editing the Offerings catalog (0066) — what the workspace sells. Admin
   * tier, same as Stage gates and Custom fields: renaming or retiring an
   * offering re-labels every deal tagged with it and moves numbers in every
   * funnel, so it is a workspace-shape change, not a per-deal one.
   *
   * TAGGING a deal with an offering is NOT this permission — that rides on
   * `manageDeals`, because a rep must be able to say what their own deal is
   * selling.
   */
  manageOfferings: ['owner', 'admin'],
  /**
   * Creating and editing per-resource incentive plans, the tenant template,
   * bulk rate changes, and switching a plan's actuals source. Admin tier,
   * same as `manageTargets` — these set what people get paid.
   */
  manageIncentives: ['owner', 'admin'],
  /**
   * Creating, editing, duplicating, archiving quote templates, choosing the
   * default, and the quote numbering settings. Admin tier: these set the
   * look and wording of every outgoing quote.
   */
  manageQuoteTemplates: ['owner', 'admin'],
  /**
   * Creating and editing quotes, revising sent quotes, re-applying a template.
   * Same tier as `manageDeals`. Viewers can read and download quotes but not
   * change them. Setting a deal's amount from a quote additionally requires
   * `manageDeals` (it patches the deal), enforced in the action.
   */
  manageQuotes: ['owner', 'admin', 'manager', 'member'],
  /**
   * Reading OTHER people's incentive plans and the roll-up. Everyone may read
   * their own (see `lib/incentives/access`); this is the team view, and
   * matches who already sees every rep's targets.
   */
  viewTeamIncentives: ['owner', 'admin', 'manager'],
  /**
   * Collections diagnostic (0069). Signing off a credit period longer than
   * the workspace standard — the "sales head / finance" approval. Same tier
   * as approving a Won deal.
   */
  approveCreditTerms: ['owner', 'admin', 'manager'],
  /**
   * Recording (and correcting) payments received against an invoice. Not the
   * rep: a payment is what the report — and later, payouts — trust as cash in,
   * so it is entered by the people who sign off deals, not by the person whose
   * number it moves.
   */
  recordPayments: ['owner', 'admin', 'manager'],
  /** The Credit Period vs Achievement report. Team view, like Targets. */
  viewCollections: ['owner', 'admin', 'manager'],
  /** The workspace standard credit period. Admin tier. */
  manageCollectionSettings: ['owner', 'admin'],
  /**
   * Lead capture (0072): lead sources, capture forms, distribution rules and
   * routing profiles. Admin tier — these decide who gets every inbound lead.
   */
  manageLeadCapture: ['owner', 'admin'],
  /** Work the unassigned queue / reassign a captured lead to another rep. */
  assignLeads: ['owner', 'admin', 'manager'],
  /** Bulk-import leads from CSV. */
  importLeads: ['owner', 'admin', 'manager'],
  /** Prospect Board: create, edit, move and tag prospect cards. */
  manageProspects: ['owner', 'admin', 'manager', 'member'],
  /** Prospect Board: claim a prospect, release own claim, vote. */
  claimProspects: ['owner', 'admin', 'manager', 'member'],
  /** Prospect Board: promote a ready prospect to a deal (lead). */
  promoteProspects: ['owner', 'admin', 'manager', 'member'],
  /** Prospect Board: release or reassign someone else's claim. */
  manageProspectClaims: ['owner', 'admin', 'manager'],
  /** Prospect Board: bulk-park prospects (e.g. stale clean-up). */
  bulkParkProspects: ['owner', 'admin', 'manager'],
  /** Prospect Board: team-level reports (funnel, source quality). */
  viewProspectReports: ['owner', 'admin', 'manager'],
  /** Today's Focus: reminder rules, morning time and emails. Admin tier. */
  manageFocusSettings: ['owner', 'admin'],
  /** Field Meetings: see the team's day board (reps see only their own). */
  viewFieldTeam: ['owner', 'admin', 'manager'],
  /** Field Meetings: check-in radius, grace, MOM due and tracking hours. */
  manageFieldSettings: ['owner', 'admin'],
  /** Field Meetings: the check-in time window (opens before start / closes after end). */
  manageFieldCheckinWindow: ['owner', 'admin', 'manager'],
  /** Field Meetings: pin a company / meeting site. Reps can never set or move a site. */
  pinFieldSites: ['owner', 'admin', 'manager'],
} as const satisfies Record<string, readonly MembershipRole[]>;

export type Permission = keyof typeof PERMISSIONS;

const ALLOWED = Object.fromEntries(
  (Object.entries(PERMISSIONS) as Array<[Permission, readonly MembershipRole[]]>).map(
    ([key, roles]) => [key, new Set(roles)],
  ),
) as unknown as Record<Permission, ReadonlySet<MembershipRole>>;

export function can(
  role: MembershipRole | null | undefined,
  permission: Permission,
): boolean {
  if (!role) return false;
  return ALLOWED[permission].has(role);
}

/* -------- named convenience helpers (the API spec'd by the task) -------- */

type RoleArg = MembershipRole | null | undefined;

export const canManageMembers = (role: RoleArg) => can(role, 'manageMembers');
export const canInviteMembers = (role: RoleArg) => can(role, 'inviteMembers');
export const canRevokeInvitations = (role: RoleArg) =>
  can(role, 'revokeInvitations');
export const canRemoveMembers = (role: RoleArg) => can(role, 'removeMembers');
export const canManageRoles = (role: RoleArg) => can(role, 'manageRoles');

export const canManageCompanies = (role: RoleArg) => can(role, 'manageCompanies');
export const canDeleteCompanies = (role: RoleArg) => can(role, 'deleteCompanies');
export const canRestoreCompanies = (role: RoleArg) => can(role, 'restoreCompanies');

export const canManageContacts = (role: RoleArg) => can(role, 'manageContacts');
export const canDeleteContacts = (role: RoleArg) => can(role, 'deleteContacts');
export const canRestoreContacts = (role: RoleArg) => can(role, 'restoreContacts');

export const canManageDeals = (role: RoleArg) => can(role, 'manageDeals');
export const canDeleteDeals = (role: RoleArg) => can(role, 'deleteDeals');
export const canRestoreDeals = (role: RoleArg) => can(role, 'restoreDeals');
export const canAssignDeals = (role: RoleArg) => can(role, 'assignDeals');
export const canApproveDeals = (role: RoleArg) => can(role, 'approveDeals');
export const canManageTargets = (role: RoleArg) => can(role, 'manageTargets');
export const canManageStageGates = (role: RoleArg) =>
  can(role, 'manageStageGates');
export const canManageForecast = (role: RoleArg) => can(role, 'manageForecast');
export const canManageOfferings = (role: RoleArg) =>
  can(role, 'manageOfferings');
export const canManageIncentives = (role: RoleArg) =>
  can(role, 'manageIncentives');

export const canManageProspects = (role: RoleArg) => can(role, 'manageProspects');
export const canClaimProspects = (role: RoleArg) => can(role, 'claimProspects');
export const canPromoteProspects = (role: RoleArg) => can(role, 'promoteProspects');
export const canManageProspectClaims = (role: RoleArg) =>
  can(role, 'manageProspectClaims');
export const canBulkParkProspects = (role: RoleArg) => can(role, 'bulkParkProspects');
export const canViewProspectReports = (role: RoleArg) =>
  can(role, 'viewProspectReports');

export const canHardDeleteCompanies = (role: RoleArg) =>
  can(role, 'hardDeleteCompanies');
export const canHardDeleteContacts = (role: RoleArg) =>
  can(role, 'hardDeleteContacts');
export const canHardDeleteDeals = (role: RoleArg) => can(role, 'hardDeleteDeals');

/** Composite helpers used by the recently-deleted page. */
export const canRestoreAnything = (role: RoleArg) =>
  canRestoreCompanies(role) ||
  canRestoreContacts(role) ||
  canRestoreDeals(role);

export const canHardDeleteAnything = (role: RoleArg) =>
  canHardDeleteCompanies(role) ||
  canHardDeleteContacts(role) ||
  canHardDeleteDeals(role);

/* -------- ranking helper for UI sort/compare -------- */

const RANK: Record<MembershipRole, number> = {
  owner: 30,
  admin: 20,
  manager: 15,
  member: 10,
  viewer: 5,
};

export function compareRoles(a: MembershipRole, b: MembershipRole): number {
  return RANK[a] - RANK[b];
}
