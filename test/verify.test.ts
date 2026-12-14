import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyJudgments,
  buildReceipt,
  cachedChecker,
  DEFAULT_CONCURRENCY,
  devCacheDir,
  evidenceResult,
  judgePackets,
  readDevCache,
  summarize,
  verifyClaims,
  writeDevCache,
  type SourceChecker,
} from "../src/verify.ts";
import { renderPage } from "../src/mcp.ts";
import { formatHuman, parseJudgmentsJsonl } from "../src/cli.ts";
import { passageQuote, sanitizeReceipt } from "../src/receipts.ts";
import { sha256 } from "../src/fetch.ts";
import type { ClaimResult, SourceCheck } from "../src/types.ts";

const check = (url: string): SourceCheck => ({ url, status: "ok", fetchedAt: "2026-12-01T00:00:00.000Z", reason: "fetched", kind: "text" });

const result = (id: string, verdict: ClaimResult["verdict"], extra: Partial<ClaimResult> = {}): ClaimResult => ({
  claim: { id, text: `claim ${id}` }, verdict, figures: [], passages: [], reason: `reason ${id}`, ...extra,
});

const PAGE = "Annual report\n\nAcme had 42 staff in 2025 and revenue of $3.1 million. " + "Background text about the firm. ".repeat(40);

test("evidenceResult: not_found only when no figure is on the page; otherwise needs_judgment with passages", () => {
  const src = check("https://e.test/a");
  const nf = evidenceResult({ text: "Acme had 57 staff." }, PAGE, src);
  assert.equal(nf.verdict, "not_found");
  assert.deepEqual(nf.figures, [{ raw: "57", onPage: false }]);
  assert.equal(nf.passages.length, 0);
  const some = evidenceResult({ text: "Acme had 42 staff and $9.9 million revenue." }, PAGE, src);
  assert.equal(some.verdict, "needs_judgment");
  assert.deepEqual(some.figures.map((f) => f.onPage), [true, false]);
  assert.ok(some.passages.length >= 1 && some.passages.length <= 3);
  assert.ok(some.passages.every((p) => p.text.length <= 700));
  assert.match(some.reason, /1 of 2 figures/);
  // A mismatching value that is still on the page is left to the agent: the tool never decides it.
  const wrongMetric = evidenceResult({ text: "Acme had 42 customers in 2025." }, PAGE, src);
  assert.equal(wrongMetric.verdict, "needs_judgment");
  // No figure at all: needs_judgment with the best keyword passages.
  const noFig = evidenceResult({ text: "Acme publishes an annual report." }, PAGE, src);
  assert.equal(noFig.verdict, "needs_judgment");
  assert.equal(noFig.figures.length, 0);
  assert.match(noFig.passages[0]?.text ?? "", /Annual report/);
});

test("evidenceResult: a claim whose only figure is a date gets the not-on-page check", () => {
  const src = check("https://e.test/climo");
  const page = "Table 1. Progress of the average Atlantic season\n\nNumber | Named systems | Hurricanes | Major Hurricanes\n\n1 | Jun 20 | Aug 11 | Sep 1";
  const found = evidenceResult({ text: "On average, the first hurricane forms by August 11." }, page, src);
  assert.equal(found.verdict, "needs_judgment");
  assert.deepEqual(found.figures, [{ raw: "August 11", onPage: true }]);
  assert.match(found.passages[0].text, /Cell Aug 11: column "Hurricanes"/);
  const missing = evidenceResult({ text: "On average, the first hurricane forms by August 25." }, page, src);
  assert.equal(missing.verdict, "not_found");
});

test("summarize counts each verdict; coverage counts only supported", () => {
  const s = summarize([
    result("c1", "supported"), result("c2", "needs_judgment"), result("c3", "needs_judgment"),
    result("c4", "not_found"), result("c5", "mismatch"), result("c6", "unsupported"),
  ]);
  assert.deepEqual(
    [s.total, s.supported, s.needsJudgment, s.notFound, s.mismatch, s.unsupported],
    [6, 1, 2, 1, 1, 1],
  );
  assert.equal(s.coverage, Math.round((1 / 6) * 1000) / 1000);
  const receipt = buildReceipt([result("c1", "needs_judgment")], { kind: "claims", hash: "x" });
  assert.equal(receipt.summary.needsJudgment, 1);
});

