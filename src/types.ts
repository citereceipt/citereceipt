// Shared types. Change only by agreement: other modules depend on these.

/** Why a source could or could not be read. */
export type AccessStatus =
  | "ok"                  // fetched and text extracted
  | "blocked"             // HTTP 401/403/429/451, or a bot challenge / CAPTCHA page
  | "robots_disallowed"   // robots.txt disallows our user agent for this path (we did not fetch)
  | "signal_disallowed"   // Content-Signal (e.g. ai-input=no) disallows this use (we did not fetch)
  | "not_found"           // HTTP 404/410 or DNS failure
  | "paywalled"           // page reachable but content behind a paywall/login wall
  | "empty"               // reachable but no meaningful text (script-only shell, tiny body)
  | "unsupported_type"    // e.g. images, binaries we cannot read
  | "error";              // timeout, TLS error, other

export interface SourceCheck {
  url: string;
  finalUrl?: string;
  status: AccessStatus;
  httpStatus?: number;
  contentType?: string;
  kind?: "html" | "pdf" | "text" | "other";
  textLength?: number;
  contentHash?: string;        // sha256 of extracted text
  fetchedAt: string;           // ISO timestamp
  reason: string;              // plain-language explanation with evidence
  robots?: { allowed: boolean; matchedRule?: string };
  contentSignal?: Record<string, string>;   // parsed Content-Signal directives, if any
  licenseUrl?: string;         // RSL or similar licence pointer, if advertised
  officialAlternative?: string;// e.g. a known API/data portal for this data, if we know one
  suppliedByCaller?: boolean;  // true when the caller passed sourceText instead of a URL fetch
  title?: string;              // page title (or first line of the text), when the source was read
}

export type Unit =
  | "currency" | "percent" | "count" | "duration" | "multiple" | "ratio" | "unknown";

export interface NormalizedNumber {
  raw: string;            // exact text span, e.g. "$4.6M"
  value: number;          // fully scaled value in base units, e.g. 4600000
  unit: Unit;
  currency?: string;      // ISO code when unit = currency, e.g. "USD"
  per?: string;           // rate denominator if stated: "month", "year", "week", "day", "user", ...
  qualifier?: string;     // e.g. "MRR", "ARR", "revenue", "users", "downloads" when adjacent
  decimals: number;       // precision as written (significant decimals of the mantissa), for rounding tolerance
  approx: boolean;        // "about", "~", "roughly", "nearly", "over", "more than", "up to"...
  bound?: "min" | "max";  // "over $1M" => min, "up to 45 days" => max
  start: number;          // char offset in the text it was parsed from
  end: number;
}

export interface Claim {
  id?: string;
  text: string;              // the sentence or table row making the claim
  value?: number;            // optional pre-normalized value (caller-supplied)
  unit?: Unit;
  sourceUrl?: string;
  sourceText?: string;       // caller-supplied source text (checked without fetching)
  keywords?: string[];       // optional context terms the source should mention near the figure
}

/**
 * Verdicts. CiteReceipt itself only ever sets the deterministic ones (no_source, source_unavailable,
 * not_found) and needs_judgment. supported / mismatch / unsupported come ONLY from an agent judgment
 * recorded with record_judgments (or recordJudgments in the library).
 */
export type Verdict =
  | "supported"           // agent judgment: the passages state the claimed figure(s) for the same subject, metric, unit and period
  | "mismatch"            // agent judgment: the passages give a different value, unit, period or subject
  | "unsupported"         // agent judgment: the passages neither confirm nor contradict the claim
  | "needs_judgment"      // the source was read and at least one figure is on the page (or the claim has no figure): judge the passages
  | "not_found"           // deterministic: the claim has figures and none of them is on the readable page, in any unit or scale
  | "source_unavailable"  // the source could not be read (see SourceCheck.status)
  | "no_source";          // the claim cites no source

/** A figure from the claim and whether it appears anywhere on the page (at some scale or unit). */
export interface FigureCheck { raw: string; onPage: boolean }

/**
 * A passage of the source where a claim's figure appears (table passages include header lines).
 * In memory and in tool responses `text` is at most 700 chars. In receipts on disk `text` is a quote
 * of at most 300 chars and `sha256` is the hash of the full passage.
 */
export interface EvidencePassage {
  text: string;
  location: string;            // e.g. "chars 1200-1890" or "page 3, chars 1200-1890"
  matched?: string;            // the page text that matched one of the claim's figures
  sha256?: string;             // on disk: hash of the full passage the quote was cut from
}

/** A judgment recorded by the calling agent from the passages and the rubric. */
export interface Judgment {
  verdict: "supported" | "mismatch" | "unsupported";
  reason: string;
  by: "agent";
  at: string;                   // ISO timestamp
}

export interface ClaimResult {
  claim: Claim;                 // claim.id is always set in results
  verdict: Verdict;
  figures: FigureCheck[];       // [] when the source was not read or the claim has no figure
  passages: EvidencePassage[];  // at most 3; [] unless the source was read
  judgment?: Judgment;
  reason: string;               // plain-language explanation
  source?: SourceCheck;
}

export interface AuditSummary {
  total: number;
  supported: number; mismatch: number; unsupported: number;   // from agent judgments
  needsJudgment: number;        // still unjudged
  notFound: number; unavailable: number; noSource: number;
  coverage: number;             // supported / total
}

/**
 * Result shape of the rule-based matcher (matchClaim in src/match.ts). Kept for the library and the
 * `--mode rules` benchmark only: it never sets a verdict in verify_claims or audit_report.
 */
export type RuleVerdict = "supported" | "mismatch" | "needs_review" | "not_found" | "source_unavailable" | "no_source";
export interface RuleMatchResult {
  claim: Claim;
  verdict: RuleVerdict;
  claimed?: NormalizedNumber;
  found?: NormalizedNumber;     // the figure in the source we compared against
  evidence?: { quote: string; location: string }; // quote <= 300 chars
  method?: "exact" | "rounded" | "scaled" | "context" | "none";
  confidence: number;           // 0..1
  reason: string;
  source?: SourceCheck;
}

export interface AuditReceipt {
  receiptId: string;
  createdAt: string;
  input: { kind: "markdown" | "url" | "claims"; name?: string; hash: string };
  results: ClaimResult[];
  summary: AuditSummary;
  toolVersion: string;
}
