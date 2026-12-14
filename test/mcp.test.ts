import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const filler = "Analysts noted that growth was driven by new customers in Europe and North America. ";
const ARTICLE = `<!doctype html><html><head><title>Acme results</title></head><body>
<article><h1>Acme results</h1><p>Acme revenue was $4.6 million in fiscal 2024.</p><p>${filler.repeat(4)}</p></article></body></html>`;

// A data page with a table: 30 regions. The report below cites it 48 times, so results span two pages.
const DATA = `<!doctype html><html><head><title>Units by region</title></head><body><h1>Units by region, 2024</h1>
<table><tr><th>Region</th><th>Units</th></tr>${Array.from({ length: 30 }, (_, i) => `<tr><td>Region ${i + 1}</td><td>${(10_000 + (i + 1) * 137).toLocaleString("en-US")}</td></tr>`).join("")}</table></body></html>`;
const units = (n: number) => (10_000 + n * 137).toLocaleString("en-US");

let fixture: Server;
let base: string;
const hits: string[] = [];
let home: string;
let client: Client;

type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }>; structuredContent?: any };

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  try {
    return (await client.callTool({ name, arguments: args })) as ToolResult;
  } catch (err) {
    // Some SDK versions surface input validation failures as protocol errors rather than tool errors.
    return { isError: true, content: [{ type: "text", text: String((err as Error).message) }] };
  }
}

const textOf = (r: ToolResult) => r.content.map((c) => c.text ?? "").join("\n");

before(async () => {
  fixture = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    hits.push(path);
    if (path === "/robots.txt") res.writeHead(200, { "content-type": "text/plain" }).end("User-agent: *\nDisallow: /private/\n");
    else if (path === "/article") res.writeHead(200, { "content-type": "text/html" }).end(ARTICLE);
    else if (path === "/data") res.writeHead(200, { "content-type": "text/html" }).end(DATA);
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => fixture.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;

  home = await mkdtemp(join(tmpdir(), "sp-mcp-"));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.CITERECEIPT_HOME = home;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", join(root, "src", "mcp.ts")],
    cwd: root,
    env,
    stderr: "pipe",
  });
  client = new Client({ name: "citereceipt-test", version: "0.0.0" });
  await client.connect(transport);
});

after(async () => {
  await client?.close();
  fixture.closeAllConnections();
  await new Promise((r) => fixture.close(r));
  await rm(home, { recursive: true, force: true });
});

