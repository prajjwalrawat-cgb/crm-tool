/**
 * Per-message sender fields. `buildFromHeader` produces a single,
 * well-formed From value from an owner's display name; `readOutboundMeta`
 * defensively reads `email_messages.metadata.outbound` (jsonb, so nothing
 * about its shape can be trusted).
 */

export type OutboundMeta = {
  from?: string;
  replyTo?: string;
  headers?: Record<string, string>;
};

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
// eslint-disable-next-line no-control-regex
const HAS_CONTROL = /[\u0000-\u001f\u007f]/;

function addressOf(emailFrom: string): string {
  const m = /<([^<>]*)>\s*$/.exec(emailFrom);
  return (m ? m[1]! : emailFrom).replace(CONTROL_CHARS, '').trim();
}

/**
 * `"Name" <addr>`, or the bare address when the name is empty. The address
 * is taken from `emailFrom` (bare or `Name <addr>`). CR/LF and other control
 * characters are stripped from the name and `\` / `"` are escaped, so a
 * hostile display name cannot add headers or break out of the quoted string.
 */
export function buildFromHeader(displayName: string | null, emailFrom: string): string {
  const addr = addressOf(emailFrom);
  const name = (displayName ?? '')
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\"]/g, (c) => `\\${c}`);
  return name ? `"${name}" <${addr}>` : addr;
}

function cleanString(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t && !HAS_CONTROL.test(t) ? t : undefined;
}

/** Validated view of `metadata.outbound`; malformed parts are dropped. */
export function readOutboundMeta(metadata: unknown): OutboundMeta {
  if (!metadata || typeof metadata !== 'object') return {};
  const raw = (metadata as Record<string, unknown>).outbound;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const o = raw as Record<string, unknown>;
  const out: OutboundMeta = {};
  const from = cleanString(o.from);
  if (from) out.from = from;
  const replyTo = cleanString(o.replyTo);
  if (replyTo) out.replyTo = replyTo;
  if (o.headers && typeof o.headers === 'object' && !Array.isArray(o.headers)) {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.headers as Record<string, unknown>)) {
      const name = cleanString(k);
      const value = cleanString(v);
      if (name && value && !name.includes(':')) headers[name] = value;
    }
    if (Object.keys(headers).length > 0) out.headers = headers;
  }
  return out;
}
