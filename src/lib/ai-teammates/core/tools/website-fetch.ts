import 'server-only';

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import type { ResearchProvider, ResearchSource, ResearchSubject } from './types';

const UA = 'SaleinxBot/1.0 (+research)';
const ROBOTS_AGENT = 'saleinxbot';
const MAX_TEXT = 8_000;
const MAX_HOPS = 3;
const PAGE_PATH = /about|company|products?|solutions|services|careers|jobs|news|press|media/i;

// ---------- IP classification ----------

function v4Parts(ip: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.every((n) => n <= 255) ? p : null;
}

function isPublicV4(p: number[]): boolean {
  const [a, b] = p;
  if (a === 0 || a === 127 || a === 10) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 169 && b === 254) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/** Expands an IPv6 literal to 8 16-bit groups, or null when malformed. */
function v6Groups(ip: string): number[] | null {
  let s = ip.split('%')[0].toLowerCase();
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (tail) {
    const q = v4Parts(tail[1]);
    if (!q) return null;
    s = s.slice(0, -tail[1].length) + ((q[0] << 8) | q[1]).toString(16) + ':' + ((q[2] << 8) | q[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  if (all.length !== 8 || !all.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return all.map((g) => parseInt(g, 16));
}

/** True only for a syntactically valid, globally routable address. Anything unparseable is non-public. */
export function isPublicIp(ip: string): boolean {
  const v4 = v4Parts(ip);
  if (v4) return isPublicV4(v4);
  if (isIP(ip) !== 6) return false;
  const g = v6Groups(ip);
  if (!g) return false;
  const embedded = (hi: number, lo: number) => isPublicV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
  if ((g[0] & 0xfe00) === 0xfc00) return false; // fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return false; // fe80::/10
  if ((g[0] & 0xff00) === 0xff00) return false; // ff00::/8
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return embedded(g[6], g[7]); // ::ffff:a.b.c.d
  if (g.slice(0, 6).every((x) => x === 0)) return embedded(g[6], g[7]); // deprecated IPv4-compatible
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return embedded(g[6], g[7]); // NAT64
  if (g[0] === 0x2002) return embedded(g[1], g[2]); // 6to4
  return true;
}

async function defaultResolve(host: string): Promise<string[]> {
  const r = await lookup(host, { all: true });
  return r.map((a) => a.address);
}

// ---------- robots.txt ----------

type Rule = { allow: boolean; pattern: string };

function parseRobots(txt: string): Rule[] {
  const groups: { agents: string[]; rules: Rule[] }[] = [];
  let cur: { agents: string[]; rules: Rule[] } | null = null;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    const val = line.slice(i + 1).trim();
    if (key === 'user-agent') {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], rules: [] };
        groups.push(cur);
      }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
    } else if ((key === 'disallow' || key === 'allow') && cur) {
      lastWasAgent = false;
      if (val) cur.rules.push({ allow: key === 'allow', pattern: val });
    } else {
      lastWasAgent = false;
    }
  }
  // A group naming our bot overrides the wildcard group.
  const ours = groups.filter((g) => g.agents.includes(ROBOTS_AGENT));
  const chosen = ours.length ? ours : groups.filter((g) => g.agents.includes('*'));
  return chosen.flatMap((g) => g.rules);
}

/** Linear robots pattern match (`*` wildcard, trailing `$` anchor). No regex, so hostile patterns cannot backtrack. */
export function pathMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  const first = parts[0];
  if (!path.startsWith(first)) return false;
  let pos = first.length;
  if (parts.length === 1) return anchored ? path.length === pos : true;
  for (let i = 1; i < parts.length - 1; i++) {
    const idx = path.indexOf(parts[i], pos);
    if (idx < 0) return false;
    pos = idx + parts[i].length;
  }
  const last = parts[parts.length - 1];
  if (anchored) return path.length - last.length >= pos && path.endsWith(last);
  return path.indexOf(last, pos) >= 0;
}

function robotsAllows(rules: Rule[], path: string): boolean {
  let best: Rule | null = null;
  for (const r of rules) {
    if (!pathMatches(r.pattern, path)) continue;
    if (!best || r.pattern.length > best.pattern.length || (r.pattern.length === best.pattern.length && r.allow)) best = r;
  }
  return best ? best.allow : true;
}

// ---------- HTML ----------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const BLOCK = /^<(head|script|style|nav|footer|noscript|svg)(?=[\s>/])/i;

/** Single linear pass: removes comments and whole head/script/style/nav/footer/noscript/svg blocks (unterminated ones drop the rest). */
function stripBlocks(html: string): string {
  const lower = html.toLowerCase();
  const idx = lower.length === html.length ? lower : html;
  let out = '';
  let i = 0;
  for (;;) {
    const j = html.indexOf('<', i);
    if (j < 0) return out + html.slice(i);
    out += html.slice(i, j);
    if (html.startsWith('<!--', j)) {
      const e = html.indexOf('-->', j + 4);
      if (e < 0) return out;
      out += ' ';
      i = e + 3;
      continue;
    }
    const m = BLOCK.exec(html.slice(j, j + 12));
    if (!m) {
      out += '<';
      i = j + 1;
      continue;
    }
    const e = idx.indexOf(`</${m[1].toLowerCase()}`, j + 2);
    if (e < 0) return out;
    const gt = html.indexOf('>', e);
    out += ' ';
    if (gt < 0) return out;
    i = gt + 1;
  }
}