describe("MCP server over stdio", () => {
  test("lists the tools with honest descriptions and annotations", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["audit_report", "check_source", "get_receipt", "record_judgments", "verify_claims"]);
    for (const t of tools) {
      assert.ok(t.title, `${t.name} has a title`);
      assert.match(t.description ?? "", /^Use this when/, `${t.name} description`);
      assert.doesNotMatch(t.description ?? "", /\b(always|proactively|automatically|before (?:every|any) (?:answer|response))\b/i);
      if (t.name === "record_judgments") continue;
      assert.equal(t.annotations?.readOnlyHint, true, `${t.name} readOnlyHint`);
      assert.equal(t.annotations?.openWorldHint, true, `${t.name} openWorldHint`);
    }
    const record = tools.find((t) => t.name === "record_judgments")!;
    assert.deepEqual(
      { ro: record.annotations?.readOnlyHint, d: record.annotations?.destructiveHint, i: record.annotations?.idempotentHint, o: record.annotations?.openWorldHint },
      { ro: false, d: false, i: true, o: false },
    );
    const verify = tools.find((t) => t.name === "verify_claims")!;
    assert.match(verify.description!, /sourceText/);
    assert.match(verify.description!, /judge each packet against the rubric using only its passages/);
    assert.match(verify.description!, /record_judgments/);
    assert.equal((verify.inputSchema.properties as any).claims.maxItems, 100);
    assert.ok((tools.find((t) => t.name === "get_receipt")!.inputSchema.properties as any).cursor);
  });

  test("check_source against the local fixture", async () => {
    const ok = await call("check_source", { url: `${base}/article` });
    assert.ok(!ok.isError, textOf(ok));
    assert.equal(ok.structuredContent.check.status, "ok");
    assert.match(textOf(ok), /^OK: Read \d+ characters of HTML/);

    const disallowed = await call("check_source", { url: `${base}/private/x` });
    assert.equal(disallowed.structuredContent.check.status, "robots_disallowed");
    assert.ok(!hits.includes("/private/x"));

    const bad = await call("check_source", { url: "ftp://example.com/file" });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /only http:\/\/ and https:\/\/ URLs/);
  });

  test("verify_claims without sources, then get_receipt round trip", async () => {
    const r = await call("verify_claims", { claims: [{ text: "Acme has 900 employees." }, { text: "Bad link 5", sourceUrl: "not a url" }] });
    assert.ok(!r.isError, textOf(r));
    const { items, receiptId } = r.structuredContent;
    const byId = Object.fromEntries(items.map((i: any) => [i.claimId, i]));
    assert.equal(byId.c1.verdict, "no_source");
    assert.equal(byId.c2.verdict, "source_unavailable");
    assert.match(byId.c2.reason, /Not a valid URL/);
    assert.equal(r.structuredContent.rubric, undefined, "no rubric when nothing needs judgment");
    const receipt = await call("get_receipt", { receiptId });
    assert.ok(!receipt.isError, textOf(receipt));
    assert.equal(receipt.structuredContent.receiptId, receiptId);
    assert.equal(receipt.structuredContent.summary.noSource, 1);
  });

  test("verify_claims with caller-supplied sourceText fetches nothing and returns packets", async () => {
    const before = hits.length;
    const sourceText = "Acme Corp annual results. Acme revenue was $4.6 million in fiscal 2024, up from $3.9 million in fiscal 2023. " +
      "The company opened offices in three new cities during the year and expanded its product line considerably. ".repeat(4) +
      "Closing note: the board approved a dividend policy review scheduled for the following spring.";
    const r = await call("verify_claims", {
      claims: [
        { id: "rev", text: "Acme revenue was $4.6 million in fiscal 2024.", sourceText, sourceUrl: `${base}/never` },
        { id: "bad", text: "Acme revenue was $7.2 million in fiscal 2024.", sourceText },
        { id: "emp", text: "Acme has 900 employees." },
      ],
    });
    assert.ok(!r.isError, textOf(r));
    assert.equal(hits.length, before, "no HTTP requests for caller-supplied text");
    const { items, receiptId, summary, rubric } = r.structuredContent;
    const byId = Object.fromEntries(items.map((i: any) => [i.claimId, i]));
    assert.equal(byId.rev.verdict, "needs_judgment");
    assert.deepEqual(byId.rev.figures, [{ raw: "$4.6 million", onPage: true }]);
    assert.match(byId.rev.passages[0].text, /\$4\.6 million in fiscal 2024/);
    assert.equal(byId.bad.verdict, "not_found");
    assert.equal(byId.emp.verdict, "no_source");
    assert.deepEqual([summary.total, summary.needsJudgment, summary.notFound, summary.supported], [3, 1, 1, 0]);
    assert.match(rubric, /Be strict/);
    const text = textOf(r);
    assert.match(text, /RUBRIC/);
    assert.match(text, /\[rev\] NEEDS JUDGMENT/);
    assert.ok(text.indexOf("[rev] NEEDS JUDGMENT") < text.indexOf("[bad] NOT FOUND"), "packets come before flags");
    assert.ok(!JSON.stringify(r.structuredContent).includes(sourceText), "source text is not echoed back");

    const receipt = await call("get_receipt", { receiptId });
    const stored = JSON.stringify(receipt.structuredContent);
    assert.ok(!stored.includes(sourceText), "receipt holds no full source text");
    assert.ok(!stored.includes("Closing note: the board approved"), "receipt holds nothing beyond the passages");
  });

  test("audit_report, page with cursor, record_judgments, then get_receipt shows the judgments", async () => {
    const lines = ["# Units report", ""];
    for (let n = 1; n <= 40; n++) lines.push(`- Region ${n} shipped ${units(n)} units in 2024 [data](${base}/data).`); // 1-30 on page, 31-40 not
    for (let n = 41; n <= 48; n++) lines.push(`- Region ${n} shipped ${units(n)} units in 2024.`);                     // no source
    const dataHitsBefore = hits.filter((h) => h === "/data").length;
    const first = await call("audit_report", { markdown: lines.join("\n") });
    assert.ok(!first.isError, textOf(first));
    assert.equal(hits.filter((h) => h === "/data").length - dataHitsBefore, 1, "the cited page is fetched once");
    const sc = first.structuredContent;
    assert.deepEqual([sc.summary.total, sc.summary.needsJudgment, sc.summary.notFound, sc.summary.noSource], [48, 30, 10, 8]);
    assert.equal(sc.page.offset, 0);
    assert.equal(sc.page.total, 48);
    assert.ok(sc.page.returned >= 20 && sc.page.returned <= 40, `first page has ${sc.page.returned} items`);
    assert.ok(sc.nextCursor);
    assert.match(sc.rubric, /mismatch/);
    const firstText = textOf(first);
    assert.equal(firstText.split("RUBRIC").length - 1, 1, "the rubric appears once");
    assert.ok(firstText.length + JSON.stringify(sc).length < 60_000);
    // Packets carry the table header with the row.
    const packet = sc.items.find((i: any) => i.verdict === "needs_judgment");
    assert.match(packet.passages[0].text, /Region \| Units/);
    assert.equal(sc.sources[`${base}/data`].title, "Units by region");

    // Page through the rest with the cursor.
    const all = [...sc.items];
    let cursor: string | undefined = sc.nextCursor;
    let pages = 1;
    while (cursor) {
      const next = await call("audit_report", { cursor });
      assert.ok(!next.isError, textOf(next));
      const scn = next.structuredContent;
      assert.equal(scn.page.offset, all.length);
      assert.ok(scn.page.returned >= 1 && scn.page.returned <= 40);
      assert.equal(scn.rubric, undefined);
      assert.doesNotMatch(textOf(next), /RUBRIC/);
      assert.ok(textOf(next).length + JSON.stringify(scn).length < 60_000);
      all.push(...scn.items);
      cursor = scn.nextCursor;
      assert.ok(++pages < 10);
    }
    assert.ok(pages >= 2);
    assert.equal(all.length, 48);
    assert.equal(new Set(all.map((i: any) => i.claimId)).size, 48, "pages do not overlap");
    assert.ok(all.every((i: any) => (i.passages ?? []).length <= 3 && (i.passages ?? []).every((p: any) => p.text.length <= 700)));

    const toJudge = all.filter((i: any) => i.verdict === "needs_judgment").map((i: any) => i.claimId);
    const notFound = all.find((i: any) => i.verdict === "not_found").claimId;
    assert.equal(toJudge.length, 30);
    const judgments = toJudge.map((claimId: string, k: number) => ({
      claimId, verdict: k === 0 ? "mismatch" : "supported", reason: k === 0 ? "The row is for another region." : "The table row gives this figure for 2024.",
    }));
    const rec = await call("record_judgments", { receiptId: sc.receiptId, judgments: [...judgments.slice(0, 29), { claimId: notFound, verdict: "supported", reason: "x" }] });
    assert.ok(!rec.isError, textOf(rec));
    assert.equal(rec.structuredContent.applied.length, 29);
    assert.deepEqual(rec.structuredContent.rejected.map((r: any) => r.claimId), [notFound]);
    assert.deepEqual(rec.structuredContent.final, {
      supported: 28, mismatch: 1, unsupported: 0, not_found: 10, source_unavailable: 0, no_source: 8, still_unjudged: 1, total: 48,
    });
    assert.deepEqual(rec.structuredContent.stillUnjudged, [toJudge[29]]);
    assert.match(textOf(rec), /1 still unjudged/);

    // Recording the same judgment again is a no-op; recording the last one finishes the receipt.
    const again = await call("record_judgments", { receiptId: sc.receiptId, judgments: judgments.slice(29).concat(judgments.slice(0, 1)) });
    assert.ok(!again.isError, textOf(again));
    assert.equal(again.structuredContent.final.still_unjudged, 0);
    assert.equal(again.structuredContent.final.supported, 29);

    const got = await call("get_receipt", { receiptId: sc.receiptId });
    assert.ok(!got.isError, textOf(got));
    const g = got.structuredContent;
    assert.deepEqual([g.summary.supported, g.summary.mismatch, g.summary.needsJudgment], [29, 1, 0]);
    assert.equal(g.rubric, undefined, "nothing left to judge");
    const gotText = textOf(got);
    assert.match(gotText, /MISMATCH \(agent\)/);
    assert.match(gotText, /The row is for another region/);
    const gotItems = [...g.items];
    let gc: string | undefined = g.nextCursor;
    assert.ok(gc, "get_receipt pages too");
    while (gc) {
      const gotNext = await call("get_receipt", { receiptId: sc.receiptId, cursor: gc });
      assert.ok(!gotNext.isError, textOf(gotNext));
      gotItems.push(...gotNext.structuredContent.items);
      gc = gotNext.structuredContent.nextCursor;
    }
    assert.equal(gotItems.length, 48);
    const judged = gotItems.filter((i: any) => i.judgment);
    assert.equal(judged.length, 30);
    const mismatch = judged.find((i: any) => i.verdict === "mismatch");
    assert.equal(mismatch.claimId, toJudge[0]);
    assert.equal(mismatch.judgment.by, "agent");
    assert.match(mismatch.judgment.at, /^\d{4}-\d\d-\d\dT/);

    // The receipt on disk has the judgments too.
    const { readFile } = await import("node:fs/promises");
    const disk = JSON.parse(await readFile(join(home, "receipts", `${sc.receiptId}.json`), "utf8"));
    assert.equal(disk.summary.supported, 29);
    assert.ok(disk.results.every((r: any) => r.passages.every((p: any) => p.text.length <= 300)));

    // A cursor from another receipt is refused.
    const wrong = await call("get_receipt", { receiptId: "rcpt_someOtherReceipt", cursor: g.nextCursor });
    assert.equal(wrong.isError, true);
    assert.match(textOf(wrong), /belongs to receipt/);
  });

  test("specific errors", async () => {
    const neither = await call("audit_report", {});
    assert.equal(neither.isError, true);
    assert.match(textOf(neither), /exactly one of "markdown", "url" or "cursor" \(got none\)/);
    const both = await call("audit_report", { markdown: "x 1", url: `${base}/article` });
    assert.match(textOf(both), /got markdown and url/);
    const badCursor = await call("audit_report", { cursor: "nonsense" });
    assert.equal(badCursor.isError, true);
    assert.match(textOf(badCursor), /not a valid cursor/);
    const missing = await call("get_receipt", { receiptId: "rcpt_doesNotExist1" });
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /no receipt with id/);
    const badId = await call("get_receipt", { receiptId: "../../etc/passwd" });
    assert.equal(badId.isError, true);
    assert.match(textOf(badId), /not a valid receipt id/);
    const tooMany = await call("verify_claims", { claims: Array.from({ length: 101 }, (_, i) => ({ text: `claim ${i}` })) });
    assert.equal(tooMany.isError, true);
    const noRecord = await call("record_judgments", { receiptId: "rcpt_doesNotExist1", judgments: [{ claimId: "c1", verdict: "supported", reason: "r" }] });
    assert.equal(noRecord.isError, true);
    const badVerdict = await call("record_judgments", { receiptId: "rcpt_doesNotExist1", judgments: [{ claimId: "c1", verdict: "true", reason: "r" }] });
    assert.equal(badVerdict.isError, true);
  });
});
