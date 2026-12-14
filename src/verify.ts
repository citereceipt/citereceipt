/// <reference types="node" />
// Verify claims against their cited sources, and audit whole Markdown reports.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkSource, htmlToMarkdown, sha256, defaultRobotsCache, DEFAULT_TIMEOUT_MS, type CheckSourceOptions, type CheckSourceResult } from "./fetch.js";
import { findEvidence } from "./evidence.js";
import { saveReceipt, rememberReceipt } from "./receipts.js";
import type { AuditReceipt, AuditSummary, Claim, ClaimResult, EvidencePassage, FigureCheck, Judgment, SourceCheck } from "./types.js";
export type Extractor = (markdown: string) => Claim[] | Promise<Claim[]>;
export type SourceChecker = (url: string, opts?: CheckSourceOptions) => Promise<CheckSourceResult>;

export const TOOL_VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

export const MAX_QUOTE_CHARS = 300;

export interface VerifyOptions extends CheckSourceOptions {
  /** Source checker; defaults to checkSource. */
  checker?: SourceChecker;
  /** Distinct URLs fetched at once. Default 8 (politeness is per host: one request at a time, with a gap). */
  concurrency?: number;
  /** Minimum pause between requests to the same host. Default 1000 ms (or the site's Crawl-delay, up to 30 s). */
  perHostDelayMs?: number;
  /**
   * Overall time budget for fetching. Sources not started when it runs out come back as
   * source_unavailable ("not checked"); in-flight requests get shorter timeouts. Default: none.
   */
  budgetMs?: number;
}

export interface AuditOptions extends VerifyOptions {
  /** Claim extractor; defaults to extractClaims from ./claims.js. */
  extractor?: Extractor;
  /** Treat the input as a URL to fetch (auto-detected when the input is a single http(s) URL). */
  inputIsUrl?: boolean;
  /** Name to record for the input (e.g. a file name). */
  name?: string;
  /** Check at most this many claims. */
  maxClaims?: number;
  /** Save the receipt to the local receipt store. Default false. */
  save?: boolean;
}

const MAX_CRAWL_DELAY_MS = 30_000;

/** Distinct URLs fetched at once by default. */
export const DEFAULT_CONCURRENCY = 8;

// ---------------------------------------------------------------------------
// Opt-in development cache (for development and benchmarks only).
//
// Set CITERECEIPT_CACHE_DIR to a directory and every source check (the SourceCheck plus the
// extracted text) is stored there as <sha256(url)>.json; later runs read it instead of fetching.
// It is off by default, never used unless the variable is set, and nothing about it is recorded
// in receipts. Cached entries never expire: delete the directory to refetch.

/** The dev cache directory from CITERECEIPT_CACHE_DIR, or undefined when the cache is off. */
export function devCacheDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = env.CITERECEIPT_CACHE_DIR?.trim();
  return dir ? dir : undefined;
}

interface CacheEntry {
  url: string;
  check: SourceCheck;
  text?: string;
  pageOffsets?: number[];
}

/** Read a cached source check, or undefined when there is none. */
export async function readDevCache(dir: string, url: string): Promise<CheckSourceResult | undefined> {
  try {
    const e = JSON.parse(await readFile(join(dir, `${sha256(url)}.json`), "utf8")) as CacheEntry;
    if (e.url !== url || !e.check) return undefined;
    return { check: e.check, ...(e.text !== undefined ? { text: e.text } : {}), ...(e.pageOffsets ? { pageOffsets: e.pageOffsets } : {}) };
  } catch {
    return undefined;
  }
}

/** Store a source check in the dev cache (best-effort). */
export async function writeDevCache(dir: string, url: string, res: CheckSourceResult): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
    const entry: CacheEntry = { url, check: res.check, ...(res.text !== undefined ? { text: res.text } : {}), ...(res.pageOffsets ? { pageOffsets: res.pageOffsets } : {}) };
    await writeFile(join(dir, `${sha256(url)}.json`), JSON.stringify(entry));
  } catch { /* the cache is best-effort */ }
}

/** Wrap a source checker so results are read from, and written to, the dev cache directory. */
export function cachedChecker(inner: SourceChecker, dir: string): SourceChecker {
  return async (url: string, opts?: CheckSourceOptions): Promise<CheckSourceResult> => {
    const hit = await readDevCache(dir, url);
    if (hit) return hit;
    const res = await inner(url, opts);
    await writeDevCache(dir, url, res);
    return res;
  };
}

