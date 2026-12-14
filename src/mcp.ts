#!/usr/bin/env node
/// <reference types="node" />
// CiteReceipt MCP server: stdio by default, Streamable HTTP with --http --port N.
//
// Flow: verify_claims / audit_report read each cited source honestly and return deterministic statuses
// plus evidence packets; the calling agent judges each packet against the rubric and records its
// judgments with record_judgments. CiteReceipt itself never decides supported / mismatch / unsupported.
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { checkSource, sha256 } from "./fetch.js";
import { applyJudgments, auditReport, buildReceipt, verifyClaims, JUDGING_RUBRIC, TOOL_VERSION, AuditInputError } from "./verify.js";
import { getReceipt, isValidReceiptId, rememberReceipt, saveReceipt, updateRemembered } from "./receipts.js";
import type { AuditReceipt, ClaimResult, SourceCheck, Verdict } from "./types.js";

export interface ServerOptions {
  /** Refuse to fetch loopback/private addresses. Turned on for the HTTP transport. */
  blockPrivateNetwork?: boolean;
  /** Fetch time budget per verify_claims / audit_report call. Default 45 s. */
  budgetMs?: number;
}

const DEFAULT_BUDGET_MS = 45_000;
/** At most this many results per page. */
export const PAGE_MAX_ITEMS = 40;
/** Text plus structuredContent of one response stays under about this many characters. */
export const PAGE_BUDGET_CHARS = 55_000;

const STATUS_MEANINGS =
  "Statuses: no_source = nothing cited; source_unavailable = the source could not be read (the reason says why: blocked, robots_disallowed, signal_disallowed, paywalled, empty, not_found, unsupported_type or error); " +
  "not_found = the source was read and none of the claim's figures appears anywhere on it, in any unit or scale (deterministic); " +
  "needs_judgment = at least one figure is on the page (or the claim has no figure): up to 3 passages are attached for you to judge. " +
  "supported, mismatch and unsupported come only from judgments you record with record_judgments. Verdicts describe what the cited source shows, not whether a claim is true.";

const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;

// ---------------------------------------------------------------------------
// Rendering

