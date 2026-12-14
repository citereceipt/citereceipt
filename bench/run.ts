// Offline benchmark (gate K1 in SPEC.md), in two modes.
//
// --mode evidence (default): the product pipeline. For each item, the evidence finder decides
//   deterministically whether any of the claim's figures is on the page (not_found when none is), and
//   builds judge packets for the rest. With --judgments (JSONL of {id, verdict}), the judged verdicts
//   complete the pipeline and are scored against gate K1. unsupported counts as not supported; an item
//   with a figure on the page but no judgment counts as "unjudged" (not supported).
// --mode rules: the old rule-based matcher (matchClaim from src/match.ts), scored against gate K1.
//
// Usage:
//   npm run bench -- --mode evidence [--claims PATH] [--packets OUT.jsonl] [--judgments J.jsonl ...]
//   npm run bench -- --mode rules [--claims PATH]
//
// Options:
//   --mode evidence|rules  default evidence
//   --claims PATH          claims file (default bench/claims.jsonl; e.g. bench/holdout/claims.jsonl)
//   --json                 print a JSON report instead of text
//   --worst N              number of worst failures to list (default 15)
//   --packets PATH         (evidence) write a judge packet per item with a figure on the page
//   --judgments PATH       (evidence) judgments JSONL; repeat the flag or separate paths with commas
//
// Environment (rules mode):
//   BENCH_MATCHER=stub        use a trivial built-in matcher (for testing this harness only)
//   BENCH_MATCHER=<path>      load matchClaim from another module (path relative to the repo root)
//
// Exit codes: 0 = gate K1 passed (or not evaluated: evidence mode without judgments),
//             1 = gate K1 failed, 2 = harness/data error.

import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Claim, RuleMatchResult } from "../src/types.ts";
import { findEvidence } from "../src/evidence.ts";

type Expected = "supported" | "mismatch" | "not_found";
type ErrorType =
  | null | "magnitude" | "unit" | "period" | "entity" | "digit" | "absent" | "rounding_ok";

interface BenchItem {
  id: string;
  claim: string;
  source_url: string;
  snapshot: string;
  expected: Expected;
  error_type: ErrorType;
  notes: string;
}

type MatchFn = (claim: Claim, sourceText: string) =>
  Omit<RuleMatchResult, "source"> | Promise<Omit<RuleMatchResult, "source">>;

interface ItemResult {
  id: string;
  claim: string;
  snapshot: string;
  expected: Expected;
  error_type: ErrorType;
  predicted: string;            // a Verdict, or "error" if matchClaim threw
  confidence: number | null;
  reason: string;
  quote: string | null;
  notes: string;
  ms: number;
}

const INJECTED: ReadonlySet<string> = new Set(["magnitude", "unit", "period", "entity", "digit"]);
const EXPECTED_VALUES: Expected[] = ["supported", "mismatch", "not_found"];
const PREDICTED_COLUMNS = ["supported", "mismatch", "needs_review", "not_found", "source_unavailable", "no_source", "error"];
const ERROR_TYPES = ["magnitude", "unit", "period", "entity", "digit", "absent", "rounding_ok"];

// Gate K1 thresholds (SPEC.md).
const K1 = { minItems: 200, maxFalseSupported: 0.01, minCatchRate: 0.9, minTrueRecall: 0.8 };

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

function parseArgs(argv: string[]) {
  const opts = {
    json: false, worst: 15, claims: resolve(HERE, "claims.jsonl"), mode: "evidence" as "evidence" | "rules",
    packets: undefined as string | undefined, judgments: [] as string[],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--worst") opts.worst = Number(argv[++i]);
    else if (a === "--claims") opts.claims = resolve(process.cwd(), argv[++i] ?? "");
    else if (a === "--mode") {
      const m = argv[++i];
      if (m !== "evidence" && m !== "rules") fail(`--mode must be "evidence" or "rules" (got "${m}")`);
      opts.mode = m;
    } else if (a === "--packets") opts.packets = resolve(process.cwd(), argv[++i] ?? "");
    else if (a === "--judgments") opts.judgments.push(...(argv[++i] ?? "").split(",").filter(Boolean).map((p) => resolve(process.cwd(), p)));
    else if (a === "--help" || a === "-h") {
      console.log("usage: node --import tsx bench/run.ts [--mode evidence|rules] [--claims PATH] [--json] [--worst N] [--packets PATH] [--judgments PATH ...]");
      process.exit(0);
    } else {
      fail(`unknown argument: ${a}`);
    }
  }
  if (!Number.isFinite(opts.worst) || opts.worst < 0) fail("--worst needs a non-negative number");
  if (opts.mode === "rules" && (opts.packets || opts.judgments.length)) fail("--packets and --judgments need --mode evidence");
  return opts;
}