async function defaultExtractor(): Promise<Extractor> {
  const mod = await import("./claims.js");
  return mod.extractClaims;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function urlKey(u: string): string {
  try {
    const url = new URL(u.trim());
    url.hash = "";
    return url.href;
  } catch {
    return u.trim();
  }
}

function hostOf(u: string): { host: string; origin: string } {
  try {
    const url = new URL(u);
    return { host: url.host, origin: url.origin };
  } catch {
    return { host: "(invalid)", origin: "(invalid)" };
  }
}

/** Remove caller-supplied source text from a claim so it is never echoed or stored. */
export function stripSourceText(claim: Claim): Claim {
  if (claim.sourceText === undefined) return claim;
  const { sourceText: _omit, ...rest } = claim;
  return rest;
}

/** Give every claim an id ("c1", "c2", ...) unless it has a unique one already. */
export function assignClaimIds(claims: Claim[]): Claim[] {
  const used = new Set<string>();
  let n = 0;
  return claims.map((c) => {
    let id = c.id?.trim();
    if (!id || used.has(id)) {
      do { id = `c${++n}`; } while (used.has(id) || claims.some((o) => o !== c && o.id === id));
    }
    used.add(id);
    return id === c.id ? c : { ...c, id };
  });
}

/** Prefix a passage location with the PDF page that holds the matched figure (or the passage start). */
function pageLocation(location: string, pageOffsets: number[] | undefined, at: number): string {
  if (!pageOffsets || pageOffsets.length < 2) return location;
  let page = 1;
  for (let i = 0; i < pageOffsets.length; i++) if (pageOffsets[i] <= at) page = i + 1;
  return `page ${page}, ${location}`;
}

/** First non-empty line of the text (the page title for HTML), at most 160 chars. */
export function pageTitle(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  const t = line.replace(/\s+/g, " ").trim();
  return t.length > 160 ? t.slice(0, 159) + "…" : t;
}

/** Runs tasks with a global concurrency cap and a polite per-host gap. */
class PoliteScheduler {
  private active = 0;
  private waiting: Array<() => void> = [];
  private hostTail = new Map<string, Promise<void>>();
  constructor(private concurrency: number, private delayFor: (origin: string) => number) {}

  private async acquire(): Promise<void> {
    if (this.active < this.concurrency) { this.active++; return; }
    await new Promise<void>((r) => this.waiting.push(r));
  }
  private release(): void {
    const next = this.waiting.shift();
    if (next) next(); else this.active--;
  }
  run<T>(origin: string, task: () => Promise<T>): Promise<T> {
    const prev = this.hostTail.get(origin) ?? Promise.resolve();
    const result = prev.then(async () => {
      await this.acquire();
      try { return await task(); } finally { this.release(); }
    });
    const settle = () => sleep(this.delayFor(origin));
    this.hostTail.set(origin, result.then(settle, settle));
    return result;
  }
}

function list(items: string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * Evidence for one claim against readable source text. Deterministic:
 * - figures present, none on the page -> not_found
 * - at least one figure on the page   -> needs_judgment, with up to 3 passages
 * - no figure in the claim            -> needs_judgment, with the passages sharing the most words with it
 */
export function evidenceResult(claim: Claim, text: string, source: SourceCheck, pageOffsets?: number[]): ClaimResult {
  const ev = findEvidence(claim, text);
  const figures: FigureCheck[] = ev.figures.map((f) => ({ raw: f.raw, onPage: f.found }));
  const passages: EvidencePassage[] = ev.passages.map((p) => {
    const hit = p.matched ? text.indexOf(p.matched, p.start) : -1;
    const at = hit >= 0 && hit <= p.end ? hit : p.start;
    return { text: p.text, location: pageLocation(p.location, pageOffsets, at), ...(p.matched ? { matched: p.matched } : {}) };
  });
  const where = source.suppliedByCaller ? "the supplied text" : "the page";
  if (!figures.length) {
    return {
      claim, verdict: "needs_judgment", figures, passages, source,
      reason: passages.length
        ? `The claim has no figure to look for; the passages are the parts of ${where} that share the most words with it`
        : `The claim has no figure to look for, and no part of ${where} shares its key words`,
    };
  }
  const on = figures.filter((f) => f.onPage).map((f) => f.raw);
  const off = figures.filter((f) => !f.onPage).map((f) => f.raw);
  if (!on.length) {
    return {
      claim, verdict: "not_found", figures, passages: [], source,
      reason: `None of the claim's figures (${list(off)}) appears anywhere on ${where}, in any unit or scale`,
    };
  }
  return {
    claim, verdict: "needs_judgment", figures, passages, source,
    reason: off.length
      ? `${on.length} of ${figures.length} figures appear on ${where} (${list(on)}); not found: ${list(off)}. Judge the passages`
      : `All figures appear on ${where} (${list(on)}). Judge whether the passages state them for the same subject, metric, unit and period`,
  };
}

/**
 * Check each claim against its cited source. Each distinct URL is fetched once.
 * Claims carrying sourceText are checked against that text without any fetch.
 * Results carry deterministic verdicts only (no_source, source_unavailable, not_found, needs_judgment).
 */
export async function verifyClaims(input: Claim[], opts: VerifyOptions = {}): Promise<ClaimResult[]> {
  const claims = assignClaimIds(input);
  const cacheDir = devCacheDir();
  const checker = cacheDir ? cachedChecker(opts.checker ?? checkSource, cacheDir) : opts.checker ?? checkSource;
  const robotsCache = opts.robotsCache ?? defaultRobotsCache;
  const baseDelay = opts.perHostDelayMs ?? 1000;
  const scheduler = new PoliteScheduler(Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY), (origin) =>
    Math.max(baseDelay, Math.min(robotsCache.crawlDelayMs(origin) ?? 0, MAX_CRAWL_DELAY_MS)));
  const checkOpts: CheckSourceOptions = {
    timeoutMs: opts.timeoutMs, maxBytes: opts.maxBytes, maxRedirects: opts.maxRedirects,
    robotsCache, blockPrivateNetwork: opts.blockPrivateNetwork,
  };

  const deadline = opts.budgetMs !== undefined ? Date.now() + opts.budgetMs : undefined;

  // Fetch each distinct URL once.
  const fetches = new Map<string, Promise<CheckSourceResult>>();
  for (const c of claims) {
    if (c.sourceText && c.sourceText.trim()) continue;
    if (!c.sourceUrl || !c.sourceUrl.trim()) continue;
    const key = urlKey(c.sourceUrl);
    if (fetches.has(key)) continue;
    const { origin } = hostOf(key);
    const live = (): Promise<CheckSourceResult> => scheduler.run(origin, async (): Promise<CheckSourceResult> => {
      if (deadline === undefined) return checker(key, checkOpts);
      const remaining = deadline - Date.now();
      if (remaining < 1000) {
        return { check: { url: key, status: "error", fetchedAt: new Date().toISOString(), reason: `Not checked: the time budget of ${Math.round(opts.budgetMs! / 1000)} s ran out before this source was fetched` } };
      }
      // robots.txt and the page share what is left of the budget.
      return checker(key, { ...checkOpts, timeoutMs: Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, Math.floor(remaining / 2)) });
    });
    // With the dev cache on, a cached source skips the polite scheduler entirely (nothing is fetched).
    const task = cacheDir ? readDevCache(cacheDir, key).then((hit) => hit ?? live()) : live();
    fetches.set(key, task.catch((err): CheckSourceResult => ({
      check: { url: key, status: "error", fetchedAt: new Date().toISOString(), reason: `Unexpected error while checking the source: ${(err as Error)?.message ?? err}` },
    })));
  }

  return Promise.all(claims.map(async (claim): Promise<ClaimResult> => {
    const clean = stripSourceText(claim);
    if (claim.sourceText && claim.sourceText.trim()) {
      const text = claim.sourceText;
      const source: SourceCheck = {
        url: claim.sourceUrl ?? "(caller-supplied text)",
        status: "ok",
        kind: "text",
        textLength: text.length,
        contentHash: sha256(text),
        fetchedAt: new Date().toISOString(),
        reason: "Checked against text supplied by the caller; CiteReceipt did not fetch anything",
        suppliedByCaller: true,
        title: pageTitle(text),
      };
      return { ...evidenceResult(claim, text, source), claim: clean };
    }
    if (!claim.sourceUrl || !claim.sourceUrl.trim()) {
      return { claim: clean, verdict: "no_source", figures: [], passages: [], reason: "The claim cites no source (no URL and no source text)" };
    }
    const { check, text, pageOffsets } = await fetches.get(urlKey(claim.sourceUrl))!;
    if (check.status !== "ok" || text === undefined) {
      return {
        claim: clean, verdict: "source_unavailable", figures: [], passages: [], source: check,
        reason: `The cited source could not be read: ${check.reason}`,
      };
    }
    const source: SourceCheck = check.title ? check : { ...check, title: pageTitle(text) };
    return { ...evidenceResult(claim, text, source, pageOffsets), claim: clean };
  }));
}

