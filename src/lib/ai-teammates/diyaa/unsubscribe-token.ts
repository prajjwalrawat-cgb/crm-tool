import 'server-only';

import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed unsubscribe tokens: base64url(JSON{t,e}) + '.' + base64url(HMAC-SHA256(secret, payloadPart)).
 * The secret is read at call time. Without it nothing is signed or verified.
 */

const MAX_TOKEN_LENGTH = 1024;

function secret(): string | null {
  const s = process.env.UNSUBSCRIBE_SECRET?.trim();
  return s ? s : null;
}

function sig(key: string, payloadPart: string): Buffer {
  return createHmac('sha256', key).update(payloadPart).digest();
}

export function signUnsubscribeToken(p: { tenantId: string; email: string }): string | null {
  const key = secret();
  if (!key) return null;
  const payload = Buffer.from(JSON.stringify({ t: p.tenantId, e: p.email.trim().toLowerCase() }), 'utf8').toString('base64url');
  return `${payload}.${sig(key, payload).toString('base64url')}`;
}

export function verifyUnsubscribeToken(token: string): { tenantId: string; email: string } | null {
  try {
    const key = secret();
    if (!key || typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const [payload, given] = parts as [string, string];
    const expected = sig(key, payload);
    const got = Buffer.from(given, 'base64url');
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
    // Reject non-canonical encodings of the signature (base64url ignores stray trailing bits).
    if (got.toString('base64url') !== given) return null;
    const obj = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { t?: unknown; e?: unknown };
    if (typeof obj.t !== 'string' || typeof obj.e !== 'string' || !obj.t || !obj.e.trim()) return null;
    return { tenantId: obj.t, email: obj.e.trim().toLowerCase() };
  } catch {
    return null;
  }
}

/** "jane.doe@acme.com" -> "j•••@acme.com". Never throws. */
export function maskEmail(e: string): string {
  const at = e.lastIndexOf('@');
  if (at < 1) return '\u2022\u2022\u2022';
  return `${e[0]}\u2022\u2022\u2022${e.slice(at)}`;
}

// Same expression as appUrl() in src/lib/reports/manager/digest.ts; that module pulls in db and
// email providers, so it is recomputed here rather than imported.
function baseUrl(): string {
  return (process.env.APP_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000').replace(/\/$/, '');
}

function absolute(path: string): string {
  return `${baseUrl()}${path}`;
}

/** In production an unsubscribe link must be https (the localhost fallback would ship a dead link). */
export function unsubscribeBaseOk(): boolean {
  return process.env.NODE_ENV !== 'production' || baseUrl().startsWith('https://');
}

export function unsubscribeUrl(token: string): string {
  return absolute(`/api/public/unsubscribe/${token}`);
}

export function unsubscribePageUrl(token: string): string {
  return absolute(`/unsubscribe/${token}`);
}