test("applyJudgments sets judged verdicts only on needs_judgment claims and is idempotent", () => {
  const receipt = buildReceipt([
    result("c1", "needs_judgment"), result("c2", "needs_judgment"), result("c3", "not_found"), result("c4", "no_source"),
  ], { kind: "claims", hash: "x" });
  const t1 = new Date("2026-12-01T10:00:00Z");
  const out = applyJudgments(receipt, [
    { claimId: "c1", verdict: "supported", reason: "The table row gives 42 for 2025." },
    { claimId: "c2", verdict: "Mismatch", reason: "The page gives 57." },
    { claimId: "c3", verdict: "supported", reason: "x" },
    { claimId: "c9", verdict: "supported", reason: "x" },
    { claimId: "c4", verdict: "maybe", reason: "x" },
    { claimId: "c2", verdict: "unsupported", reason: "  " },
  ], t1);
  assert.deepEqual(out.applied, ["c1", "c2"]);
  assert.deepEqual(out.rejected.map((r) => r.claimId), ["c3", "c9", "c4", "c2"]);
  assert.match(out.rejected[0].error, /not_found: only needs_judgment claims can be judged/);
  assert.equal(receipt.results[0].verdict, "needs_judgment", "the input receipt is not mutated");
  const [r1, r2] = out.receipt.results;
  assert.equal(r1.verdict, "supported");
  assert.deepEqual(r1.judgment, { verdict: "supported", reason: "The table row gives 42 for 2025.", by: "agent", at: t1.toISOString() });
  assert.equal(r2.verdict, "mismatch");
  assert.deepEqual([out.receipt.summary.supported, out.receipt.summary.mismatch, out.receipt.summary.needsJudgment], [1, 1, 0]);
  // Same judgment again: unchanged, including its timestamp. A different one replaces it.
  const again = applyJudgments(out.receipt, [{ claimId: "c1", verdict: "supported", reason: "The table row gives 42 for 2025." }], new Date("2026-12-02T00:00:00Z"));
  assert.deepEqual(again.receipt.results[0], out.receipt.results[0]);
  const changed = applyJudgments(out.receipt, [{ claimId: "c1", verdict: "unsupported", reason: "Wrong subject." }]);
  assert.equal(changed.receipt.results[0].verdict, "unsupported");
  assert.equal(changed.receipt.summary.supported, 0);
});

test("judge packets carry id, claim, page title, per-figure flags and passages", () => {
  const src = { ...check("https://e.test/a"), title: "Annual report" };
  const r = { ...evidenceResult({ id: "c7", text: "Acme had 42 staff." }, PAGE, src), claim: { id: "c7", text: "Acme had 42 staff." } };
  const receipt = buildReceipt([r, result("c8", "not_found")], { kind: "claims", hash: "x" });
  const packets = judgePackets(receipt);
  assert.equal(packets.length, 1);
  assert.deepEqual(Object.keys(packets[0]), ["id", "claim", "page_title", "figures_on_page", "passages"]);
  assert.equal(packets[0].id, "c7");
  assert.equal(packets[0].page_title, "Annual report");
  assert.deepEqual(packets[0].figures_on_page, [{ figure: "42", on_page: true }]);
  assert.match(packets[0].passages[0], /42 staff/);
});

test("receipts on disk keep quotes of at most 300 characters around the figure, plus a hash of the passage", () => {
  const long = "x".repeat(500) + " the firm had 42 staff " + "y".repeat(170);
  const q = passageQuote({ text: long, location: "chars 0-700", matched: "42" });
  assert.ok(q.text.length <= 300);
  assert.match(q.text, /42 staff/);
  assert.equal(q.sha256, sha256(long));
  assert.deepEqual(passageQuote(q), q, "idempotent");
  const receipt = buildReceipt([result("c1", "needs_judgment", { passages: [{ text: long, location: "chars 0-700", matched: "42" }] })], { kind: "claims", hash: "x" });
  const saved = sanitizeReceipt(receipt);
  assert.ok(saved.results[0].passages[0].text.length <= 300);
  assert.equal(receipt.results[0].passages[0].text, long, "the in-memory receipt keeps the full passage");
});

test("the MCP page gives the rubric once, then packets first; later pages omit the rubric", () => {
  const passages = [{ text: "the page says 42", location: "chars 10-26" }];
  const many = Array.from({ length: 45 }, (_, i) => result(`n${i}`, "not_found"));
  const receipt = buildReceipt([
    result("c1", "supported", { judgment: { verdict: "supported", reason: "ok", by: "agent", at: "2026-12-01T00:00:00Z" } }),
    result("c2", "source_unavailable"),
    result("c3", "needs_judgment", { figures: [{ raw: "42", onPage: true }], passages }),
    ...many,
    result("c5", "mismatch", { judgment: { verdict: "mismatch", reason: "page says 41", by: "agent", at: "2026-12-01T00:00:00Z" } }),
  ], { kind: "claims", hash: "x" });
  const first = renderPage(receipt, 0, { tool: "get_receipt", fullPassages: true });
  assert.match(first.text, /RUBRIC/);
  assert.match(first.text, /record_judgments/);
  assert.equal(first.structured.rubric !== undefined, true);
  const order = ["[c5] MISMATCH (agent)", "[c3] NEEDS JUDGMENT", "[n0] NOT FOUND"].map((h) => first.text.indexOf(h));
  assert.ok(order.every((i) => i >= 0), first.text);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(first.text, /> the page says 42/);
  assert.match(first.text, /42 \(on page\)/);
  const items = first.structured.items as Array<{ claimId: string }>;
  assert.equal(items.length, 40);
  assert.ok(typeof first.structured.nextCursor === "string");
  const second = renderPage(receipt, 40, { tool: "get_receipt", fullPassages: true });
  assert.doesNotMatch(second.text, /RUBRIC/);
  assert.equal(second.structured.rubric, undefined);
  assert.equal(second.structured.nextCursor, undefined);
  assert.equal((second.structured.items as unknown[]).length, 9);
  assert.match(second.text, /SOURCE UNAVAILABLE/);
  assert.match(second.text, /SUPPORTED \(agent\)/);
});

