import { formatCurrency } from '@/lib/deals/currency';

import type { DealRow } from './rows';

/**
 * Pure rendering for the Today's Focus rep email and the manager rollup.
 * Every piece of user data is HTML-escaped.
 */

export type EmailCtx = { appUrl: string; tenantCurrency: string };
export type Rendered = { subject: string; html: string; text: string };

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const base = (ctx: EmailCtx) => ctx.appUrl.replace(/\/$/, '');
const dealUrl = (ctx: EmailCtx, id: string) => `${base(ctx)}/dashboard/deals/${encodeURIComponent(id)}`;

function amountOf(r: DealRow, ctx: EmailCtx): string | null {
  if (r.amountMinor === null) return null;
  try {
    return formatCurrency(r.amountMinor, r.currency ?? ctx.tenantCurrency);
  } catch {
    return String(r.amountMinor);
  }
}

export function focusSubject(n: number): string {
  return `Today's Focus: ${n} ${n === 1 ? 'deal needs' : 'deals need'} you`;
}

export function rollupSubject(n: number): string {
  return `Team focus: ${n} ${n === 1 ? 'rep' : 'reps'} with deals needing attention`;
}

const FOOTER_TEXT = (ctx: EmailCtx) => `Open Today's Focus: ${base(ctx)}/dashboard?focus=1\nManage emails: Settings → Digests`;
const footerHtml = (ctx: EmailCtx) =>
  `<p style="margin:24px 0 0;font-size:12px;color:#64748b"><a href="${esc(base(ctx))}/dashboard?focus=1">Open Today's Focus</a> · <a href="${esc(base(ctx))}/dashboard/settings/digests">Manage emails: Settings → Digests</a></p>`;
const wrap = (inner: string) =>
  `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:640px;margin:0 auto;color:#0f172a">${inner}</div>`;

export function renderFocusEmail(rows: DealRow[], ctx: EmailCtx): Rendered {
  const subject = focusSubject(rows.length);
  const items = rows
    .map((r) => {
      const amt = amountOf(r, ctx);
      const meta = [r.companyName, amt].filter((x): x is string => !!x);
      return (
        `<li style="margin:0 0 14px"><a href="${esc(dealUrl(ctx, r.dealId))}" style="font-weight:600">${esc(r.name)}</a>` +
        (meta.length ? `<div style="font-size:12px;color:#64748b">${meta.map(esc).join(' · ')}</div>` : '') +
        `<ul style="margin:4px 0 0;padding-left:18px;font-size:13px">${r.reasons.map((x) => `<li>${esc(x.text)}</li>`).join('')}</ul></li>`
      );
    })
    .join('');
  const html = wrap(`<h2 style="font-size:18px">${esc(subject)}</h2><ul style="list-style:none;padding:0">${items}</ul>${footerHtml(ctx)}`);
  const text =
    `${subject}\n\n` +
    rows
      .map((r) => {
        const meta = [r.companyName, amountOf(r, ctx)].filter(Boolean).join(' · ');
        return `${r.name}${meta ? ` (${meta})` : ''}\n${dealUrl(ctx, r.dealId)}\n${r.reasons.map((x) => `  - ${x.text}`).join('\n')}`;
      })
      .join('\n\n') +
    `\n\n${FOOTER_TEXT(ctx)}`;
  return { subject, html, text };
}

export type RollupRep = { userId: string; name: string; staleWarm: number; openDeals: number };
export type RollupData = {
  reps: RollupRep[];
  /** Sum (minor units) of the team's deals with an open reminder, tenant currency only. */
  valueAtRiskMinor: number;
  otherCurrencyDeals: number;
};

/** Build rollup data from the team's open-reminder rows (managers' own deals excluded by the caller). */
export function buildRollup(rows: DealRow[], tenantCurrency: string): RollupData {
  const byRep = new Map<string, RollupRep>();
  let valueAtRiskMinor = 0;
  let otherCurrencyDeals = 0;
  for (const r of rows) {
    const rep = byRep.get(r.ownerId) ?? { userId: r.ownerId, name: r.ownerName ?? r.ownerId, staleWarm: 0, openDeals: 0 };
    rep.openDeals++;
    if (r.reasons.some((x) => x.type === 'warm_stale')) rep.staleWarm++;
    byRep.set(r.ownerId, rep);
    if (r.amountMinor !== null) {
      if ((r.currency ?? tenantCurrency) === tenantCurrency) valueAtRiskMinor += r.amountMinor;
      else otherCurrencyDeals++;
    }
  }
  const reps = [...byRep.values()].sort(
    (a, b) => b.staleWarm - a.staleWarm || b.openDeals - a.openDeals || a.name.localeCompare(b.name),
  );
  return { reps, valueAtRiskMinor, otherCurrencyDeals };
}

export function renderFocusRollup(data: RollupData, ctx: EmailCtx): Rendered {
  const subject = rollupSubject(data.reps.length);
  const risk = formatCurrency(data.valueAtRiskMinor, ctx.tenantCurrency);
  const other = data.otherCurrencyDeals > 0 ? ` +${data.otherCurrencyDeals} ${data.otherCurrencyDeals === 1 ? 'deal' : 'deals'} in other currencies` : '';
  const th = 'text-align:left;padding:6px 8px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#64748b';
  const td = 'padding:6px 8px;border-bottom:1px solid #f1f5f9;font-size:13px';
  const html = wrap(
    `<h2 style="font-size:18px">${esc(subject)}</h2>` +
      `<p style="font-size:13px">Value at risk: <strong>${esc(risk)}</strong>${esc(other)}</p>` +
      `<table style="border-collapse:collapse;width:100%"><thead><tr><th style="${th}">Rep</th><th style="${th}">Stale warm deals</th><th style="${th}">Open deals</th></tr></thead><tbody>` +
      data.reps.map((r) => `<tr><td style="${td}">${esc(r.name)}</td><td style="${td}">${r.staleWarm}</td><td style="${td}">${r.openDeals}</td></tr>`).join('') +
      `</tbody></table>${footerHtml(ctx)}`,
  );
  const text =
    `${subject}\n\nValue at risk: ${risk}${other}\n\n` +
    data.reps.map((r) => `${r.name}: ${r.staleWarm} stale warm, ${r.openDeals} open`).join('\n') +
    `\n\n${FOOTER_TEXT(ctx)}`;
  return { subject, html, text };
}
