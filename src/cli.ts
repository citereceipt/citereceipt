#!/usr/bin/env node
/// <reference types="node" />
// citereceipt CLI: audit | check | verify | record | rubric | mcp
import { readFile, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkSource, sha256 } from "./fetch.js";
import { applyJudgments, auditReport, buildReceipt, judgePackets, verifyClaims, JUDGING_RUBRIC, TOOL_VERSION, AuditInputError, type JudgmentInput } from "./verify.js";
import { loadReceipt, saveReceipt, receiptsDir, isValidReceiptId } from "./receipts.js";
import type { AuditReceipt, Claim, ClaimResult, SourceCheck } from "./types.js";

const USAGE = `citereceipt ${TOOL_VERSION}: check figures in a draft against their cited sources

Usage:
  citereceipt audit <file.md|url> [--json] [--max N] [--packets out.jsonl]
  citereceipt check <url> [--json]
  citereceipt verify --claim "..." (--source <url> | --source-text-file <file>) [--json] [--packets out.jsonl]
  citereceipt record <receiptId> <judgments.jsonl> [--json]
  citereceipt rubric
  citereceipt mcp [--http --port N]

audit and verify read each cited source honestly and flag what they can decide alone: no source,
source unavailable (with the reason), and not found (none of the claim's figures is on the page).
Claims with a figure on the page need judgment: --packets writes one JSON line per claim
(id, claim, page_title, figures_on_page, passages). Judge each with the rubric (citereceipt rubric),
using only its passages, then record the verdicts with
  citereceipt record <receiptId> judgments.jsonl
where each line is {"id": "c12", "verdict": "supported|mismatch|unsupported", "reason": "..."}.

Receipts are saved to ${receiptsDir()} (set CITERECEIPT_HOME to change).`;

class UsageError extends Error {}