export function summarize(results: ClaimResult[]): AuditSummary {
  const s: AuditSummary = {
    total: results.length, supported: 0, mismatch: 0, unsupported: 0, needsJudgment: 0,
    notFound: 0, unavailable: 0, noSource: 0, coverage: 0,
  };
  for (const r of results) {
    switch (r.verdict) {
      case "supported": s.supported++; break;
      case "mismatch": s.mismatch++; break;
      case "unsupported": s.unsupported++; break;
      case "needs_judgment": s.needsJudgment++; break;
      case "not_found": s.notFound++; break;
      case "source_unavailable": s.unavailable++; break;
      case "no_source": s.noSource++; break;
    }
  }
  s.coverage = s.total ? Math.round((s.supported / s.total) * 1000) / 1000 : 0;
  return s;
}

export function newReceiptId(): string {
  return "rcpt_" + randomBytes(12).toString("base64url");
}

/** Build a receipt. It holds full passages in memory; saveReceipt cuts them to quotes of at most 300 chars on disk. */
export function buildReceipt(results: ClaimResult[], input: AuditReceipt["input"]): AuditReceipt {
  const clean = results.map((r) => ({ ...r, claim: stripSourceText(r.claim) }));
  return {
    receiptId: newReceiptId(),
    createdAt: new Date().toISOString(),
    input,
    results: clean,
    summary: summarize(clean),
    toolVersion: TOOL_VERSION,
  };
}