function fail(msg: string): never {
  console.error(`bench: ${msg}`);
  process.exit(2);
}

function loadItems(path: string): BenchItem[] {
  if (!existsSync(path)) fail(`claims file not found: ${path}`);
  const items: BenchItem[] = [];
  const ids = new Set<string>();
  readFileSync(path, "utf8").split("\n").forEach((line, n) => {
    if (!line.trim()) return;
    let o: BenchItem;
    try { o = JSON.parse(line); } catch { fail(`${path}:${n + 1}: invalid JSON`); }
    for (const k of ["id", "claim", "snapshot", "expected", "notes"] as const) {
      if (typeof o[k] !== "string" || !o[k]) fail(`${path}:${n + 1}: missing field "${k}"`);
    }
    if (!EXPECTED_VALUES.includes(o.expected)) fail(`${o.id}: bad expected "${o.expected}"`);
    if (o.error_type !== null && !ERROR_TYPES.includes(o.error_type)) fail(`${o.id}: bad error_type "${o.error_type}"`);
    const want: Expected = o.error_type === null || o.error_type === "rounding_ok" ? "supported"
      : o.error_type === "absent" ? "not_found" : "mismatch";
    if (o.expected !== want) fail(`${o.id}: error_type ${o.error_type} should have expected=${want}`);
    if (ids.has(o.id)) fail(`duplicate id ${o.id}`);
    ids.add(o.id);
    items.push(o);
  });
  return items;
}

// A deliberately naive matcher, used only to exercise this harness when the real
// matcher is not available. It says "supported" when every number in the claim
// appears verbatim in the source, and "not_found" otherwise.
const stubMatch: MatchFn = (claim, sourceText) => {
  const nums = claim.text.match(/\d[\d,]*(?:\.\d+)?/g) ?? [];
  const missing = nums.filter((n) => !sourceText.includes(n.replace(/[.,]$/, "")));
  if (nums.length && missing.length === 0) {
    const at = sourceText.indexOf(nums[0] ?? "");
    return {
      claim, verdict: "supported", method: "exact", confidence: 0.5, reason: "stub: all numbers found verbatim",
      evidence: { quote: sourceText.slice(Math.max(0, at - 100), at + 100), location: `char ${at}` },
    };
  }
  return { claim, verdict: "not_found", method: "none", confidence: 0.1, reason: `stub: not found: ${missing.join(", ")}` };
};

async function loadMatcher(): Promise<{ fn: MatchFn; name: string }> {
  const flag = process.env.BENCH_MATCHER;
  if (flag === "stub") return { fn: stubMatch, name: "stub (BENCH_MATCHER=stub)" };
  const path = flag ? resolve(ROOT, flag) : resolve(ROOT, "src/match.ts");
  if (!existsSync(path)) {
    fail(`matcher module not found: ${path}\n` +
      "  (set BENCH_MATCHER=stub to test the harness with a trivial matcher)");
  }
  let mod: { matchClaim?: MatchFn };
  try {
    mod = await import(pathToFileURL(path).href);
  } catch (e) {
    fail(`could not load ${path}: ${(e as Error).stack ?? e}`);
  }
  if (typeof mod.matchClaim !== "function") fail(`${path} does not export matchClaim`);
  return { fn: mod.matchClaim, name: path.slice(ROOT.length + 1) };
}

const pct = (x: number) => (Number.isFinite(x) ? `${(100 * x).toFixed(1)}%` : "n/a");
const ratio = (num: number, den: number) => (den ? num / den : NaN);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

