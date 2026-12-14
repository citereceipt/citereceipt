/// <reference types="node" />
// Honest fetching: identify ourselves, obey robots.txt and Content-Signal, never work around a block.
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import robotsParser from "robots-parser";
import { parse as parseHtml, NodeType } from "node-html-parser";
import type { HTMLElement, Node as HtmlNode, TextNode } from "node-html-parser";
import type { AccessStatus, SourceCheck } from "./types.js";

export const USER_AGENT = "CiteReceipt/0.1 (+https://github.com/citereceipt/citereceipt; verification bot)";
/** The product token sites can name in robots.txt. */
export const ROBOTS_TOKEN = "CiteReceipt";

export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_REDIRECTS = 5;
const ROBOTS_MAX_BYTES = 512 * 1024;
const ROBOTS_TTL_MS = 60 * 60 * 1000;
const ROBOTS_FAILURE_TTL_MS = 60 * 1000;
const MIN_HTML_TEXT = 200;
const SMALL_PAGE_TEXT = 1500;
const LOGIN_WALL_TEXT = 600;

export interface CheckSourceOptions {
  /** Per-request timeout. Default 15 s. */
  timeoutMs?: number;
  /** Maximum response body size. Default 10 MB. */
  maxBytes?: number;
  /** Maximum redirects to follow. Default 5. */
  maxRedirects?: number;
  /** robots.txt cache, keyed by origin. Defaults to a process-wide cache. */
  robotsCache?: RobotsCache;
  /** Refuse loopback, private and link-local addresses (use when hosted). Default false. */
  blockPrivateNetwork?: boolean;
  /** Also return the decoded body of HTML/text responses (used to audit a report given by URL). */
  keepRaw?: boolean;
  /** HTML with less visible text than this is reported as "empty". Default 200. */
  minHtmlText?: number;
}

export interface CheckSourceResult {
  check: SourceCheck;
  /** Extracted text, present only when check.status is "ok". */
  text?: string;
  /** Decoded response body, only with opts.keepRaw and status "ok" (HTML and text only). */
  raw?: string;
  /** For PDFs: character offset in `text` at which each page starts. */
  pageOffsets?: number[];
}

// ---------------------------------------------------------------------------
// Official alternatives: a short, honest list of documented data access routes.

const OFFICIAL_ALTERNATIVES: Array<[string[], string]> = [
  [["x.com", "twitter.com"], "the X API (paid)"],
  [["reddit.com"], "the Reddit Data API"],
  [["sec.gov"], "SEC EDGAR APIs (data.sec.gov)"],
  [["census.gov"], "the Census Bureau Data API (api.census.gov)"],
  [["bls.gov"], "the BLS Public Data API (api.bls.gov)"],
  [["fred.stlouisfed.org"], "the FRED API (api.stlouisfed.org)"],
  [["worldbank.org"], "the World Bank Indicators API (api.worldbank.org)"],
  [["eia.gov"], "the EIA Open Data API (api.eia.gov)"],
];