function clip(s: string, n: number): string {
  const one = s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

function shortUrl(u: string | undefined): string {
  if (!u) return "";
  try {
    const url = new URL(u);
    return clip(url.host.replace(/^www\./, "") + url.pathname + url.search, 60);
  } catch {
    return clip(u, 60);
  }
}

function countOf(results: ClaimResult[], v: ClaimResult["verdict"]): number {
  return results.filter((r) => r.verdict === v).length;
}

/**
 * Human output: access status per source (grouped by reason), the not-on-page flags, judged claims
 * (mismatches first), the count still needing judgment, then the coverage line.
 */
export function formatHuman(results: ClaimResult[], receipt?: AuditReceipt, savedTo?: string, packetsPath?: string): string {
  const out: string[] = [];

  // Access status, per distinct source.
  const sources = new Map<string, { check?: SourceCheck; claims: number }>();
  for (const r of results) {
    if (!r.source || r.source.suppliedByCaller) continue;
    const e = sources.get(r.source.url) ?? { check: r.source, claims: 0 };
    e.claims++;
    sources.set(r.source.url, e);
  }
  if (sources.size) {
    const bad = [...sources.entries()].filter(([, e]) => e.check?.status !== "ok");
    out.push(`Sources: ${sources.size} URL(s), ${sources.size - bad.length} readable, ${bad.length} unavailable`);
    const byStatus = new Map<string, Array<[string, { check?: SourceCheck; claims: number }]>>();
    for (const entry of bad) {
      const st = entry[1].check?.status ?? "error";
      byStatus.set(st, [...(byStatus.get(st) ?? []), entry]);
    }
    for (const [status, entries] of byStatus) {
      out.push(`  ${status} (${entries.length})`);
      for (const [url, e] of entries) {
        const alt = e.check?.officialAlternative ? ` [official route: ${e.check.officialAlternative}]` : "";
        out.push(`    ${url} — ${e.check?.reason ?? "unavailable"} (${e.claims} claim(s))${alt}`);
      }
    }
  }

  const notFound = results.filter((r) => r.verdict === "not_found");
  if (notFound.length) {
    out.push("", `Not on the page (${notFound.length}): none of the claim's figures appears on the cited page, in any unit or scale`);
    for (const r of notFound) {
      out.push(`  ${(r.claim.id ?? "").padEnd(5)} "${clip(r.claim.text, 70)}"  figures: ${r.figures.map((f) => f.raw).join(", ")}  ${shortUrl(r.source?.finalUrl ?? r.claim.sourceUrl)}`);
    }
  }

  const judged = results.filter((r) => r.judgment)
    .sort((a, b) => ["mismatch", "unsupported", "supported"].indexOf(a.verdict) - ["mismatch", "unsupported", "supported"].indexOf(b.verdict));
  if (judged.length) {
    out.push("", `Judged by the agent (${judged.length}):`);
    for (const r of judged) out.push(`  ${r.verdict.padEnd(11)} ${(r.claim.id ?? "").padEnd(5)} "${clip(r.claim.text, 60)}" — ${clip(r.judgment!.reason, 80)}`);
  }

  const needs = countOf(results, "needs_judgment");
  if (needs) {
    const id = receipt?.receiptId ?? "<receiptId>";
    out.push("", `Needs judgment: ${needs} claim(s) have evidence passages to judge. ` +
      (packetsPath ? `Packets written to ${packetsPath}.` : "Write judge packets with --packets FILE.") +
      ` Judge them with the rubric (citereceipt rubric), then: citereceipt record ${id} judgments.jsonl`);
  }
  const noSource = countOf(results, "no_source");
  if (noSource) out.push(`No source cited: ${noSource} claim(s)`);

  const total = results.length;
  const supported = countOf(results, "supported");
  out.push("", `Coverage: ${supported}/${total} supported (${total ? Math.round((supported / total) * 100) : 0}%) | ` +
    `mismatch ${countOf(results, "mismatch")} | unsupported ${countOf(results, "unsupported")} | needs judgment ${needs} | ` +
    `not found ${notFound.length} | unavailable ${countOf(results, "source_unavailable")} | no source ${noSource}`);
  if (receipt) out.push(`Receipt: ${receipt.receiptId}${savedTo ? ` (${savedTo})` : ""}`);
  return out.join("\n");
}

function formatCheck(c: SourceCheck): string {
  const lines = [`${c.status}: ${c.reason}`];
  if (c.finalUrl && c.finalUrl !== c.url) lines.push(`final URL: ${c.finalUrl}`);
  if (c.kind) lines.push(`kind: ${c.kind}${c.contentType ? ` (${c.contentType})` : ""}${c.textLength !== undefined ? `, ${c.textLength} chars` : ""}`);
  if (c.contentHash) lines.push(`sha256: ${c.contentHash}`);
  if (c.robots?.matchedRule) lines.push(`robots.txt rule: ${c.robots.matchedRule}`);
  if (c.contentSignal) lines.push(`Content-Signal: ${Object.entries(c.contentSignal).map(([k, v]) => `${k}=${v}`).join(", ")}`);
  if (c.licenseUrl) lines.push(`licence: ${c.licenseUrl}`);
  if (c.officialAlternative) lines.push(`official alternative: ${c.officialAlternative}`);
  return lines.join("\n");
}

async function writePackets(path: string, receipt: AuditReceipt): Promise<number> {
  const packets = judgePackets(receipt);
  await writeFile(path, packets.map((p) => JSON.stringify(p)).join("\n") + (packets.length ? "\n" : ""));
  return packets.length;
}

async function finish(receipt: AuditReceipt, values: { json?: boolean; packets?: string }, log: (s: string) => void): Promise<number> {
  const savedTo = await saveReceipt(receipt);
  if (values.packets) await writePackets(values.packets, receipt);
  log(values.json ? JSON.stringify(receipt, null, 2) : formatHuman(receipt.results, receipt, savedTo, values.packets));
  return 0;
}

async function cmdAudit(args: string[], log: (s: string) => void): Promise<number> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { json: { type: "boolean" }, max: { type: "string" }, packets: { type: "string" } },
  });
  if (positionals.length !== 1) throw new UsageError("audit needs exactly one argument: a Markdown file or a URL");
  const target = positionals[0];
  let max: number | undefined;
  if (values.max !== undefined) {
    max = Number(values.max);
    if (!Number.isInteger(max) || max < 1) throw new UsageError(`--max must be a positive integer (got "${values.max}")`);
  }
  const isUrl = /^https?:\/\//i.test(target);
  let input = target;
  if (!isUrl) {
    try { input = await readFile(target, "utf8"); } catch (err) {
      throw new UsageError(`cannot read ${target}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
    }
  }
  const receipt = await auditReport(input, { inputIsUrl: isUrl, name: isUrl ? target : basename(target), maxClaims: max });
  return finish(receipt, values, log);
}

async function cmdCheck(args: string[], log: (s: string) => void): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { json: { type: "boolean" } } });
  if (positionals.length !== 1) throw new UsageError("check needs exactly one URL");
  const { check } = await checkSource(positionals[0]);
  log(values.json ? JSON.stringify(check, null, 2) : formatCheck(check));
  return check.status === "ok" ? 0 : 3;
}

async function cmdVerify(args: string[], log: (s: string) => void): Promise<number> {
  const { values } = parseArgs({
    args, allowPositionals: false,
    options: {
      claim: { type: "string", multiple: true }, source: { type: "string" }, "source-text-file": { type: "string" },
      json: { type: "boolean" }, packets: { type: "string" },
    },
  });
  const texts = values.claim ?? [];
  if (!texts.length) throw new UsageError('verify needs at least one --claim "..."');
  if (!values.source && !values["source-text-file"]) throw new UsageError("verify needs --source <url> or --source-text-file <file>");
  let sourceText: string | undefined;
  if (values["source-text-file"]) {
    try { sourceText = await readFile(values["source-text-file"], "utf8"); } catch (err) {
      throw new UsageError(`cannot read ${values["source-text-file"]}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
    }
  }
  const claims: Claim[] = texts.map((text) => ({ text, ...(values.source ? { sourceUrl: values.source } : {}), ...(sourceText !== undefined ? { sourceText } : {}) }));
  const results = await verifyClaims(claims);
  const receipt = buildReceipt(results, { kind: "claims", hash: sha256(JSON.stringify(claims)) });
  return finish(receipt, values, log);
}