async function runRules(opts: ReturnType<typeof parseArgs>, items: BenchItem[]) {
  const { fn, name } = await loadMatcher();

  const snapshots = new Map<string, string>();
  const results: ItemResult[] = [];
  for (const it of items) {
    let text = snapshots.get(it.snapshot);
    if (text === undefined) {
      const p = resolve(ROOT, it.snapshot);
      if (!existsSync(p)) fail(`${it.id}: snapshot not found: ${it.snapshot}`);
      text = readFileSync(p, "utf8");
      snapshots.set(it.snapshot, text);
    }
    const t0 = performance.now();
    let r: Omit<RuleMatchResult, "source"> | undefined;
    let err: string | undefined;
    try {
      r = await fn({ text: it.claim }, text);
    } catch (e) {
      err = (e as Error).message ?? String(e);
    }
    results.push({
      id: it.id, claim: it.claim, snapshot: it.snapshot, expected: it.expected, error_type: it.error_type,
      predicted: r?.verdict ?? "error",
      confidence: typeof r?.confidence === "number" ? r.confidence : null,
      reason: r?.reason ?? `matchClaim threw: ${err}`,
      quote: r?.evidence?.quote ?? null,
      notes: it.notes,
      ms: performance.now() - t0,
    });
  }

  // Confusion matrix: expected (rows) x predicted (columns).
  const matrix: Record<string, Record<string, number>> = {};
  for (const e of EXPECTED_VALUES) matrix[e] = Object.fromEntries(PREDICTED_COLUMNS.map((p) => [p, 0]));
  for (const r of results) {
    const col = PREDICTED_COLUMNS.includes(r.predicted) ? r.predicted : "error";
    matrix[r.expected][col]++;
  }

  const notSupportedExpected = results.filter((r) => r.expected !== "supported");
  const falseSupported = notSupportedExpected.filter((r) => r.predicted === "supported");
  const injected = results.filter((r) => r.error_type !== null && INJECTED.has(r.error_type));
  const caught = injected.filter((r) => r.predicted !== "supported");
  const trueItems = results.filter((r) => r.expected === "supported");
  const trueHit = trueItems.filter((r) => r.predicted === "supported");
  // needs_review is "not supported": it never counts as a hit, and an injected error flagged for review is caught.
  const trueReview = trueItems.filter((r) => r.predicted === "needs_review");
  const errorItems = results.filter((r) => r.expected !== "supported");
  const errorReview = errorItems.filter((r) => r.predicted === "needs_review");

  const perType: Record<string, { n: number; ok: number; rate: number; measure: string }> = {};
  for (const t of ERROR_TYPES.concat(["null"])) {
    const group = results.filter((r) => String(r.error_type) === t);
    if (!group.length) continue;
    const isTrue = t === "null" || t === "rounding_ok";
    const ok = group.filter((r) => (isTrue ? r.predicted === "supported" : r.predicted !== "supported")).length;
    perType[t === "null" ? "true (null)" : t] = {
      n: group.length, ok, rate: ok / group.length, measure: isTrue ? "recall" : "catch",
    };
  }

  const metrics = {
    items: results.length,
    falseSupportedRate: ratio(falseSupported.length, notSupportedExpected.length),
    falseSupported: falseSupported.length,
    notSupportedExpected: notSupportedExpected.length,
    catchRate: ratio(caught.length, injected.length),
    caught: caught.length,
    injected: injected.length,
    trueRecall: ratio(trueHit.length, trueItems.length),
    trueHit: trueHit.length,
    trueItems: trueItems.length,
    needsReviewTrueShare: ratio(trueReview.length, trueItems.length),
    needsReviewTrue: trueReview.length,
    needsReviewErrorShare: ratio(errorReview.length, errorItems.length),
    needsReviewError: errorReview.length,
    errorItems: errorItems.length,
    exactVerdictAccuracy: ratio(results.filter((r) => r.predicted === r.expected).length, results.length),
    matcherErrors: results.filter((r) => r.predicted === "error").length,
    msTotal: results.reduce((s, r) => s + r.ms, 0),
  };

  const checks = [
    { name: `at least ${K1.minItems} claims`, pass: metrics.items >= K1.minItems, value: String(metrics.items) },
    { name: `false-supported rate <= ${pct(K1.maxFalseSupported)}`, pass: metrics.falseSupportedRate <= K1.maxFalseSupported, value: pct(metrics.falseSupportedRate) },
    { name: `injected-error catch rate >= ${pct(K1.minCatchRate)}`, pass: metrics.catchRate >= K1.minCatchRate, value: pct(metrics.catchRate) },
    { name: `true-claim recall >= ${pct(K1.minTrueRecall)}`, pass: metrics.trueRecall >= K1.minTrueRecall, value: pct(metrics.trueRecall) },
  ];
  const gatePass = checks.every((c) => c.pass);

  // Worst failures: false "supported" first (the costliest error), then true claims
  // called mismatch, then everything else that is wrong for the gate; higher
  // confidence first within each group.
  const severity = (r: ItemResult) =>
    r.expected !== "supported" && r.predicted === "supported" ? 0
      : r.expected === "supported" && r.predicted === "mismatch" ? 1
        : r.expected === "supported" && r.predicted !== "supported" ? 2 : 9;
  const worst = results
    .filter((r) => severity(r) < 9)
    .sort((a, b) => severity(a) - severity(b) || (b.confidence ?? 0) - (a.confidence ?? 0) || a.id.localeCompare(b.id))
    .slice(0, opts.worst);

  if (opts.json) {
    console.log(JSON.stringify({
      matcher: name, gate: { name: "K1", pass: gatePass, checks }, metrics, confusion: matrix, perErrorType: perType,
      worstFailures: worst, results,
    }, null, 2));
  } else {
    const out: string[] = [];
    out.push(`CiteReceipt offline benchmark: rules mode (gate K1)`);
    out.push(`matcher: ${name}   items: ${metrics.items}   snapshots: ${snapshots.size}   time: ${metrics.msTotal.toFixed(0)} ms`);
    if (metrics.matcherErrors) out.push(`WARNING: matchClaim threw on ${metrics.matcherErrors} items (counted as not supported)`);
    out.push("");
    out.push("Confusion matrix (rows = expected, columns = predicted)");
    const w = 19;
    out.push("".padEnd(12) + PREDICTED_COLUMNS.map((c) => c.padStart(w)).join("") + "total".padStart(8));
    for (const e of EXPECTED_VALUES) {
      const row = matrix[e];
      const total = Object.values(row).reduce((s, v) => s + v, 0);
      out.push(e.padEnd(12) + PREDICTED_COLUMNS.map((c) => String(row[c]).padStart(w)).join("") + String(total).padStart(8));
    }
    out.push("");
    out.push(`False-supported rate:     ${pct(metrics.falseSupportedRate)}  (${metrics.falseSupported}/${metrics.notSupportedExpected} items with expected != supported were called supported)`);
    out.push(`Injected-error catch rate: ${pct(metrics.catchRate)}  (${metrics.caught}/${metrics.injected} magnitude/unit/period/entity/digit items not called supported)`);
    out.push(`True-claim recall:        ${pct(metrics.trueRecall)}  (${metrics.trueHit}/${metrics.trueItems} expected-supported items called supported)`);
    out.push(`Needs review, true items: ${pct(metrics.needsReviewTrueShare)}  (${metrics.needsReviewTrue}/${metrics.trueItems} expected-supported items called needs_review)`);
    out.push(`Needs review, error items: ${pct(metrics.needsReviewErrorShare)}  (${metrics.needsReviewError}/${metrics.errorItems} expected mismatch/not_found items called needs_review)`);
    out.push(`Exact verdict accuracy:   ${pct(metrics.exactVerdictAccuracy)}  (needs_review never counts as exact)`);
    out.push("");
    out.push("By error_type");
    for (const [t, v] of Object.entries(perType)) {
      out.push(`  ${t.padEnd(12)} n=${String(v.n).padStart(3)}   ${v.measure.padEnd(6)} ${pct(v.rate).padStart(6)}  (${v.ok}/${v.n})`);
    }
    out.push("");
    out.push(`Worst failures (${worst.length})`);
    if (!worst.length) out.push("  none");
    worst.forEach((r, i) => {
      out.push(`${String(i + 1).padStart(2)}. ${r.id} [${r.error_type ?? "true"}] expected=${r.expected} predicted=${r.predicted}` +
        (r.confidence !== null ? ` conf=${r.confidence.toFixed(2)}` : "") + `  (${r.snapshot})`);
      out.push(`    claim:  ${r.claim}`);
      out.push(`    quote:  ${r.quote ? oneLine(r.quote).slice(0, 300) : "(none)"}`);
      out.push(`    reason: ${oneLine(r.reason).slice(0, 200)}`);
      out.push(`    label:  ${oneLine(r.notes).slice(0, 300)}`);
    });
    out.push("");
    out.push(`Gate K1: ${gatePass ? "PASS" : "FAIL"}`);
    for (const c of checks) out.push(`  [${c.pass ? "pass" : "FAIL"}] ${c.name}: ${c.value}`);
    console.log(out.join("\n"));
  }
  process.exitCode = gatePass ? 0 : 1;
}