// ---------------------------------------------------------------------------
// Judgments by the calling agent

/** The rubric handed to the calling agent, verbatim. */
export const JUDGING_RUBRIC = `You get a claim taken from a draft, and passages from its cited source in which the claim's figures appear
(table passages include the header rows above them and may end with a line such as
Cell 30,589: row "Orbital Period (days)", column "URANUS", naming the row and column a matched value sits in;
units and scale such as "Millions of dollars", "(%)", "(10^6 km)" are often stated only in a header).
Decide, using ONLY these passages:

- supported: the passages state the claimed figure(s) for the same subject, the same metric, the same unit
  and the same time period or date. Honest rounding is fine when the claim signals it or the rounding is
  conventional ("about 6.3 billion" for 6,343.2 million; "nearly 428,000" for 427,598; "16.5%" for a ratio of 0.165).
  A unit conversion is fine only if it is exact arithmetic on what the passage states. Every figure in the
  claim must be supported for the claim to be supported.
- mismatch: the passages give a different value, unit, period, or subject for what the claim describes
  (e.g. the figure belongs to a neighbouring row, column, year, group, or is per-1,000 vs per-100,000,
  cm vs mm, kt vs mph, C vs F, millions vs billions, percent vs percentage points).
- unsupported: the passages neither confirm nor contradict the claim (the figure appears but about
  something else, or the subject is missing).

Be strict: if any figure, unit, period or subject does not line up, it is NOT supported.`;

export type JudgedVerdict = Judgment["verdict"];
export const JUDGED_VERDICTS: readonly JudgedVerdict[] = ["supported", "mismatch", "unsupported"];

export interface JudgmentInput { claimId: string; verdict: string; reason: string }
export interface JudgmentOutcome {
  receipt: AuditReceipt;
  applied: string[];
  rejected: Array<{ claimId: string; error: string }>;
}

/**
 * Record agent judgments on a receipt (pure: returns a new receipt). Only claims whose evidence was read
 * (needs_judgment, or already judged) can be judged; recording the same judgment twice changes nothing.
 */