test("the CLI shows not-on-page flags, the count needing judgment and a coverage line", () => {
  const out = formatHuman([
    result("c1", "needs_judgment", { figures: [{ raw: "42", onPage: true }] }),
    result("c2", "not_found", { figures: [{ raw: "57", onPage: false }] }),
    result("c3", "supported", { judgment: { verdict: "supported", reason: "row says 42", by: "agent", at: "x" } }),
  ]);
  assert.match(out, /Not on the page \(1\)/);
  assert.match(out, /c2 .*figures: 57/);
  assert.match(out, /Needs judgment: 1 claim/);
  assert.match(out, /Judged by the agent \(1\)/);
  assert.match(out, /row says 42/);
  assert.match(out, /Coverage: 1\/3 supported/);
});

test("judgments JSONL accepts id or claimId", () => {
  const js = parseJudgmentsJsonl('{"id":"c1","verdict":"supported","reason":"r"}\n\n{"claimId":"c2","verdict":"mismatch","reason":"s"}\n');
  assert.deepEqual(js, [{ claimId: "c1", verdict: "supported", reason: "r" }, { claimId: "c2", verdict: "mismatch", reason: "s" }]);
  assert.throws(() => parseJudgmentsJsonl("{not json"), /:1: not valid JSON/);
});

test("default concurrency is 8", () => {
  assert.equal(DEFAULT_CONCURRENCY, 8);
});

test("the dev cache is off unless CITERECEIPT_CACHE_DIR is set", () => {
  assert.equal(devCacheDir({}), undefined);
  assert.equal(devCacheDir({ CITERECEIPT_CACHE_DIR: "  " }), undefined);
  assert.equal(devCacheDir({ CITERECEIPT_CACHE_DIR: "/tmp/x" }), "/tmp/x");
});

test("the dev cache stores the check and text by URL and serves them without calling the checker", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sp-cache-"));
  try {
    assert.equal(await readDevCache(dir, "https://example.com/a"), undefined);
    await writeDevCache(dir, "https://example.com/a", { check: check("https://example.com/a"), text: "Acme had 42 staff." });
    const hit = await readDevCache(dir, "https://example.com/a");
    assert.equal(hit?.text, "Acme had 42 staff.");
    assert.equal(hit?.check.status, "ok");
    assert.equal((await readdir(dir)).length, 1);

    let calls = 0;
    const inner: SourceChecker = async (url) => { calls++; return { check: check(url), text: "Beta had 7 staff." }; };
    const cached = cachedChecker(inner, dir);
    assert.equal((await cached("https://example.com/a")).text, "Acme had 42 staff.");
    assert.equal(calls, 0);
    assert.equal((await cached("https://example.com/b")).text, "Beta had 7 staff.");
    assert.equal((await cached("https://example.com/b")).text, "Beta had 7 staff.");
    assert.equal(calls, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("verifyClaims reads the dev cache when CITERECEIPT_CACHE_DIR is set, and receipts do not mention it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sp-cache-"));
  const prev = process.env.CITERECEIPT_CACHE_DIR;
  try {
    const url = "https://cache.invalid/page";
    await writeDevCache(dir, url, { check: check(url), text: "Acme had 42 staff in 2025." });
    process.env.CITERECEIPT_CACHE_DIR = dir;
    let calls = 0;
    const results = await verifyClaims([{ id: "c1", text: "Acme had 42 staff in 2025.", sourceUrl: url }], {
      checker: async (u) => { calls++; return { check: { ...check(u), status: "error", reason: "offline" } }; },
    });
    assert.equal(calls, 0);
    assert.equal(results[0].source?.status, "ok");
    assert.equal(results[0].verdict, "needs_judgment");
    assert.deepEqual(results[0].figures, [{ raw: "42", onPage: true }]);
    const receipt = buildReceipt(results, { kind: "claims", hash: "x" });
    assert.ok(!JSON.stringify(receipt).includes(dir));
  } finally {
    if (prev === undefined) delete process.env.CITERECEIPT_CACHE_DIR; else process.env.CITERECEIPT_CACHE_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  }
});