/** Parse judgments JSONL: one {"id" or "claimId", "verdict", "reason"} per line. */
export function parseJudgmentsJsonl(text: string, name = "judgments"): JudgmentInput[] {
  const out: JudgmentInput[] = [];
  text.split("\n").forEach((line, n) => {
    if (!line.trim()) return;
    let o: Record<string, unknown>;
    try { o = JSON.parse(line); } catch { throw new UsageError(`${name}:${n + 1}: not valid JSON`); }
    const claimId = String(o.claimId ?? o.id ?? "");
    if (!claimId) throw new UsageError(`${name}:${n + 1}: needs "id" (or "claimId")`);
    out.push({ claimId, verdict: String(o.verdict ?? ""), reason: String(o.reason ?? "") });
  });
  return out;
}

async function cmdRecord(args: string[], log: (s: string) => void): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { json: { type: "boolean" } } });
  if (positionals.length !== 2) throw new UsageError("record needs a receipt id and a judgments JSONL file");
  const [id, file] = positionals;
  if (!isValidReceiptId(id)) throw new UsageError(`"${id}" is not a valid receipt id`);
  let text: string;
  try { text = await readFile(file, "utf8"); } catch (err) {
    throw new UsageError(`cannot read ${file}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
  }
  const judgments = parseJudgmentsJsonl(text, file);
  const receipt = await loadReceipt(id);
  if (!receipt) throw new UsageError(`no receipt with id "${id}" in ${receiptsDir()}`);
  const outcome = applyJudgments(receipt, judgments);
  const savedTo = outcome.applied.length ? await saveReceipt(outcome.receipt) : undefined;
  if (values.json) {
    log(JSON.stringify({ receiptId: id, applied: outcome.applied, rejected: outcome.rejected, summary: outcome.receipt.summary }, null, 2));
  } else {
    const lines = [`Recorded ${outcome.applied.length} judgment(s) on ${id}.`];
    if (outcome.rejected.length) lines.push(`Rejected ${outcome.rejected.length}:`, ...outcome.rejected.map((r) => `  ${r.claimId}: ${r.error}`));
    lines.push("", formatHuman(outcome.receipt.results, outcome.receipt, savedTo));
    log(lines.join("\n"));
  }
  return outcome.applied.length ? 0 : 3;
}

export async function run(argv: string[], log: (s: string) => void = (s) => console.log(s)): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case "audit": return await cmdAudit(rest, log);
      case "check": return await cmdCheck(rest, log);
      case "verify": return await cmdVerify(rest, log);
      case "record": return await cmdRecord(rest, log);
      case "rubric": log(JUDGING_RUBRIC); return 0;
      case "mcp": {
        const { main } = await import("./mcp.js");
        await main(rest);
        return 0;
      }
      case "--version": case "-v": log(TOOL_VERSION); return 0;
      case undefined: case "help": case "--help": case "-h": log(USAGE); return cmd === undefined ? 1 : 0;
      default: throw new UsageError(`unknown command "${cmd}"`);
    }
  } catch (err) {
    if (err instanceof UsageError || (err as { code?: string })?.code?.startsWith("ERR_PARSE_ARGS")) {
      console.error(`citereceipt: ${(err as Error).message}\n\n${USAGE}`);
      return 1;
    }
    if (err instanceof AuditInputError) {
      console.error(`citereceipt: ${err.message}`);
      return 3;
    }
    console.error(`citereceipt: ${(err as Error)?.stack ?? err}`);
    return 2;
  }
}

function isMain(): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  run(process.argv.slice(2)).then((code) => {
    // `mcp` keeps the process alive on its transport; everything else sets an exit code.
    if (process.argv[2] !== "mcp") process.exitCode = code;
  });
}