export function applyJudgments(receipt: AuditReceipt, judgments: JudgmentInput[], now = new Date()): JudgmentOutcome {
  const byId = new Map<string, number>();
  receipt.results.forEach((r, i) => { if (r.claim.id) byId.set(r.claim.id, i); });
  const results = receipt.results.slice();
  const applied: string[] = [];
  const rejected: JudgmentOutcome["rejected"] = [];
  for (const j of judgments) {
    const id = String(j.claimId ?? "").trim();
    const i = byId.get(id);
    const verdict = String(j.verdict ?? "").trim().toLowerCase() as JudgedVerdict;
    const reason = String(j.reason ?? "").trim();
    if (i === undefined) { rejected.push({ claimId: id, error: `no claim with id "${id}" in receipt ${receipt.receiptId}` }); continue; }
    if (!JUDGED_VERDICTS.includes(verdict)) { rejected.push({ claimId: id, error: `verdict must be supported, mismatch or unsupported (got "${j.verdict}")` }); continue; }
    if (!reason) { rejected.push({ claimId: id, error: "a short reason is required" }); continue; }
    const r = results[i];
    const judgeable = r.verdict === "needs_judgment" || r.judgment !== undefined;
    if (!judgeable) {
      rejected.push({ claimId: id, error: `claim ${id} is ${r.verdict}: only needs_judgment claims can be judged` });
      continue;
    }
    const same = r.judgment && r.judgment.verdict === verdict && r.judgment.reason === reason.slice(0, 1000);
    const judgment: Judgment = same ? r.judgment! : { verdict, reason: reason.slice(0, 1000), by: "agent", at: now.toISOString() };
    results[i] = { ...r, verdict, judgment };
    applied.push(id);
  }
  return { receipt: { ...receipt, results, summary: summarize(results) }, applied, rejected };
}

/** A judge packet in the shape used by the CLI (--packets) and the benchmark. */
export interface JudgePacket {
  id: string;
  claim: string;
  page_title: string;
  figures_on_page: Array<{ figure: string; on_page: boolean }>;
  passages: string[];
}

export function judgePacket(r: ClaimResult): JudgePacket {
  return {
    id: r.claim.id ?? "",
    claim: r.claim.text,
    page_title: r.source?.title ?? "",
    figures_on_page: r.figures.map((f) => ({ figure: f.raw, on_page: f.onPage })),
    passages: r.passages.map((p) => p.text),
  };
}

/** Packets for every claim still waiting for a judgment. */
export function judgePackets(receipt: AuditReceipt): JudgePacket[] {
  return receipt.results.filter((r) => r.verdict === "needs_judgment").map(judgePacket);
}

export class AuditInputError extends Error {}

function looksLikeUrl(s: string): boolean {
  return /^https?:\/\/\S+$/i.test(s.trim());
}

/**
 * Audit a Markdown report (or the report at a URL): find each figure, tie it to its citation,
 * read each cited source once, and return a receipt with deterministic verdicts, passages for the
 * claims that need judgment, and a summary. The receipt is kept in memory for an hour (full passages).
 */
export async function auditReport(input: string, opts: AuditOptions = {}): Promise<AuditReceipt> {
  const extractor = opts.extractor ?? (await defaultExtractor());
  let markdown: string;
  let meta: AuditReceipt["input"];
  let baseUrl: string | undefined;

  if (opts.inputIsUrl || looksLikeUrl(input)) {
    const url = input.trim();
    const checker = opts.checker ?? checkSource;
    const { check, raw } = await checker(url, {
      timeoutMs: opts.timeoutMs, maxBytes: opts.maxBytes, maxRedirects: opts.maxRedirects,
      robotsCache: opts.robotsCache, blockPrivateNetwork: opts.blockPrivateNetwork, keepRaw: true, minHtmlText: 1,
    });
    if (check.status !== "ok" || raw === undefined) {
      throw new AuditInputError(`Could not read the report at ${url}: ${check.reason}`);
    }
    baseUrl = check.finalUrl ?? url;
    markdown = check.kind === "html" ? htmlToMarkdown(raw, baseUrl) : raw;
    meta = { kind: "url", name: opts.name ?? url, hash: sha256(raw) };
  } else {
    markdown = input;
    meta = { kind: "markdown", ...(opts.name ? { name: opts.name } : {}), hash: sha256(markdown) };
  }

  let claims = await extractor(markdown);
  if (baseUrl) {
    claims = claims.map((c) => {
      if (!c.sourceUrl || /^[a-z][a-z0-9+.-]*:/i.test(c.sourceUrl)) return c;
      try { return { ...c, sourceUrl: new URL(c.sourceUrl, baseUrl).href }; } catch { return c; }
    });
  }
  if (opts.maxClaims !== undefined && opts.maxClaims >= 0) claims = claims.slice(0, opts.maxClaims);

  const results = await verifyClaims(claims, opts);
  const receipt = buildReceipt(results, meta);
  rememberReceipt(receipt);
  if (opts.save) await saveReceipt(receipt);
  return receipt;
}