function clip(s: string, n: number): string {
  const one = s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

export function describeCheck(c: SourceCheck): string {
  const lines = [`${c.status.toUpperCase()}: ${c.reason}`, `URL: ${c.url}${c.finalUrl && c.finalUrl !== c.url ? ` (final: ${c.finalUrl})` : ""}`];
  if (c.kind) lines.push(`Kind: ${c.kind}${c.contentType ? ` (${c.contentType})` : ""}${c.textLength !== undefined ? `, ${c.textLength} chars` : ""}`);
  if (c.robots?.matchedRule) lines.push(`robots.txt matched rule: ${c.robots.matchedRule}`);
  if (c.contentSignal) lines.push(`Content-Signal: ${Object.entries(c.contentSignal).map(([k, v]) => `${k}=${v}`).join(", ")}`);
  if (c.licenseUrl) lines.push(`Licence pointer: ${c.licenseUrl}`);
  if (c.officialAlternative) lines.push(`Official alternative: ${c.officialAlternative}`);
  return lines.join("\n");
}

const ORDER: Verdict[] = ["mismatch", "unsupported", "needs_judgment", "not_found", "source_unavailable", "no_source", "supported"];
const LABEL: Record<Verdict, string> = {
  mismatch: "MISMATCH (agent)", unsupported: "UNSUPPORTED (agent)", supported: "SUPPORTED (agent)", needs_judgment: "NEEDS JUDGMENT",
  not_found: "NOT FOUND", source_unavailable: "SOURCE UNAVAILABLE", no_source: "NO SOURCE",
};

/** Results in display order: judged problems, then packets to judge, then flags, then supported. */
export function orderResults(results: ClaimResult[]): ClaimResult[] {
  return results.map((r, i) => ({ r, i }))
    .sort((a, b) => ORDER.indexOf(a.r.verdict) - ORDER.indexOf(b.r.verdict) || a.i - b.i)
    .map((x) => x.r);
}

export function summaryLine(receipt: AuditReceipt): string {
  const s = receipt.summary;
  return `Receipt ${receipt.receiptId}: ${s.total} claim(s). Need judgment: ${s.needsJudgment}. Not found on the page: ${s.notFound}. ` +
    `Source unavailable: ${s.unavailable}. No source: ${s.noSource}. Judged: ${s.supported} supported, ${s.mismatch} mismatch, ${s.unsupported} unsupported.`;
}

function itemText(r: ClaimResult, n: number): string {
  const id = r.claim.id ?? `#${n}`;
  const head = `[${id}] ${LABEL[r.verdict]}: "${clip(r.claim.text, 300)}"`;
  const url = r.source?.suppliedByCaller ? "caller-supplied text" : r.source?.finalUrl ?? r.source?.url ?? r.claim.sourceUrl ?? "";
  switch (r.verdict) {
    case "needs_judgment": {
      const lines = [head];
      if (r.figures.length) lines.push(`  Figures: ${r.figures.map((f) => `${f.raw} (${f.onPage ? "on page" : "not on page"})`).join("; ")}`);
      else lines.push("  Figures: none in the claim; passages are the best keyword matches");
      lines.push(`  Source: ${r.source?.title ? `${clip(r.source.title, 120)} — ` : ""}${url}`);
      if (!r.passages.length) lines.push("  (no passages)");
      r.passages.forEach((p, i) => {
        lines.push(`  Passage ${i + 1} (${p.location}):`);
        lines.push(...p.text.split("\n").map((l) => `  > ${l}`));
      });
      return lines.join("\n");
    }
    case "not_found":
      return `${head} — ${r.reason} — ${url}`;
    case "source_unavailable":
      return `${head} — ${r.source?.status ?? "unavailable"}: ${r.source?.reason ?? r.reason}${r.source?.officialAlternative ? ` (official alternative: ${r.source.officialAlternative})` : ""}`;
    case "no_source":
      return head;
    default:
      return `${head} — ${r.judgment?.reason ?? r.reason} — ${url}`;
  }
}

function itemData(r: ClaimResult): Record<string, unknown> {
  return {
    claimId: r.claim.id,
    verdict: r.verdict,
    claim: r.claim.text,
    ...(r.claim.sourceUrl ? { sourceUrl: r.claim.sourceUrl } : {}),
    reason: r.reason,
    figures: r.figures,
    ...(r.passages.length ? { passages: r.passages.map((p) => ({ text: p.text, location: p.location })) } : {}),
    ...(r.judgment ? { judgment: r.judgment } : {}),
    ...(r.source ? { sourceStatus: r.source.status, sourceTitle: r.source.title } : {}),
  };
}

function encodeCursor(receiptId: string, offset: number): string {
  return Buffer.from(JSON.stringify({ r: receiptId, o: offset })).toString("base64url");
}

export function decodeCursor(cursor: string): { receiptId: string; offset: number } | undefined {
  try {
    const o = JSON.parse(Buffer.from(cursor.trim(), "base64url").toString("utf8"));
    if (typeof o?.r === "string" && isValidReceiptId(o.r) && Number.isInteger(o.o) && o.o >= 0) return { receiptId: o.r, offset: o.o };
  } catch { /* fall through */ }
  return undefined;
}

export interface PageOptions {
  /** Tool to name in the "more results" hint. */
  tool: string;
  /** False when the receipt came from disk: passages are stored quotes. */
  fullPassages: boolean;
}

/**
 * One page of a receipt: a short summary, the rubric and instructions (first page, when there is
 * anything to judge), then compact items. Text plus structuredContent stay under PAGE_BUDGET_CHARS.
 */
export function renderPage(receipt: AuditReceipt, offset: number, opts: PageOptions): { text: string; structured: Record<string, unknown> } {
  const ordered = orderResults(receipt.results);
  const toJudge = receipt.summary.needsJudgment;
  const head: string[] = [summaryLine(receipt)];
  let rubric: string | undefined;
  if (toJudge > 0 && offset === 0) {
    rubric = JUDGING_RUBRIC;
    head.push("",
      `To finish: judge each NEEDS JUDGMENT packet against the rubric below, using only its passages. Then call record_judgments with receiptId "${receipt.receiptId}" ` +
      "and one {claimId, verdict, reason} per packet (verdict: supported, mismatch or unsupported; reason: one short sentence).",
      "", "RUBRIC", JUDGING_RUBRIC);
  } else if (toJudge > 0) {
    head.push(`Judge the NEEDS JUDGMENT packets with the rubric from the first page (or from get_receipt without a cursor), then call record_judgments with receiptId "${receipt.receiptId}".`);
  }
  if (!opts.fullPassages && toJudge > 0) {
    head.push("Note: full passages are kept in memory for one hour only; these are the stored quotes (at most 300 characters each).");
  }
  const headText = head.join("\n");

  const items: Record<string, unknown>[] = [];
  const texts: string[] = [];
  const sources: Record<string, SourceCheck> = {};
  let used = headText.length + 1500; // summary and envelope in structuredContent
  let i = offset;
  for (; i < ordered.length && items.length < PAGE_MAX_ITEMS; i++) {
    const r = ordered[i];
    const t = itemText(r, i + 1);
    const d = itemData(r);
    const src = r.source && !r.source.suppliedByCaller && !sources[r.source.url] ? r.source : undefined;
    const cost = t.length + JSON.stringify(d).length + (src ? JSON.stringify(src).length : 0) + 4;
    if (items.length > 0 && used + cost > PAGE_BUDGET_CHARS) break;
    used += cost;
    texts.push(t);
    items.push(d);
    if (src) sources[src.url] = src;
  }
  const nextCursor = i < ordered.length ? encodeCursor(receipt.receiptId, i) : undefined;
  const pageLine = `Results ${ordered.length ? offset + 1 : 0}-${i} of ${ordered.length}.` +
    (nextCursor ? ` More: call ${opts.tool} again with cursor "${nextCursor}".` : "");
  const text = [headText, "", pageLine, "", texts.join("\n\n"), ...(nextCursor ? ["", `nextCursor: ${nextCursor}`] : [])].join("\n");
  return {
    text,
    structured: {
      receiptId: receipt.receiptId,
      summary: receipt.summary,
      page: { offset, returned: items.length, total: ordered.length },
      ...(nextCursor ? { nextCursor } : {}),
      ...(rubric ? { rubric } : {}),
      fullPassages: opts.fullPassages,
      items,
      sources,
    },
  };
}

function pageResult(receipt: AuditReceipt, offset: number, opts: PageOptions): CallToolResult {
  const { text, structured } = renderPage(receipt, offset, opts);
  return { content: [{ type: "text", text }], structuredContent: structured };
}

function errorResult(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function httpUrlProblem(url: string): string | undefined {
  let u: URL;
  try { u = new URL(url.trim()); } catch { return `"${clip(url, 200)}" is not a valid absolute URL`; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return `only http:// and https:// URLs are supported (got ${u.protocol})`;
  return undefined;
}

async function pageFromCursor(tool: string, cursor: string, expectReceipt?: string): Promise<CallToolResult> {
  const c = decodeCursor(cursor);
  if (!c) return errorResult(`${tool}: "${clip(cursor, 80)}" is not a valid cursor; pass nextCursor exactly as returned.`);
  if (expectReceipt && expectReceipt !== c.receiptId) return errorResult(`${tool}: the cursor belongs to receipt "${c.receiptId}", not "${expectReceipt}".`);
  const got = await getReceipt(c.receiptId);
  if (!got) return errorResult(`${tool}: no receipt with id "${c.receiptId}" exists on this server.`);
  if (c.offset >= got.receipt.results.length && got.receipt.results.length > 0) {
    return errorResult(`${tool}: the cursor is past the last result (${got.receipt.results.length} results).`);
  }
  return pageResult(got.receipt, c.offset, { tool, fullPassages: got.fullPassages });
}

// Serialise judgment writes per receipt.
const receiptLocks = new Map<string, Promise<unknown>>();
function withReceiptLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = receiptLocks.get(id) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  receiptLocks.set(id, next.catch(() => undefined).finally(() => { if (receiptLocks.get(id) === next) receiptLocks.delete(id); }));
  return next;
}

// ---------------------------------------------------------------------------
// Server

export function createServer(opts: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: "citereceipt", version: TOOL_VERSION });
  // Keep tool calls inside common MCP client timeouts (often 60 s).
  const fetchOpts = { blockPrivateNetwork: opts.blockPrivateNetwork, budgetMs: opts.budgetMs ?? DEFAULT_BUDGET_MS };

  server.registerTool("check_source", {
    title: "Check whether a source can be read",
    description:
      "Use this when you want to know whether a cited web page or PDF can be read by an honest bot before relying on it. " +
      "CiteReceipt fetches the URL once with its own User-Agent, obeys robots.txt and Content-Signal ai-input=no, and never works around a block. " +
      "Returns a status with plain-language evidence: ok (text extracted), blocked (HTTP 401/403/429/451 or a bot challenge), " +
      "robots_disallowed, signal_disallowed (not fetched), not_found (HTTP 404/410 or DNS failure), paywalled, empty (e.g. a JavaScript-only page), " +
      "unsupported_type or error; plus any licence pointer and a known official data route. It does not return the page text.",
    inputSchema: { url: z.string().min(1).max(4000).describe("Absolute http(s) URL of the page or PDF") },
    annotations: READ_ONLY,
  }, async ({ url }) => {
    const problem = httpUrlProblem(url);
    if (problem) return errorResult(`check_source: ${problem}.`);
    try {
      const { check } = await checkSource(url.trim(), { blockPrivateNetwork: opts.blockPrivateNetwork });
      return { content: [{ type: "text", text: describeCheck(check) }], structuredContent: { check } };
    } catch (err) {
      return errorResult(`check_source failed for ${clip(url, 200)}: ${(err as Error)?.message ?? err}`);
    }
  });

  server.registerTool("verify_claims", {
    title: "Check figures against their cited sources",
    description:
      "Use this when you have specific figures from a draft, each with the URL or text it cites, and need to check them against the cited source. " +
      "If you have already read the page within your own permissions, pass its text as sourceText: it is used as-is and nothing is fetched. " +
      "Otherwise each distinct sourceUrl is fetched once, honestly (robots.txt and Content-Signal are obeyed; blocks are reported, never bypassed). " +
      STATUS_MEANINGS + " " +
      "The response gives a judging rubric once, then a packet per needs_judgment claim: judge each packet against the rubric using only its passages, " +
      "then call record_judgments. Results are paged: pass nextCursor back as cursor (without claims) for the rest. Up to 100 claims per call.",
    inputSchema: {
      claims: z.array(z.object({
        id: z.string().max(64).optional().describe("Your id for the claim; assigned (c1, c2, ...) when missing"),
        text: z.string().min(1).max(4000).describe("The sentence, bullet or table row making the claim, including the figure"),
        sourceUrl: z.string().max(4000).optional().describe("URL the claim cites"),
        sourceText: z.string().max(5_000_000).optional().describe("Text of the cited source, if you already have it; used instead of fetching"),
        keywords: z.array(z.string().max(200)).max(20).optional().describe("Context terms the source should mention near the figure"),
      })).min(1).max(100).optional().describe("Claims to check (1-100). Omit when passing cursor."),
      cursor: z.string().max(500).optional().describe("nextCursor from an earlier response, to get the next page"),
    },
    annotations: READ_ONLY,
  }, async ({ claims, cursor }) => {
    if (!!claims === !!cursor) return errorResult(`verify_claims: provide exactly one of "claims" or "cursor" (got ${claims ? "both" : "neither"}).`);
    if (cursor) return pageFromCursor("verify_claims", cursor);
    try {
      const results = await verifyClaims(claims!, fetchOpts);
      const receipt = buildReceipt(results, { kind: "claims", hash: sha256(JSON.stringify(claims)) });
      rememberReceipt(receipt);
      await saveReceipt(receipt);
      return pageResult(receipt, 0, { tool: "verify_claims", fullPassages: true });
    } catch (err) {
      return errorResult(`verify_claims failed: ${(err as Error)?.message ?? err}`);
    }
  });

  server.registerTool("audit_report", {
    title: "Audit every figure in a report",
    description:
      "Use this when you want a whole Markdown draft, or a report published at a URL, checked figure by figure. " +
      "CiteReceipt finds each figure, ties it to the link cited in the same sentence, bullet or table row, reads each cited source once " +
      "(honestly: robots.txt and Content-Signal are obeyed; blocks are reported, never bypassed), and returns a status per claim with a receipt id. " +
      STATUS_MEANINGS + " " +
      "The response gives a judging rubric once, then a packet per needs_judgment claim: judge each packet against the rubric using only its passages, " +
      "then call record_judgments. Results are paged: pass nextCursor back as cursor (alone) for the rest. Provide exactly one of markdown, url or cursor.",
    inputSchema: {
      markdown: z.string().max(2_000_000).optional().describe("The Markdown text of the report"),
      url: z.string().max(4000).optional().describe("URL of a Markdown or HTML report to audit"),
      cursor: z.string().max(500).optional().describe("nextCursor from an earlier response, to get the next page"),
    },
    annotations: READ_ONLY,
  }, async ({ markdown, url, cursor }) => {
    const hasMd = typeof markdown === "string" && markdown.trim().length > 0;
    const hasUrl = typeof url === "string" && url.trim().length > 0;
    const hasCursor = typeof cursor === "string" && cursor.trim().length > 0;
    const n = [hasMd, hasUrl, hasCursor].filter(Boolean).length;
    if (n !== 1) {
      return errorResult(`audit_report: provide exactly one of "markdown", "url" or "cursor" (got ${n === 0 ? "none" : [hasMd && "markdown", hasUrl && "url", hasCursor && "cursor"].filter(Boolean).join(" and ")}).`);
    }
    if (hasCursor) return pageFromCursor("audit_report", cursor!);
    if (hasUrl) {
      const problem = httpUrlProblem(url!);
      if (problem) return errorResult(`audit_report: url: ${problem}.`);
    }
    try {
      const receipt = await auditReport(hasUrl ? url!.trim() : markdown!, { ...fetchOpts, inputIsUrl: hasUrl, save: true });
      if (receipt.summary.total === 0) {
        return {
          content: [{ type: "text", text: `No figures found to check in the ${hasUrl ? "report at the URL" : "Markdown"}. Receipt: ${receipt.receiptId}` }],
          structuredContent: { receiptId: receipt.receiptId, summary: receipt.summary, page: { offset: 0, returned: 0, total: 0 }, items: [], sources: {} },
        };
      }
      return pageResult(receipt, 0, { tool: "audit_report", fullPassages: true });
    } catch (err) {
      if (err instanceof AuditInputError) return errorResult(`audit_report: ${err.message}`);
      return errorResult(`audit_report failed: ${(err as Error)?.message ?? err}`);
    }
  });

  server.registerTool("get_receipt", {
    title: "Look up a stored receipt",
    description:
      "Use this when you need the result of an earlier verify_claims or audit_report call again, by its receipt id: the summary, " +
      "recorded judgments and the packets still waiting for judgment. Paged like those tools (pass nextCursor as cursor). " +
      "For one hour after the check, packets carry full passages (up to 700 characters); after that only the stored quotes " +
      "(up to 300 characters each) remain, because receipts never keep full source text. " + STATUS_MEANINGS,
    inputSchema: {
      receiptId: z.string().min(1).max(100).describe("Receipt id, e.g. rcpt_AbC123..."),
      cursor: z.string().max(500).optional().describe("nextCursor from an earlier response, to get the next page"),
    },
    annotations: READ_ONLY,
  }, async ({ receiptId, cursor }) => {
    const id = receiptId.trim();
    if (!isValidReceiptId(id)) return errorResult(`get_receipt: "${clip(id, 80)}" is not a valid receipt id (expected 8-64 letters, digits, "_" or "-").`);
    if (cursor) return pageFromCursor("get_receipt", cursor, id);
    try {
      const got = await getReceipt(id);
      if (!got) return errorResult(`get_receipt: no receipt with id "${id}" exists on this server.`);
      return pageResult(got.receipt, 0, { tool: "get_receipt", fullPassages: got.fullPassages });
    } catch (err) {
      return errorResult(`get_receipt failed: ${(err as Error)?.message ?? err}`);
    }
  });

  server.registerTool("record_judgments", {
    title: "Record your judgments on evidence packets",
    description:
      "Use this when you have judged needs_judgment packets from verify_claims, audit_report or get_receipt against the rubric, using only their passages. " +
      "Records each {claimId, verdict, reason} on the receipt, where verdict is supported, mismatch or unsupported as the rubric defines them. " +
      "Recording the same judgment again changes nothing; a different verdict replaces the earlier one. Claims that are not_found, " +
      "source_unavailable or no_source cannot be judged. Returns the final counts: supported, mismatch, unsupported, not_found, " +
      "source_unavailable, no_source and still unjudged.",
    inputSchema: {
      receiptId: z.string().min(1).max(100).describe("Receipt id from verify_claims or audit_report"),
      judgments: z.array(z.object({
        claimId: z.string().min(1).max(64).describe("The packet's claim id, e.g. c12"),
        verdict: z.enum(["supported", "mismatch", "unsupported"]).describe("Your verdict under the rubric"),
        reason: z.string().min(1).max(1000).describe("One short sentence citing what the passages say"),
      })).min(1).max(200).describe("Judgments (1-200 per call)"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ receiptId, judgments }) => {
    const id = receiptId.trim();
    if (!isValidReceiptId(id)) return errorResult(`record_judgments: "${clip(id, 80)}" is not a valid receipt id (expected 8-64 letters, digits, "_" or "-").`);
    try {
      return await withReceiptLock(id, async (): Promise<CallToolResult> => {
        const got = await getReceipt(id);
        if (!got) return errorResult(`record_judgments: no receipt with id "${id}" exists on this server.`);
        const out = applyJudgments(got.receipt, judgments);
        if (!out.applied.length) {
          return errorResult(`record_judgments: no judgment was recorded.\n${out.rejected.map((r) => `- ${r.claimId}: ${r.error}`).join("\n")}`);
        }
        await saveReceipt(out.receipt);
        updateRemembered(out.receipt);
        const s = out.receipt.summary;
        const unjudged = out.receipt.results.filter((r) => r.verdict === "needs_judgment").map((r) => r.claim.id!);
        const final = {
          supported: s.supported, mismatch: s.mismatch, unsupported: s.unsupported, not_found: s.notFound,
          source_unavailable: s.unavailable, no_source: s.noSource, still_unjudged: s.needsJudgment, total: s.total,
        };
        const lines = [
          `Recorded ${out.applied.length} judgment(s) on receipt ${id}.`,
          ...(out.rejected.length ? [`Rejected ${out.rejected.length}:`, ...out.rejected.map((r) => `- ${r.claimId}: ${r.error}`)] : []),
          `Final: ${final.supported} supported, ${final.mismatch} mismatch, ${final.unsupported} unsupported, ${final.not_found} not found, ` +
            `${final.source_unavailable} source unavailable, ${final.no_source} no source, ${final.still_unjudged} still unjudged (of ${final.total}).`,
          ...(unjudged.length ? [`Still unjudged: ${unjudged.slice(0, 50).join(", ")}${unjudged.length > 50 ? ", …" : ""}`] : []),
        ];
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: { receiptId: id, applied: out.applied, rejected: out.rejected, final, stillUnjudged: unjudged },
        };
      });
    } catch (err) {
      return errorResult(`record_judgments failed: ${(err as Error)?.message ?? err}`);
    }
  });

  return server;
}