function loadSnapshot(cache: Map<string, string>, it: BenchItem): string {
  let text = cache.get(it.snapshot);
  if (text === undefined) {
    const p = resolve(ROOT, it.snapshot);
    if (!existsSync(p)) fail(`${it.id}: snapshot not found: ${it.snapshot}`);
    text = readFileSync(p, "utf8");
    cache.set(it.snapshot, text);
  }
  return text;
}

function loadJudgments(paths: string[]): Map<string, { verdict: string; reason: string }> {
  const out = new Map<string, { verdict: string; reason: string }>();
  for (const p of paths) {
    if (!existsSync(p)) fail(`judgments file not found: ${p}`);
    readFileSync(p, "utf8").split("\n").forEach((line, n) => {
      if (!line.trim()) return;
      let o: { id?: string; claimId?: string; verdict?: string; reason?: string };
      try { o = JSON.parse(line); } catch { fail(`${p}:${n + 1}: invalid JSON`); }
      const id = o.id ?? o.claimId;
      const v = String(o.verdict ?? "").toLowerCase();
      if (!id) fail(`${p}:${n + 1}: missing "id"`);
      if (!["supported", "mismatch", "unsupported"].includes(v)) fail(`${p}:${n + 1}: verdict must be supported, mismatch or unsupported (got "${o.verdict}")`);
      out.set(id, { verdict: v, reason: o.reason ?? "" });
    });
  }
  return out;
}