export function officialAlternativeFor(hostname: string): string | undefined {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  for (const [domains, alt] of OFFICIAL_ALTERNATIVES) {
    if (domains.some((d) => host === d || host.endsWith("." + d))) return alt;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// robots.txt: fetch once per origin, parse rules, Content-Signal and License lines.

type Robot = ReturnType<typeof robotsParser>;

interface SignalEntry { path?: string; directives: Record<string, string>; line: string }
interface RobotsGroup { agents: string[]; signals: SignalEntry[] }

export interface RobotsInfo {
  origin: string;
  fetchedAt: number;
  /** When set, robots.txt could not be read and we must not fetch. */
  failure?: { status: AccessStatus; reason: string; httpStatus?: number };
  robots?: Robot;
  lines: string[];
  /** Note on how robots.txt was obtained, e.g. "HTTP 404 (no restrictions)". */
  note: string;
  hasOwnGroup: boolean;
  globalSignals: SignalEntry[];
  groups: RobotsGroup[];
  licenseUrl?: string;
  crawlDelaySec?: number;
}

export class RobotsCache {
  private entries = new Map<string, { promise: Promise<RobotsInfo>; value?: RobotsInfo }>();
  get(origin: string, load: () => Promise<RobotsInfo>): Promise<RobotsInfo> {
    const hit = this.entries.get(origin);
    if (hit) {
      const v = hit.value;
      const ttl = v?.failure ? ROBOTS_FAILURE_TTL_MS : ROBOTS_TTL_MS;
      if (!v || Date.now() - v.fetchedAt < ttl) return hit.promise;
    }
    const entry: { promise: Promise<RobotsInfo>; value?: RobotsInfo } = { promise: load() };
    entry.promise.then((v) => { entry.value = v; }, () => { this.entries.delete(origin); });
    this.entries.set(origin, entry);
    return entry.promise;
  }
  /** Crawl-delay (ms) for an origin if its robots.txt is already cached. */
  crawlDelayMs(origin: string): number | undefined {
    const s = this.entries.get(origin)?.value?.crawlDelaySec;
    return s && s > 0 ? s * 1000 : undefined;
  }
  clear(): void { this.entries.clear(); }
}

export const defaultRobotsCache = new RobotsCache();

/** Normalise a robots.txt user-agent value the way robots-parser does. */
function agentToken(ua: string): string {
  const v = ua.trim().toLowerCase();
  if (v.startsWith("*")) return "*";
  return v.match(/^[a-z_-]+/)?.[0] ?? "";
}

export function parseContentSignal(value: string): { path?: string; directives: Record<string, string> } {
  let rest = value.trim();
  let path: string | undefined;
  const m = rest.match(/^(\/\S*)\s+(.*)$/);
  if (m) { path = m[1]; rest = m[2]; }
  const directives: Record<string, string> = {};
  for (const part of rest.split(/[,;]/)) {
    const kv = part.trim().match(/^([A-Za-z0-9_-]+)\s*=\s*([A-Za-z0-9_-]+)$/);
    if (kv) directives[kv[1].toLowerCase()] = kv[2].toLowerCase();
  }
  return { path, directives };
}

function parseRobotsExtras(text: string): Pick<RobotsInfo, "lines" | "hasOwnGroup" | "globalSignals" | "groups" | "licenseUrl"> {
  const lines = text.split(/\r\n|\r|\n/);
  const groups: RobotsGroup[] = [];
  const globalSignals: SignalEntry[] = [];
  let current: RobotsGroup | undefined;
  let lastWasAgent = false;
  let licenseUrl: string | undefined;
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === "user-agent") {
      if (!lastWasAgent || !current) { current = { agents: [], signals: [] }; groups.push(current); }
      current.agents.push(agentToken(value));
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (key === "content-signal") {
      const parsed = parseContentSignal(value);
      const entry: SignalEntry = { ...parsed, line };
      (current ? current.signals : globalSignals).push(entry);
    } else if (key === "license" && !licenseUrl && value) {
      licenseUrl = value;
    }
  }
  const own = agentToken(ROBOTS_TOKEN);
  const hasOwnGroup = groups.some((g) => g.agents.includes(own));
  return { lines, hasOwnGroup, globalSignals, groups, licenseUrl };
}

async function loadRobots(origin: string, opts: Required<Pick<CheckSourceOptions, "timeoutMs">> & CheckSourceOptions): Promise<RobotsInfo> {
  const base: RobotsInfo = {
    origin, fetchedAt: Date.now(), lines: [], note: "", hasOwnGroup: false, globalSignals: [], groups: [],
  };
  const robotsUrl = origin + "/robots.txt";
  const host = new URL(origin).host;
  let url = robotsUrl;
  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      if (opts.blockPrivateNetwork) await assertPublicHost(new URL(url).hostname);
      res = await politeFetch(url, opts.timeoutMs);
    } catch (err) {
      const c = classifyNetworkError(err, new URL(url).host, opts.timeoutMs);
      const reason = c.status === "not_found" || err instanceof PrivateAddressError ? c.reason : `Could not read robots.txt: ${c.reason}; not fetching the page`;
      return { ...base, failure: { status: c.status, reason } };
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel().catch(() => {});
      if (hop >= DEFAULT_MAX_REDIRECTS) {
        return { ...base, failure: { status: "error", reason: `robots.txt for ${host} redirected more than ${DEFAULT_MAX_REDIRECTS} times; not fetching the page` } };
      }
      url = new URL(res.headers.get("location")!, url).href;
      continue;
    }
    if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      return { ...base, failure: { status: "blocked", httpStatus: 429, reason: `HTTP 429 (rate limited) for robots.txt from ${host}; not fetching the page` } };
    }
    if (res.status >= 500) {
      await res.body?.cancel().catch(() => {});
      return { ...base, failure: { status: "error", httpStatus: res.status, reason: `robots.txt at ${host} returned HTTP ${res.status}; RFC 9309 says to assume full disallow when robots.txt is unreachable, so the page was not fetched` } };
    }
    if (res.status >= 400) {
      await res.body?.cancel().catch(() => {});
      return { ...base, note: `robots.txt returned HTTP ${res.status} (no restrictions)` };
    }
    let body: Buffer;
    try {
      body = await readBody(res, ROBOTS_MAX_BYTES, true);
    } catch (err) {
      const c = classifyNetworkError(err, host, opts.timeoutMs);
      return { ...base, failure: { status: c.status, reason: `Could not read robots.txt: ${c.reason}; not fetching the page` } };
    }
    const text = body.toString("utf8");
    const robots = robotsParser(robotsUrl, text);
    const delay = robots.getCrawlDelay(ROBOTS_TOKEN);
    return {
      ...base,
      ...parseRobotsExtras(text),
      robots,
      note: "robots.txt read",
      crawlDelaySec: typeof delay === "number" && Number.isFinite(delay) ? delay : undefined,
    };
  }
}

