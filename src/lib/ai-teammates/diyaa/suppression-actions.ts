import 'server-only';

import { z } from 'zod';

import { FORBIDDEN_RESULT, isWorkspaceAdmin, type SettingsResult, type SettingsUser } from '../settings-actions';
import { addSuppression, normaliseEmail, removeSuppression, suppressedAmong } from './suppressions';

/**
 * Authorisation and validation behind the do-not-email list and the compose
 * warning. The 'use server' files resolve the session and call in here inside
 * a tenant context.
 */

export const MAX_WARNING_ADDRESSES = 50;

const emailSchema = z.email('Enter a valid email address.').max(254, 'Enter a valid email address.');

/** Admin: list an address by hand. Never throws on a duplicate. */
export async function addSuppressionCore(user: SettingsUser, email: unknown): Promise<SettingsResult> {
  if (!isWorkspaceAdmin(user.role)) return FORBIDDEN_RESULT;
  const parsed = emailSchema.safeParse(typeof email === 'string' ? normaliseEmail(email) : email);
  if (!parsed.success) return { ok: false, reason: 'invalid', message: 'Enter a valid email address.' };
  const { added } = await addSuppression({ tenantId: user.tenantId, email: parsed.data, reason: 'manual', source: 'manual', createdBy: user.userId });
  if (!added) return { ok: false, reason: 'invalid', message: 'That address is already on the list.' };
  return { ok: true };
}

export async function removeSuppressionCore(user: SettingsUser, id: unknown): Promise<SettingsResult> {
  if (!isWorkspaceAdmin(user.role)) return FORBIDDEN_RESULT;
  if (!z.uuid().safeParse(id).success) return { ok: false, reason: 'not_found', message: 'Entry not found.' };
  const removed = await removeSuppression(user.tenantId, id as string);
  return removed ? { ok: true } : { ok: false, reason: 'not_found', message: 'Entry not found.' };
}

/**
 * For the compose drawer: which of these addresses are listed. Open to any
 * member who can compose; returns only the addresses passed in. Advisory, so
 * bad input or a failure yields an empty list rather than an error.
 */
export async function suppressionWarningsCore(user: { tenantId: string }, emails: unknown): Promise<Array<{ email: string; since: string }>> {
  if (!Array.isArray(emails)) return [];
  const valid = emails
    .slice(0, MAX_WARNING_ADDRESSES)
    .filter((e): e is string => typeof e === 'string')
    .map(normaliseEmail)
    .filter((e) => emailSchema.safeParse(e).success);
  if (valid.length === 0) return [];
  try {
    const hits = await suppressedAmong(user.tenantId, valid);
    return [...hits.entries()].map(([email, since]) => ({ email, since: since.toISOString() }));
  } catch {
    return [];
  }
}