export async function startStdio(opts: ServerOptions = {}): Promise<void> {
  const server = createServer(opts);
  await server.connect(new StdioServerTransport());
  console.error(`citereceipt MCP server ${TOOL_VERSION} running on stdio`);
}

export interface HttpOptions extends ServerOptions {
  port: number;
  host?: string;
}

/** Stateless Streamable HTTP transport at POST /mcp. Private-network fetches are refused by default. */
export async function startHttp(opts: HttpOptions): Promise<HttpServer> {
  const host = opts.host ?? "127.0.0.1";
  const serverOpts: ServerOptions = { blockPrivateNetwork: opts.blockPrivateNetwork ?? true };
  const local = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const http = createHttpServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path !== "/mcp") {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found. The MCP endpoint is POST /mcp.\n");
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST", "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed: this stateless server only accepts POST /mcp." },
      }));
      return;
    }
    const server = createServer(serverOpts);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      ...(local ? { enableDnsRebindingProtection: true, allowedHosts: [`127.0.0.1:${opts.port}`, `localhost:${opts.port}`, `[::1]:${opts.port}`] } : {}),
    });
    res.on("close", () => { void transport.close(); void server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      console.error("MCP HTTP request failed:", err);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal server error" },
        }));
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(opts.port, host, () => resolve());
  });
  console.error(`citereceipt MCP server ${TOOL_VERSION} listening on http://${host.includes(":") ? `[${host}]` : host}:${opts.port}/mcp`);
  return http;
}

/** Parse `[--http] [--port N] [--host H]` and start the matching transport. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const http = argv.includes("--http");
  const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error("Usage: citereceipt-mcp [--http --port N [--host 127.0.0.1]]\nWith no flags the server speaks MCP over stdio.");
    return;
  }
  if (http) {
    const port = Number(flag("--port") ?? 3000);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port must be an integer from 0 to 65535 (got ${flag("--port")})`);
    await startHttp({ port, host: flag("--host") });
  } else {
    await startStdio();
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
  main().catch((err) => {
    console.error(`citereceipt-mcp: ${(err as Error)?.message ?? err}`);
    process.exit(1);
  });
}