interface RobotsDecision {
  allowed: boolean;
  failure?: RobotsInfo["failure"];
  matchedRule?: string;
  group: string;
  signal?: { directives: Record<string, string>; blocking?: SignalEntry };
  licenseUrl?: string;
}

function decideRobots(info: RobotsInfo, url: URL): RobotsDecision {
  const group = info.hasOwnGroup ? ROBOTS_TOKEN : "*";
  if (info.failure) return { allowed: false, failure: info.failure, group };
  const decision: RobotsDecision = { allowed: true, group, licenseUrl: info.licenseUrl };
  if (info.robots) {
    const href = url.href;
    const disallowed = info.robots.isDisallowed(href, ROBOTS_TOKEN) === true;
    const lineNo = info.robots.getMatchingLineNumber(href, ROBOTS_TOKEN);
    if (lineNo > 0) decision.matchedRule = info.lines[lineNo - 1]?.replace(/#.*$/, "").trim();
    decision.allowed = !disallowed;
  }
  // Content-Signal: our own group's signals win; otherwise those of "*". Global lines always apply.
  const own = agentToken(ROBOTS_TOKEN);
  const ownSignals = info.groups.filter((g) => g.agents.includes(own)).flatMap((g) => g.signals);
  const starSignals = info.groups.filter((g) => g.agents.includes("*")).flatMap((g) => g.signals);
  const applicable = [...info.globalSignals, ...(ownSignals.length ? ownSignals : starSignals)]
    .filter((s) => !s.path || (url.pathname + url.search).startsWith(s.path));
  if (applicable.length) {
    const merged: Record<string, string> = {};
    let blocking: SignalEntry | undefined;
    for (const s of applicable) {
      for (const [k, v] of Object.entries(s.directives)) {
        if (merged[k] !== "no") merged[k] = v; // "no" wins over "yes"
      }
      if (!blocking && s.directives["ai-input"] === "no") blocking = s;
    }
    decision.signal = { directives: merged, blocking };
  }
  return decision;
}

// ---------------------------------------------------------------------------
// Network helpers

class BodyTooLargeError extends Error {
  constructor(public limit: number, public declared?: number) {
    super(`response body exceeds the ${formatBytes(limit)} limit`);
  }
}

class PrivateAddressError extends Error {}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${Math.round(n / (1024 * 1024))} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} bytes`;
}

function politeFetch(url: string, timeoutMs: number): Promise<Response> {
  return fetch(url, {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml,application/pdf;q=0.9,text/plain;q=0.8,application/json;q=0.8,text/csv;q=0.8,*/*;q=0.5",
    },
  });
}

/** Read a body up to `maxBytes`; with `truncate`, stop quietly at the cap instead of failing. */
async function readBody(res: Response, maxBytes: number, truncate = false): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length"));
  if (!truncate && Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new BodyTooLargeError(maxBytes, declared);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      if (truncate) {
        chunks.push(Buffer.from(value.subarray(0, value.byteLength - (total - maxBytes))));
        break;
      }
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function isPrivateAddress(ip: string): boolean {
  const v = ip.toLowerCase();
  if (isIP(v) === 4) {
    const [a, b] = v.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (v.startsWith("::ffff:")) return isPrivateAddress(v.slice(7));
  return v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
}

async function assertPublicHost(hostname: string): Promise<void> {
  const h = hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(h) ? [h] : (await lookup(h, { all: true })).map((a) => a.address);
  const bad = addrs.find(isPrivateAddress);
  if (bad) throw new PrivateAddressError(`${hostname} resolves to a private or loopback address (${bad})`);
}

function classifyNetworkError(err: unknown, host: string, timeoutMs: number): { status: AccessStatus; reason: string } {
  const e = err as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string; name?: string } };
  if (err instanceof BodyTooLargeError) {
    return { status: "error", reason: `Response from ${host} is larger than the ${formatBytes(err.limit)} limit${err.declared ? ` (Content-Length ${formatBytes(err.declared)})` : ""}` };
  }
  if (err instanceof PrivateAddressError) {
    return { status: "error", reason: `Refused: ${err.message}; private-network fetches are disabled on this server` };
  }
  if (e?.name === "TimeoutError" || e?.cause?.name === "TimeoutError" || e?.name === "AbortError") {
    return { status: "error", reason: `Timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${host}` };
  }
  const code = e?.cause?.code ?? e?.code ?? "";
  if (code === "ENOTFOUND") return { status: "not_found", reason: `DNS lookup failed for ${host} (ENOTFOUND)` };
  if (code === "EAI_AGAIN") return { status: "error", reason: `DNS lookup for ${host} failed temporarily (EAI_AGAIN)` };
  if (code === "ECONNREFUSED") return { status: "error", reason: `Connection refused by ${host}` };
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") return { status: "error", reason: `Connection to ${host} was reset` };
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_SSL/i.test(code)) return { status: "error", reason: `TLS error from ${host} (${code})` };
  const msg = e?.cause?.message ?? e?.message ?? String(err);
  return { status: "error", reason: `Network error fetching ${host}: ${code ? code + " " : ""}${msg}`.trim() };
}

// ---------------------------------------------------------------------------
// HTML handling

const SKIP_TAGS = new Set([
  "script", "style", "noscript", "template", "svg", "nav", "footer", "iframe", "object", "canvas", "head", "math",
]);
const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "body", "caption", "dd", "details", "div", "dl", "dt", "fieldset",
  "figcaption", "figure", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "html", "li", "main", "ol",
  "p", "pre", "section", "summary", "table", "tbody", "tfoot", "thead", "tr", "ul",
]);

function parseDom(html: string): HTMLElement {
  // node-html-parser keeps a leading <!doctype ...> as a text node; drop it so it never reaches page text.
  return parseHtml(html.replace(/^\uFEFF?\s*<!doctype[^>]*>/i, ""), {
    comment: false,
    lowerCaseTagName: true,
    blockTextElements: { script: true, style: true, noscript: true },
  });
}

function isHiddenElement(el: HTMLElement): boolean {
  return el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true" ||
    (el.getAttribute("role") ?? "") === "navigation";
}

function tagOf(el: HTMLElement): string {
  return (el.rawTagName ?? "").toLowerCase();
}

function collapseText(parts: string[]): string {
  return parts.join("")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/(?:\s*\|\s*)+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function walkText(node: HtmlNode, out: string[]): void {
  for (const child of node.childNodes) {
    if (child.nodeType === NodeType.TEXT_NODE) {
      out.push((child as TextNode).text.replace(/\s+/g, " "));
      continue;
    }
    if (child.nodeType !== NodeType.ELEMENT_NODE) continue;
    const el = child as HTMLElement;
    const tag = tagOf(el);
    if (SKIP_TAGS.has(tag) || isHiddenElement(el)) continue;
    if (tag === "br") { out.push("\n"); continue; }
    if (tag === "td" || tag === "th") { walkText(el, out); out.push(" | "); continue; }
    const block = BLOCK_TAGS.has(tag);
    if (block) out.push("\n");
    walkText(el, out);
    if (block) out.push("\n");
  }
}

export function htmlToText(html: string): { title: string; body: string; scriptCount: number } {
  const root = parseDom(html);
  const title = (root.querySelector("title")?.text ?? "").replace(/\s+/g, " ").trim();
  const out: string[] = [];
  walkText(root, out);
  return { title, body: collapseText(out), scriptCount: root.querySelectorAll("script").length };
}

function walkMarkdown(node: HtmlNode, out: string[], base: string | undefined): void {
  for (const child of node.childNodes) {
    if (child.nodeType === NodeType.TEXT_NODE) {
      out.push((child as TextNode).text.replace(/\s+/g, " "));
      continue;
    }
    if (child.nodeType !== NodeType.ELEMENT_NODE) continue;
    const el = child as HTMLElement;
    const tag = tagOf(el);
    if (SKIP_TAGS.has(tag) || isHiddenElement(el)) continue;
    if (tag === "br") { out.push("\n"); continue; }
    if (tag === "a") {
      const href = el.getAttribute("href") ?? "";
      const inner: string[] = [];
      walkMarkdown(el, inner, base);
      const text = inner.join("").replace(/\s+/g, " ").trim();
      let abs: string | undefined;
      if (href && !/^(#|javascript:|mailto:)/i.test(href)) {
        try { abs = new URL(href, base).href; } catch { abs = undefined; }
      }
      out.push(abs && text ? `[${text.replace(/[[\]]/g, "")}](${abs.replace(/\)/g, "%29")})` : text);
      continue;
    }
    const h = tag.match(/^h([1-6])$/);
    if (h) {
      const inner: string[] = [];
      walkMarkdown(el, inner, base);
      out.push(`\n\n${"#".repeat(Number(h[1]))} ${inner.join("").replace(/\s+/g, " ").trim()}\n\n`);
      continue;
    }
    if (tag === "li") { out.push("\n- "); walkMarkdown(el, out, base); out.push("\n"); continue; }
    if (tag === "tr") {
      const cells = el.childNodes.filter((c) => c.nodeType === NodeType.ELEMENT_NODE && /^t[dh]$/.test(tagOf(c as HTMLElement))) as HTMLElement[];
      const rendered = cells.map((c) => { const o: string[] = []; walkMarkdown(c, o, base); return o.join("").replace(/\s+/g, " ").replace(/\|/g, "\\|").trim(); });
      out.push(`\n| ${rendered.join(" | ")} |`);
      if (cells.length && cells.every((c) => tagOf(c) === "th")) out.push(`\n|${" --- |".repeat(cells.length)}`);
      continue;
    }
    if (tag === "table") { out.push("\n\n"); walkMarkdown(el, out, base); out.push("\n\n"); continue; }
    const block = BLOCK_TAGS.has(tag);
    if (block) out.push(tag === "p" || tag === "div" ? "\n\n" : "\n");
    walkMarkdown(el, out, base);
    if (block) out.push(tag === "p" || tag === "div" ? "\n\n" : "\n");
  }
}

/** Convert an HTML page to rough Markdown, keeping links (absolute) so claims can be tied to citations. */
export function htmlToMarkdown(html: string, baseUrl?: string): string {
  const root = parseDom(html);
  const out: string[] = [];
  walkMarkdown(root, out, baseUrl);
  return out.join("")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

const CHALLENGE_STRONG: Array<[RegExp, string]> = [
  [/<title>\s*just a moment\.\.\.\s*<\/title>/i, "Just a moment..."],
  [/attention required! \| cloudflare/i, "Attention Required! | Cloudflare"],
  [/cf[-_]chl/i, "cf-chl"],
  [/id=["']challenge-form["']/i, "challenge-form"],
  [/px-captcha/i, "px-captcha"],
  [/captcha-delivery\.com/i, "captcha-delivery.com"],
  [/incapsula incident id/i, "Incapsula incident ID"],
];
const CHALLENGE_WEAK: Array<[RegExp, string]> = [
  [/captcha/i, "captcha"],
  [/verify(?:ing)? (?:that )?you are (?:a )?human/i, "verify you are human"],
  [/are you a robot/i, "are you a robot"],
  [/unusual traffic/i, "unusual traffic"],
  [/checking your browser/i, "checking your browser"],
  [/enable javascript and cookies to continue/i, "enable JavaScript and cookies to continue"],
];
const PAYWALL_TEXT: RegExp[] = [
  /subscribe (?:now )?to (?:continue|keep) reading/i,
  /subscribe to read/i,
  /(?:sign|log) ?in to (?:continue|keep) reading/i,
  /(?:sign|log) ?in to read/i,
  /(?:create|register for) a free account to (?:continue|read)/i,
  /register to continue reading/i,
  /(?:available|exclusive)(?: only)? (?:for|to) (?:paid )?subscribers|(?:for|to) (?:paid )?subscribers only|subscribers[- ]only (?:content|article|story)/i,
  /you(?:'ve| have) reached your (?:limit|maximum) of free articles/i,
  /already a subscriber\?/i,
  /become a (?:member|subscriber) to (?:read|continue)/i,
];

function findChallenge(raw: string, visible: string, httpStatus: number): string | undefined {
  for (const [re, label] of CHALLENGE_STRONG) {
    if (re.test(raw) && (httpStatus >= 400 || visible.length < 3000)) return label;
  }
  if (visible.length < SMALL_PAGE_TEXT) {
    for (const [re, label] of CHALLENGE_WEAK) if (re.test(visible)) return label;
  }
  return undefined;
}

function findPaywall(raw: string, visible: string, finalUrl: URL): string | undefined {
  if (visible.length >= SMALL_PAGE_TEXT) return undefined;
  if (/"isAccessibleForFree"\s*:\s*"?false"?/i.test(raw)) return `"isAccessibleForFree": false`;
  for (const re of PAYWALL_TEXT) {
    const m = visible.match(re);
    if (m) return `"${m[0]}"`;
  }
  // Login walls: only on near-empty pages, so a normal page with a sign-in box is not affected.
  if (visible.length >= LOGIN_WALL_TEXT) return undefined;
  if (/<input[^>]+type=["']?password/i.test(raw)) return "a password field";
  const p = finalUrl.pathname.toLowerCase();
  if (/\/(?:login|log-in|signin|sign-in|subscribe|account\/login)(?:\/|$|\.)/.test(p)) return `redirect to ${finalUrl.pathname}`;
  return undefined;
}

function findLicenseLink(raw: string, base: string): string | undefined {
  const m = raw.match(/<link\b[^>]*\brel=["']?license["']?[^>]*>/i);
  const href = m?.[0].match(/\bhref=["']?([^"'\s>]+)/i)?.[1];
  if (!href) return undefined;
  try { return new URL(href, base).href; } catch { return undefined; }
}

// ---------------------------------------------------------------------------
// Body decoding and type detection

function decodeBody(buf: Buffer, charset: string | undefined, sniffMeta: boolean): string {
  let cs = charset;
  if (!cs && sniffMeta) {
    cs = buf.subarray(0, 4096).toString("latin1").match(/<meta[^>]+charset=["']?\s*([A-Za-z0-9_.:-]+)/i)?.[1];
  }
  try {
    return new TextDecoder(cs || "utf-8").decode(buf);
  } catch {
    return new TextDecoder("utf-8").decode(buf);
  }
}

type Kind = "html" | "pdf" | "text" | "other";

function detectKind(mime: string, buf: Buffer): Kind {
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-" || mime === "application/pdf") return "pdf";
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (mime.startsWith("text/") || mime === "application/json" || mime.endsWith("+json") ||
      mime === "application/csv" || mime === "application/x-ndjson") return "text";
  if (!mime || mime === "application/octet-stream") {
    const head = buf.subarray(0, 1024).toString("latin1").trimStart().toLowerCase();
    if (/^(?:<!doctype html|<html|<head|<body)/.test(head)) return "html";
  }
  return "other";
}

async function pdfToText(buf: Buffer): Promise<{ text: string; pageOffsets: number[] }> {
  const { getDocumentProxy, extractText } = await import("unpdf");
  const doc = await getDocumentProxy(new Uint8Array(buf));
  try {
    const { text } = await extractText(doc, { mergePages: false });
    const pageOffsets: number[] = [];
    let joined = "";
    for (const page of text) {
      if (joined) joined += "\n\n";
      pageOffsets.push(joined.length);
      joined += page.replace(/[ \t]+/g, " ").trim();
    }
    return { text: joined, pageOffsets };
  } finally {
    await doc.loadingTask.destroy().catch(() => {});
  }
}

export function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

// ---------------------------------------------------------------------------
// checkSource

/**
 * Check whether a source can be read honestly and, if so, extract its text.
 * Fetches robots.txt first (cached per origin) and never fetches a page it disallows.
 */
export async function checkSource(url: string, opts: CheckSourceOptions = {}): Promise<CheckSourceResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const cache = opts.robotsCache ?? defaultRobotsCache;
  const fetchedAt = new Date().toISOString();

  let current: URL;
  try {
    current = new URL(url.trim());
  } catch {
    return { check: { url, status: "error", fetchedAt, reason: `Not a valid URL: "${url.slice(0, 200)}"` } };
  }
  if (current.protocol !== "http:" && current.protocol !== "https:") {
    return { check: { url, status: "unsupported_type", fetchedAt, reason: `Only http and https URLs can be checked (got ${current.protocol})` } };
  }
  current.hash = "";

  const check: SourceCheck = { url, status: "error", fetchedAt, reason: "" };
  const alt = officialAlternativeFor(current.hostname);
  if (alt) check.officialAlternative = alt;
  const done = (status: AccessStatus, reason: string, extra: Partial<SourceCheck> = {}): CheckSourceResult => {
    Object.assign(check, extra, { status, reason });
    return { check };
  };

  let res: Response | undefined;
  for (let hop = 0; ; hop++) {
    const host = current.host;
    // 1. robots.txt for this origin (also for every redirect target).
    const info = await cache.get(current.origin, () => loadRobots(current.origin, { ...opts, timeoutMs }));
    const decision = decideRobots(info, current);
    if (decision.licenseUrl) check.licenseUrl = decision.licenseUrl;
    if (decision.signal) check.contentSignal = decision.signal.directives;
    if (hop > 0) check.finalUrl = current.href;
    if (decision.failure) {
      // robots.txt answered with an error status: per RFC 9309 we treat the site as disallowed.
      if (decision.failure.httpStatus) check.robots = { allowed: false };
      return done(decision.failure.status, decision.failure.reason);
    }
    check.robots = { allowed: decision.allowed, ...(decision.matchedRule ? { matchedRule: decision.matchedRule } : {}) };
    if (!decision.allowed) {
      const rule = decision.matchedRule ? `rule "${decision.matchedRule}"` : "rules";
      return done("robots_disallowed", `robots.txt ${rule} for ${decision.group} on ${host} disallows this path; not fetched`);
    }
    if (decision.signal?.blocking) {
      return done("signal_disallowed", `robots.txt Content-Signal "ai-input=no" for ${decision.group} on ${host} applies to this path; not fetched`);
    }

    // 2. Fetch the page itself, following redirects by hand so each hop is checked.
    try {
      if (opts.blockPrivateNetwork) await assertPublicHost(current.hostname);
      res = await politeFetch(current.href, timeoutMs);
    } catch (err) {
      const c = classifyNetworkError(err, host, timeoutMs);
      return done(c.status, c.reason, { finalUrl: current.href });
    }
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => {});
      if (hop >= maxRedirects) {
        return done("error", `More than ${maxRedirects} redirects (last: HTTP ${res.status} from ${host} to ${location.slice(0, 200)})`, { httpStatus: res.status, finalUrl: current.href });
      }
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return done("error", `HTTP ${res.status} from ${host} redirected to an invalid URL "${location.slice(0, 200)}"`, { httpStatus: res.status });
      }
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        return done("unsupported_type", `HTTP ${res.status} from ${host} redirected to a non-http URL (${next.protocol})`, { httpStatus: res.status });
      }
      next.hash = "";
      current = next;
      continue;
    }
    break;
  }

  const host = current.host;
  check.finalUrl = current.href;
  check.httpStatus = res.status;
  const contentTypeHeader = res.headers.get("content-type") ?? "";
  const mime = contentTypeHeader.split(";")[0].trim().toLowerCase();
  const charset = contentTypeHeader.match(/charset=["']?([^;"'\s]+)/i)?.[1];
  if (mime) check.contentType = mime;

  // A Content-Signal response header is honoured too: discard the body without reading it.
  const headerSignal = res.headers.get("content-signal");
  if (headerSignal) {
    const parsed = parseContentSignal(headerSignal);
    check.contentSignal = { ...(check.contentSignal ?? {}), ...parsed.directives };
    if (parsed.directives["ai-input"] === "no" && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      return done("signal_disallowed", `Response header Content-Signal "${headerSignal.trim()}" from ${host}; content discarded unread`);
    }
  }

  // Non-2xx: classify, peeking at HTML bodies for bot challenges.
  if (res.status < 200 || res.status >= 300) {
    let challenge: string | undefined;
    if (/html/.test(mime) || !mime) {
      try {
        const raw = decodeBody(await readBody(res, 256 * 1024, true), charset, true);
        challenge = findChallenge(raw, htmlToText(raw).body, res.status);
      } catch { /* ignore body errors on error responses */ }
    } else {
      await res.body?.cancel().catch(() => {});
    }
    const evidence = challenge ? `; bot challenge page ("${challenge}")` : "";
    if ([401, 403, 429, 451].includes(res.status)) return done("blocked", `HTTP ${res.status} from ${host}${evidence}`);
    if (res.status === 404 || res.status === 410) return done("not_found", `HTTP ${res.status} from ${host}`);
    if (challenge) return done("blocked", `HTTP ${res.status} from ${host}${evidence}`);
    return done("error", `HTTP ${res.status} from ${host}`);
  }

  let buf: Buffer;
  try {
    buf = await readBody(res, maxBytes);
  } catch (err) {
    const c = classifyNetworkError(err, host, timeoutMs);
    return done(c.status, c.reason);
  }

  const kind = detectKind(mime, buf);
  check.kind = kind;

  if (kind === "other") {
    return done("unsupported_type", `Content-Type "${mime || "none"}" from ${host} is not a format CiteReceipt can read`);
  }

  if (kind === "pdf") {
    let pdf: { text: string; pageOffsets: number[] };
    try {
      pdf = await pdfToText(buf);
    } catch (err) {
      return done("error", `Could not extract text from the PDF from ${host}: ${(err as Error)?.message ?? err}`);
    }
    const text = pdf.text;
    Object.assign(check, { textLength: text.length, contentHash: sha256(text) });
    if (text.replace(/\s/g, "").length < 20) {
      return done("empty", `PDF from ${host} has ${pdf.pageOffsets.length} page(s) but no extractable text layer (probably scanned)`);
    }
    done("ok", `Read ${text.length.toLocaleString("en-US")} characters from a ${pdf.pageOffsets.length}-page PDF from ${host} (HTTP ${res.status})`);
    return { check, text, pageOffsets: pdf.pageOffsets };
  }

  if (kind === "text") {
    const text = decodeBody(buf, charset, false).replace(/^﻿/, "").trim();
    Object.assign(check, { textLength: text.length, contentHash: sha256(text) });
    if (!text) return done("empty", `Empty ${mime || "text"} response from ${host} (HTTP ${res.status})`);
    done("ok", `Read ${text.length.toLocaleString("en-US")} characters of ${mime || "text"} from ${host} (HTTP ${res.status})`);
    return { check, text, ...(opts.keepRaw ? { raw: text } : {}) };
  }

  // HTML
  const raw = decodeBody(buf, charset, true);
  const { title, body, scriptCount } = htmlToText(raw);
  const text = title ? `${title}\n\n${body}` : body;
  Object.assign(check, { textLength: text.length, contentHash: sha256(text) });
  if (!check.licenseUrl) {
    const lic = findLicenseLink(raw, current.href);
    if (lic) check.licenseUrl = lic;
  }

  const challenge = findChallenge(raw, body, res.status);
  if (challenge) return done("blocked", `Bot challenge page from ${host} (HTTP ${res.status}, marker "${challenge}")`);

  const paywall = findPaywall(raw, body, current);
  if (paywall) {
    return done("paywalled", `Paywall or login wall at ${host}: only ${body.length} characters of visible text, with ${paywall}`);
  }

  if (body.length < (opts.minHtmlText ?? MIN_HTML_TEXT)) {
    const js = scriptCount > 0 ? `; the page loads ${scriptCount} script(s), so its content is probably rendered by JavaScript, which CiteReceipt does not run` : "";
    return done("empty", `Only ${body.length} characters of visible text from ${host} after removing scripts, styles, navigation and footer${js}`);
  }

  done("ok", `Read ${text.length.toLocaleString("en-US")} characters of HTML from ${host} (HTTP ${res.status})`);
  return { check, text, ...(opts.keepRaw ? { raw } : {}) };
}