type Det = "no_figure" | "none" | "some" | "all";

async function runEvidence(opts: ReturnType<typeof parseArgs>, items: BenchItem[]) {
  const snapshots = new Map<string, string>();
  const judgments = opts.judgments.length ? loadJudgments(opts.judgments) : undefined;
  const t0 = performance.now();
  const rows = items.map((it) => {
    const text = loadSnapshot(snapshots, it);
    const ev = findEvidence({ text: it.claim }, text);
    const det: Det = ev.figures.length === 0 ? "no_figure" : !ev.anyFigureOnPage ? "none" : ev.allFiguresOnPage ? "all" : "some";
    const deterministic = det === "none" ? "not_found" : "needs_judgment";
    const j = judgments?.get(it.id);
    const final = deterministic === "not_found" ? "not_found" : j ? j.verdict : "unjudged";
    const title = text.split("\n").find((l) => l.trim())?.trim().slice(0, 160) ?? "";
    return {
      it, det, deterministic, final, judgment: j,
      packet: { id: it.id, claim: it.claim, page_title: title, figures_on_page: ev.figures.map((f) => ({ figure: f.raw, on_page: f.found })), passages: ev.passages.map((p) => p.text) },
    };
  });
  const ms = performance.now() - t0;

  if (opts.packets) {
    const packets = rows.filter((r) => r.deterministic === "needs_judgment").map((r) => r.packet);
    writeFileSync(opts.packets, packets.map((p) => JSON.stringify(p)).join("\n") + (packets.length ? "\n" : ""));
  }

  // Deterministic metrics.
  const DETS: Det[] = ["no_figure", "none", "some", "all"];
  const detMatrix: Record<string, Record<string, number>> = {};
  for (const e of EXPECTED_VALUES) detMatrix[e] = Object.fromEntries(DETS.map((d) => [d, 0]));
  for (const r of rows) detMatrix[r.it.expected][r.det]++;
  const flagged = rows.filter((r) => r.deterministic === "not_found");
  const wrongFlags = flagged.filter((r) => r.it.expected === "supported");
  const absent = rows.filter((r) => r.it.expected === "not_found");
  const badItems = rows.filter((r) => r.it.expected !== "supported");
  const trueItems = rows.filter((r) => r.it.expected === "supported");
  const deterministicMetrics = {
    items: rows.length,
    notFoundFlags: flagged.length,
    notFoundPrecision: ratio(flagged.length - wrongFlags.length, flagged.length),
    notFoundWrong: wrongFlags.length,
    notFoundRecallAbsent: ratio(absent.filter((r) => r.deterministic === "not_found").length, absent.length),
    absentItems: absent.length,
    notFoundShareOfBad: ratio(badItems.filter((r) => r.deterministic === "not_found").length, badItems.length),
    badItems: badItems.length,
    trueAllFiguresOnPage: ratio(trueItems.filter((r) => r.det === "all").length, trueItems.length),
    trueItems: trueItems.length,
    needsJudgment: rows.filter((r) => r.deterministic === "needs_judgment").length,
    passageChars: rows.reduce((s, r) => s + (r.deterministic === "needs_judgment" ? r.packet.passages.join("").length : 0), 0),
    ms,
  };

  // Full pipeline (with judgments).
  let judged: Record<string, unknown> | undefined;
  let checks: Array<{ name: string; pass: boolean; value: string }> = [];
  let gatePass: boolean | undefined;
  const FINALS = ["supported", "mismatch", "unsupported", "not_found", "unjudged"];
  const finalMatrix: Record<string, Record<string, number>> = {};
  if (judgments) {
    for (const e of EXPECTED_VALUES) finalMatrix[e] = Object.fromEntries(FINALS.map((f) => [f, 0]));
    for (const r of rows) finalMatrix[r.it.expected][r.final]++;
    const falseSupported = badItems.filter((r) => r.final === "supported");
    const injected = rows.filter((r) => r.it.error_type !== null && INJECTED.has(r.it.error_type));
    const caught = injected.filter((r) => r.final !== "supported");
    const trueHit = trueItems.filter((r) => r.final === "supported");
    const ignored = rows.filter((r) => r.deterministic === "not_found" && r.judgment).length;
    judged = {
      falseSupportedRate: ratio(falseSupported.length, badItems.length), falseSupported: falseSupported.length, badItems: badItems.length,
      catchRate: ratio(caught.length, injected.length), caught: caught.length, injected: injected.length,
      trueRecall: ratio(trueHit.length, trueItems.length), trueHit: trueHit.length, trueItems: trueItems.length,
      unjudged: rows.filter((r) => r.final === "unjudged").length,
      judgmentsIgnoredForNotFound: ignored,
      judgmentsLoaded: judgments.size,
    };
    checks = [
      { name: `at least ${K1.minItems} claims`, pass: rows.length >= K1.minItems, value: String(rows.length) },
      { name: `false-supported rate <= ${pct(K1.maxFalseSupported)}`, pass: falseSupported.length / (badItems.length || 1) <= K1.maxFalseSupported, value: pct(ratio(falseSupported.length, badItems.length)) },
      { name: `injected-error catch rate >= ${pct(K1.minCatchRate)}`, pass: ratio(caught.length, injected.length) >= K1.minCatchRate, value: pct(ratio(caught.length, injected.length)) },
      { name: `true-claim recall >= ${pct(K1.minTrueRecall)}`, pass: ratio(trueHit.length, trueItems.length) >= K1.minTrueRecall, value: pct(ratio(trueHit.length, trueItems.length)) },
    ];
    gatePass = checks.every((c) => c.pass);
  }

  const failures = rows.filter((r) =>
    (r.deterministic === "not_found" && r.it.expected === "supported") ||
    (judgments && r.final === "supported" && r.it.expected !== "supported") ||
    (judgments && r.final !== "supported" && r.it.expected === "supported"))
    .slice(0, opts.worst);

  if (opts.json) {
    console.log(JSON.stringify({
      mode: "evidence", claims: opts.claims, deterministic: deterministicMetrics, figuresOnPage: detMatrix,
      ...(judged ? { judged, confusion: finalMatrix, gate: { name: "K1", pass: gatePass, checks } } : {}),
      failures: failures.map((r) => ({ id: r.it.id, claim: r.it.claim, expected: r.it.expected, error_type: r.it.error_type, det: r.det, final: r.final, judgment: r.judgment?.reason })),
    }, null, 2));
  } else {
    const d = deterministicMetrics;
    const out: string[] = [];
    out.push("CiteReceipt offline benchmark: evidence mode");
    out.push(`claims: ${opts.claims.slice(ROOT.length + 1)}   items: ${d.items}   snapshots: ${snapshots.size}   time: ${d.ms.toFixed(0)} ms`);
    out.push("");
    out.push("Figures on the page (rows = expected; none = deterministic not_found)");
    out.push("".padEnd(12) + DETS.map((c) => c.padStart(11)).join("") + "total".padStart(8));
    for (const e of EXPECTED_VALUES) {
      const row = detMatrix[e];
      out.push(e.padEnd(12) + DETS.map((c) => String(row[c]).padStart(11)).join("") + String(Object.values(row).reduce((a, b) => a + b, 0)).padStart(8));
    }
    out.push("");
    out.push(`not_found precision:        ${pct(d.notFoundPrecision)}  (${d.notFoundFlags - d.notFoundWrong}/${d.notFoundFlags} flags on claims that are not supported; ${d.notFoundWrong} on true claims)`);
    out.push(`not_found recall (absent):  ${pct(d.notFoundRecallAbsent)}  (of ${d.absentItems} items whose figure is absent)`);
    out.push(`not_found share of bad:     ${pct(d.notFoundShareOfBad)}  (of ${d.badItems} items expected mismatch/not_found)`);
    out.push(`true claims, all figures on page: ${pct(d.trueAllFiguresOnPage)}  (of ${d.trueItems})`);
    out.push(`needs judgment: ${d.needsJudgment} items, ${d.passageChars} passage chars (avg ${d.needsJudgment ? Math.round(d.passageChars / d.needsJudgment) : 0})`);
    if (opts.packets) out.push(`packets written: ${opts.packets}`);
    if (judged) {
      const j = judged as Record<string, number>;
      out.push("");
      out.push(`With judgments (${j.judgmentsLoaded} loaded${j.judgmentsIgnoredForNotFound ? `; ${j.judgmentsIgnoredForNotFound} ignored because the item is deterministically not_found` : ""})`);
      out.push("".padEnd(12) + FINALS.map((c) => c.padStart(12)).join("") + "total".padStart(8));
      for (const e of EXPECTED_VALUES) {
        const row = finalMatrix[e];
        out.push(e.padEnd(12) + FINALS.map((c) => String(row[c]).padStart(12)).join("") + String(Object.values(row).reduce((a, b) => a + b, 0)).padStart(8));
      }
      out.push(`False-supported rate:      ${pct(j.falseSupportedRate)}  (${j.falseSupported}/${j.badItems} bad claims approved)`);
      out.push(`Injected-error catch rate: ${pct(j.catchRate)}  (${j.caught}/${j.injected})`);
      out.push(`True-claim recall:         ${pct(j.trueRecall)}  (${j.trueHit}/${j.trueItems})`);
      if (j.unjudged) out.push(`WARNING: ${j.unjudged} item(s) needing judgment have none (counted as not supported)`);
    }
    out.push("");
    out.push(`Failures (${failures.length} shown)`);
    if (!failures.length) out.push("  none");
    for (const r of failures) {
      out.push(`  ${r.it.id} [${r.it.error_type ?? "true"}] expected=${r.it.expected} figures=${r.det} final=${r.final}`);
      out.push(`    claim: ${r.it.claim}`);
      if (r.judgment) out.push(`    judgment: ${oneLine(r.judgment.reason).slice(0, 200)}`);
    }
    out.push("");
    if (gatePass === undefined) out.push("Gate K1: not evaluated (pass --judgments to score the full pipeline)");
    else {
      out.push(`Gate K1: ${gatePass ? "PASS" : "FAIL"}`);
      for (const c of checks) out.push(`  [${c.pass ? "pass" : "FAIL"}] ${c.name}: ${c.value}`);
    }
    console.log(out.join("\n"));
  }
  process.exitCode = gatePass === false ? 1 : 0;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const items = loadItems(opts.claims);
  if (opts.mode === "rules") await runRules(opts, items);
  else await runEvidence(opts, items);
}

main().catch((e) => {
  console.error(`bench: ${(e as Error).stack ?? e}`);
  process.exit(2);
});