/** Drops head, script, style, nav, footer and tags, decodes common entities, collapses whitespace. */
export function htmlToText(html: string): string {
  return stripBlocks(html)
    .replace(/<[^>]*>?/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') {
        const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ';
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function pageTitle(html: string): string | null {
  const m = /<title\b[^>]{0,200}>([\s\S]{0,2000}?)<\/title\s*>/i.exec(html.slice(0, 4096));
  const t = m ? htmlToText(m[1]) : '';
  return t ? t.slice(0, 300) : null;
}

// ---------- provider ----------

type Fetched = { url: string; status: number; contentType: string; body: string };

/**
 * Fetches public pages from the company's own website. Honours robots.txt, only talks to http(s) on 80/443,
 * and refuses any host that resolves to a non-public address, on every redirect hop.
 *
 * Known gap (DNS rebinding): we validate the addresses the resolver returns, but fetch() then resolves the
 * hostname again itself, so a hostile DNS server could answer differently the second time. Closing it needs a
 * custom connection dispatcher that pins the validated IP; deliberately not built here.
 */
export class WebsiteFetchProvider implements ResearchProvider {
  readonly id = 'website-fetch';
  private readonly fetchImpl: typeof fetch;
  private readonly resolveHost: (host: string) => Promise<string[]>;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxPages: number;
  private readonly totalTimeoutMs: number;

  constructor(opts: { fetchImpl?: typeof fetch; resolveHost?: (host: string) => Promise<string[]>; timeoutMs?: number; maxBytes?: number; maxPages?: number; totalTimeoutMs?: number } = {}) {
    this.fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
    this.resolveHost = opts.resolveHost ?? defaultResolve;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.maxBytes = opts.maxBytes ?? 200_000;
    this.maxPages = opts.maxPages ?? 5;
    this.totalTimeoutMs = opts.totalTimeoutMs ?? 30_000;
  }

  async gather(subject: ResearchSubject, opts: { signal?: AbortSignal }): Promise<{ sources: ResearchSource[]; note?: string }> {
    const sources: ResearchSource[] = [];
    const total = new AbortController();
    const timer = setTimeout(() => total.abort(), this.totalTimeoutMs);
    const onOuter = () => total.abort();
    if (opts.signal?.aborted) total.abort();
    else opts.signal?.addEventListener('abort', onOuter, { once: true });
    const signal = total.signal;
    try {
      const start = this.parseStart(subject.domain);
      if (!start || signal.aborted) return { sources };
      const robots = new Map<string, Promise<Rule[] | 'deny'>>();

      // maxPages caps fetch attempts (home counts as one), not just successes.
      const home = await this.fetchPage(start, robots, signal);
      if (!home) return { sources };
      const homeSrc = this.toSource(home);
      if (homeSrc) sources.push(homeSrc);

      const seen = new Set([pageKey(home.url)]);
      const homeHost = new URL(home.url).hostname;
      const candidates: string[] = [];
      for (const link of extractLinks(home.body, home.url)) {
        if (candidates.length >= this.maxPages - 1) break;
        const u = new URL(link);
        if (u.hostname !== homeHost || !PAGE_PATH.test(u.pathname) || seen.has(pageKey(link))) continue;
        seen.add(pageKey(link));
        candidates.push(link);
      }
      for (const link of candidates) {
        if (signal.aborted) break;
        const page = await this.fetchPage(link, robots, signal);
        const src = page ? this.toSource(page) : null;
        if (src) sources.push(src);
      }
    } catch {
      // best-effort provider: never throws
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onOuter);
    }
    return { sources };
  }

  private parseStart(domain: string | null): string | null {
    const d = domain?.trim();
    if (!d) return null;
    try {
      const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(d) ? d : `https://${d}`);
      u.hash = '';
      return u.toString(); // keeps userinfo, if any, so validate() can refuse it
    } catch {
      return null;
    }
  }

  private toSource(f: Fetched): ResearchSource | null {
    const isHtml = f.contentType.startsWith('text/html');
    const text = (isHtml ? htmlToText(f.body) : f.body.replace(/\s+/g, ' ').trim()).slice(0, MAX_TEXT);
    if (!text) return null;
    return { url: f.url, title: isHtml ? pageTitle(f.body) : null, text, fetchedAt: new Date().toISOString(), kind: 'website' };
  }

  /** Scheme, userinfo, port and host checks. Resolves DNS unless the host is an IP literal. */
  private async validate(url: URL): Promise<boolean> {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    if (url.port !== '' && url.port !== '80' && url.port !== '443') return false;
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
    if (!host) return false;
    if (isIP(host) !== 0) return isPublicIp(host);
    if (!host.includes('.') || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
    let addrs: string[];
    try {
      addrs = await this.resolveHost(host);
    } catch {
      return false;
    }
    return addrs.length > 0 && addrs.every(isPublicIp);
  }

  private robotsFor(url: URL, cache: Map<string, Promise<Rule[] | 'deny'>>, signal?: AbortSignal): Promise<Rule[] | 'deny'> {
    const key = url.host;
    let p = cache.get(key);
    if (!p) {
      p = (async (): Promise<Rule[] | 'deny'> => {
        const r = await this.fetchGuarded(`${url.protocol}//${url.host}/robots.txt`, null, signal, true);
        if (!r) return 'deny'; // unreachable robots.txt: stay out
        if (r.status >= 400 && r.status < 500) return [];
        if (r.status >= 300) return 'deny';
        return parseRobots(r.body);
      })();
      cache.set(key, p);
    }
    return p;
  }

  private async fetchPage(url: string, robots: Map<string, Promise<Rule[] | 'deny'>>, signal?: AbortSignal): Promise<Fetched | null> {
    const r = await this.fetchGuarded(url, robots, signal);
    if (!r || r.status < 200 || r.status >= 300) return null;
    if (!r.contentType.startsWith('text/html') && !r.contentType.startsWith('text/plain')) return null;
    return r;
  }

  /**
   * One request chain (initial URL plus up to 3 manual redirects) under a single timeout. With `robots` set,
   * every hop is checked against that host's robots.txt before it is fetched.
   */
  private async fetchGuarded(startUrl: string, robots: Map<string, Promise<Rule[] | 'deny'>> | null, outer?: AbortSignal, anyType = false): Promise<Fetched | null> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    const onOuter = () => ac.abort();
    if (outer?.aborted) ac.abort();
    else outer?.addEventListener('abort', onOuter, { once: true });
    // fetchImpl may ignore the signal, so every await is raced against the abort.
    const aborted = new Promise<never>((_, rej) => {
      if (ac.signal.aborted) rej(new Error('aborted'));
      ac.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
    });
    aborted.catch(() => undefined);
    const race = <T>(p: Promise<T>): Promise<T> => Promise.race([p, aborted]);

    try {
      let current = new URL(startUrl);
      for (let hop = 0; hop <= MAX_HOPS; hop++) {
        if (!(await race(this.validate(current)))) return null;
        if (robots) {
          const rules = await race(this.robotsFor(current, robots, outer));
          if (rules === 'deny' || !robotsAllows(rules, current.pathname + current.search)) return null;
        }
        const res = await race(
          this.fetchImpl(current.toString(), {
            method: 'GET',
            redirect: 'manual',
            cache: 'no-store',
            signal: ac.signal,
            headers: { 'user-agent': UA, accept: 'text/html,text/plain;q=0.9,*/*;q=0.1' },
          }),
        );
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get('location');
          void res.body?.cancel().catch(() => undefined);
          if (!loc) return null;
          current = new URL(loc, current); // relative Locations resolve against the current URL
          continue;
        }
        const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
        const ok = res.status >= 200 && res.status < 300;
        const okType = anyType || contentType.startsWith('text/html') || contentType.startsWith('text/plain');
        if (!ok || !okType) {
          void res.body?.cancel().catch(() => undefined);
          return { url: current.toString(), status: res.status, contentType, body: '' };
        }
        const body = await race(this.readCapped(res));
        return { url: current.toString(), status: res.status, contentType, body };
      }
      return null; // too many redirects
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuter);
      ac.abort(); // release any dangling stream
    }
  }

  private async readCapped(res: Response): Promise<string> {
    if (!res.body) return '';
    const reader = res.body.getReader();
    const dec = new TextDecoder('utf-8');
    let out = '';
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const room = this.maxBytes - bytes;
        const chunk = value.byteLength > room ? value.subarray(0, room) : value;
        bytes += chunk.byteLength;
        out += dec.decode(chunk, { stream: true });
        if (bytes >= this.maxBytes) break;
      }
      out += dec.decode();
    } finally {
      void reader.cancel().catch(() => undefined);
    }
    return out;
  }
}

function pageKey(url: string): string {
  const u = new URL(url);
  return `${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

const HREF = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const MAX_LINKS = 2_000;

function extractLinks(html: string, base: string): string[] {
  const out: string[] = [];
  let i = 0;
  for (;;) {
    const j = html.indexOf('<a', i);
    if (j < 0 || out.length >= MAX_LINKS) break;
    i = j + 2;
    if (!/[\s]/.test(html[j + 2] ?? '')) continue;
    const win = html.slice(j, j + 2000); // bounded attribute section
    const gt = win.indexOf('>');
    if (gt < 0) continue;
    const m = HREF.exec(win.slice(0, gt));
    const href = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
    if (!href || href.startsWith('#')) continue;
    try {
      const u = new URL(href, base);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      u.hash = '';
      out.push(u.toString());
    } catch {
      // ignore malformed href
    }
  }
  return out;
}
