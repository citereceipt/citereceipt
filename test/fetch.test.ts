import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { checkSource, htmlToText, htmlToMarkdown, officialAlternativeFor, parseContentSignal, RobotsCache, sha256, USER_AGENT } from "../src/fetch.ts";
import { verifyClaims, auditReport } from "../src/verify.ts";
import { loadReceipt } from "../src/receipts.ts";
import type { Claim } from "../src/types.ts";

// ---------------------------------------------------------------------------
// Fixtures

export function makePdf(pages: string[][]): Buffer {
  const objs: string[] = [];
  const pageIds: number[] = [];
  objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  pages.forEach((lines, i) => {
    const pid = 4 + i * 2;
    const cid = pid + 1;
    pageIds.push(pid);
    const esc = (s: string) => s.replace(/[\\()]/g, (c) => "\\" + c);
    const content = "BT /F1 12 Tf 72 720 Td 16 TL " + lines.map((l) => `(${esc(l)}) Tj T*`).join(" ") + " ET";
    objs[pid] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${cid} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`;
    objs[cid] = `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`;
  });
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map((p) => `${p} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = Buffer.byteLength(out, "latin1");
    out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n` + offsets.slice(1).map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("");
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const filler = "The company published its annual figures this week, with commentary from the finance team about the drivers of growth. ";

export const ARTICLE_HTML = `<!doctype html><html><head><title>Acme results 2024</title>
<style>.x{color:red}</style><script>var SCRIPTTEXT = 1;</script></head>
<body><nav>NAVTEXT Home | About</nav>
<article><h1>Acme posts record year</h1>
<p>Revenue was $4.6 million in fiscal 2024, up from $3.9 million a year earlier.</p>
<p>${filler.repeat(3)}</p>
<table><tr><th>Year</th><th>Users</th></tr><tr><td>2024</td><td>12,500</td></tr></table>
</article>
<footer>FOOTERTEXT Copyright</footer></body></html>`;

const CHALLENGE_HTML = `<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title>
<meta http-equiv="refresh" content="390"></head><body><div class="main-wrapper"><noscript>Enable JavaScript and cookies to continue</noscript>
<script>(function(){window._cf_chl_opt={cvId: '3',cZone: 'example.com'};})();</script></div></body></html>`;

const SHELL_HTML = `<!doctype html><html><head><title>App</title><script src="/static/app.js"></script>
<script>window.__INITIAL_STATE__ = {"revenue": "4.6M"}</script></head><body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript></body></html>`;

const PAYWALL_HTML = `<!doctype html><html><head><title>Big story</title></head><body>
<article><h1>Big story</h1><p>Revenue at the firm rose sharply last year, according to filings seen by us.</p>
<div class="paywall"><p>Subscribe to continue reading.</p><p>Already a subscriber? Sign in.</p></div></article></body></html>`;

const REPORT_HTML = `<!doctype html><html><head><title>Report</title></head><body>
<nav><a href="/">Home</a></nav>
<h1>Market report</h1>
<p>Acme revenue was $4.6 million in 2024 (<a href="/article">Acme</a>).</p>
<ul><li>Users reached 12,500 <a href="data.csv#t">source</a></li></ul>
</body></html>`;

interface Fixture { server: Server; base: string; hits: string[]; times: Array<{ path: string; start: number; end?: number }> }

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

async function startFixture(robots: Handler | string | null, routes: Record<string, Handler>): Promise<Fixture> {
  const hits: string[] = [];
  const times: Fixture["times"] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    hits.push(path);
    const t: Fixture["times"][number] = { path, start: Date.now() };
    times.push(t);
    res.on("finish", () => { t.end = Date.now(); });
    assert.equal(req.headers["user-agent"], USER_AGENT, "every request must carry the honest User-Agent");
    if (path === "/robots.txt") {
      if (robots === null) { res.writeHead(404).end("not found"); return; }
      if (typeof robots === "string") { res.writeHead(200, { "content-type": "text/plain" }).end(robots); return; }
      robots(req, res);
      return;
    }
    const h = routes[path];
    if (h) h(req, res);
    else res.writeHead(404, { "content-type": "text/html" }).end("<h1>Not found</h1>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}`, hits, times };
}

const html = (body: string, status = 200, headers: Record<string, string> = {}): Handler => (_req, res) => {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }).end(body);
};

let A: Fixture; // main fixture
let B: Fixture; // robots names CiteReceipt and sets ai-input=no
let C: Fixture; // robots.txt returns 500
let D: Fixture; // no robots.txt (404)
const pdf = makePdf([["Annual report 2024", "Revenue was $4.6 million in fiscal 2024."], ["Page two: headcount grew to 120 employees."]]);

before(async () => {
  A = await startFixture(
    "User-agent: *\nDisallow: /private/\nContent-Signal: search=yes, ai-train=no\nLicense: https://example.org/rsl.xml\n",
    {
      "/article": html(ARTICLE_HTML),
      "/private/report": html(ARTICLE_HTML),
      "/forbidden": (_q, res) => res.writeHead(403, { "content-type": "text/plain" }).end("Forbidden"),
      "/challenge": html(CHALLENGE_HTML, 403, { server: "cloudflare", "cf-mitigated": "challenge" }),
      "/challenge-503": html(CHALLENGE_HTML, 503),
      "/challenge-200": html(CHALLENGE_HTML, 200),
      "/rate-limited": (_q, res) => res.writeHead(429).end(),
      "/gone": (_q, res) => res.writeHead(410).end(),
      "/server-error": (_q, res) => res.writeHead(500).end(),
      "/shell": html(SHELL_HTML),
      "/paywall": html(PAYWALL_HTML),
      "/report.pdf": (_q, res) => res.writeHead(200, { "content-type": "application/pdf" }).end(pdf),
      "/scan.pdf": (_q, res) => res.writeHead(200, { "content-type": "application/pdf" }).end(makePdf([[]])),
      "/data.csv": (_q, res) => res.writeHead(200, { "content-type": "text/csv" }).end("year,revenue\n2024,4600000\n"),
      "/data.json": (_q, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"revenue": 4600000}'),
      "/image.png": (_q, res) => res.writeHead(200, { "content-type": "image/png" }).end(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
      "/old": (_q, res) => res.writeHead(301, { location: "/article" }).end(),
      "/hop1": (_q, res) => res.writeHead(302, { location: "/old" }).end(),
      "/loop": (_q, res) => res.writeHead(302, { location: "/loop" }).end(),
      "/to-private": (_q, res) => res.writeHead(302, { location: "/private/report" }).end(),
      "/slow": () => { /* never answers */ },
      "/big": (_q, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("x".repeat(50_000)); },
      "/header-signal": html(ARTICLE_HTML, 200, { "content-signal": "ai-train=no, ai-input=no" }),
      "/report.html": html(REPORT_HTML),
      "/login-wall": (_q, res) => res.writeHead(302, { location: "/account/login?next=/x" }).end(),
      "/account/login": html(`<html><body><form><input name="u"><input type="password" name="p"></form></body></html>`),
    },
  );
  B = await startFixture(
    "User-agent: CiteReceipt\nDisallow: /not-for-citereceipt/\nContent-Signal: search=yes, ai-input=no\n\nUser-agent: *\nDisallow: /\n",
    { "/article": html(ARTICLE_HTML), "/not-for-citereceipt/x": html(ARTICLE_HTML) },
  );
  C = await startFixture((_q, res) => res.writeHead(503).end("down"), { "/article": html(ARTICLE_HTML) });
  D = await startFixture(null, { "/article": html(ARTICLE_HTML) });
});

after(async () => {
  for (const f of [A, B, C, D]) {
    f.server.closeAllConnections();
    await new Promise((r) => f.server.close(r));
  }
});

const fresh = () => ({ robotsCache: new RobotsCache() });

// ---------------------------------------------------------------------------

describe("checkSource", () => {
  test("normal article: ok, text extracted without script/nav/footer, hash of text", async () => {
    const { check, text } = await checkSource(`${A.base}/article`, fresh());
    assert.equal(check.status, "ok", check.reason);
    assert.equal(check.kind, "html");
    assert.equal(check.httpStatus, 200);
    assert.ok(text);
    assert.match(text, /Revenue was \$4\.6 million in fiscal 2024/);
    assert.match(text, /2024 \| 12,500/);
    assert.doesNotMatch(text, /NAVTEXT|FOOTERTEXT|SCRIPTTEXT|color:red/);
    assert.equal(check.contentHash, sha256(text));
    assert.equal(check.textLength, text.length);
    assert.equal(check.robots?.allowed, true);
    assert.deepEqual(check.contentSignal, { search: "yes", "ai-train": "no" });
    assert.equal(check.licenseUrl, "https://example.org/rsl.xml");
    assert.match(check.reason, /HTML from 127\.0\.0\.1/);
  });

  test("robots.txt is fetched once per origin and cached", async () => {
    const opts = fresh();
    const before = A.hits.filter((h) => h === "/robots.txt").length;
    await checkSource(`${A.base}/article`, opts);
    await checkSource(`${A.base}/data.csv`, opts);
    assert.equal(A.hits.filter((h) => h === "/robots.txt").length - before, 1);
  });

  test("robots disallow: not fetched, matched rule quoted", async () => {
    const { check, text } = await checkSource(`${A.base}/private/report`, fresh());
    assert.equal(check.status, "robots_disallowed");
    assert.equal(text, undefined);
    assert.deepEqual(check.robots, { allowed: false, matchedRule: "Disallow: /private/" });
    assert.match(check.reason, /robots\.txt rule "Disallow: \/private\/" for \*/);
    assert.ok(!A.hits.includes("/private/report"), "the disallowed page must never be requested");
  });

  test("redirect into a disallowed path is stopped before fetching it", async () => {
    const { check } = await checkSource(`${A.base}/to-private`, fresh());
    assert.equal(check.status, "robots_disallowed");
    assert.equal(check.finalUrl, `${A.base}/private/report`);
    assert.ok(!A.hits.includes("/private/report"));
  });

  test("group naming CiteReceipt governs; Content-Signal ai-input=no is honoured", async () => {
    const r1 = await checkSource(`${B.base}/article`, fresh());
    assert.equal(r1.check.status, "signal_disallowed", r1.check.reason);
    assert.equal(r1.check.contentSignal?.["ai-input"], "no");
    assert.match(r1.check.reason, /Content-Signal "ai-input=no" for CiteReceipt/);
    const r2 = await checkSource(`${B.base}/not-for-citereceipt/x`, fresh());
    assert.equal(r2.check.status, "robots_disallowed");
    assert.match(r2.check.reason, /"Disallow: \/not-for-citereceipt\/" for CiteReceipt/);
    assert.deepEqual(B.hits.filter((h) => h !== "/robots.txt"), [], "nothing but robots.txt may be fetched");
  });

  test("Content-Signal response header ai-input=no discards the page", async () => {
    const { check, text } = await checkSource(`${A.base}/header-signal`, fresh());
    assert.equal(check.status, "signal_disallowed");
    assert.equal(text, undefined);
  });

  test("robots.txt 5xx: page not fetched", async () => {
    const { check } = await checkSource(`${C.base}/article`, fresh());
    assert.equal(check.status, "error");
    assert.match(check.reason, /robots\.txt .*HTTP 503/);
    assert.ok(!C.hits.includes("/article"));
  });

  test("robots.txt 404 means no restrictions", async () => {
    const { check } = await checkSource(`${D.base}/article`, fresh());
    assert.equal(check.status, "ok", check.reason);
  });

  test("HTTP 403 → blocked with evidence", async () => {
    const { check } = await checkSource(`${A.base}/forbidden`, fresh());
    assert.equal(check.status, "blocked");
    assert.equal(check.httpStatus, 403);
    assert.equal(check.reason, "HTTP 403 from 127.0.0.1:" + new URL(A.base).port);
  });

  test("HTTP 429 → blocked", async () => {
    const { check } = await checkSource(`${A.base}/rate-limited`, fresh());
    assert.equal(check.status, "blocked");
  });

  test("Cloudflare-like challenge page → blocked (403, 503 and 200)", async () => {
    for (const p of ["/challenge", "/challenge-503", "/challenge-200"]) {
      const { check } = await checkSource(`${A.base}${p}`, fresh());
      assert.equal(check.status, "blocked", `${p}: ${check.reason}`);
      assert.match(check.reason, /Just a moment|cf-chl/, p);
    }
  });

  test("404 and 410 → not_found; 500 → error", async () => {
    assert.equal((await checkSource(`${A.base}/missing`, fresh())).check.status, "not_found");
    assert.equal((await checkSource(`${A.base}/gone`, fresh())).check.status, "not_found");
    const e = await checkSource(`${A.base}/server-error`, fresh());
    assert.equal(e.check.status, "error");
    assert.match(e.check.reason, /HTTP 500/);
  });

  test("DNS failure → not_found", async () => {
    const { check } = await checkSource("http://nonexistent-host.invalid/page", fresh());
    assert.equal(check.status, "not_found", check.reason);
    assert.match(check.reason, /DNS/);
  });

  test("empty JS shell → empty", async () => {
    const { check, text } = await checkSource(`${A.base}/shell`, fresh());
    assert.equal(check.status, "empty", check.reason);
    assert.equal(text, undefined);
    assert.match(check.reason, /JavaScript/);
  });

  test("paywall teaser → paywalled; login redirect → paywalled", async () => {
    const p = await checkSource(`${A.base}/paywall`, fresh());
    assert.equal(p.check.status, "paywalled", p.check.reason);
    assert.match(p.check.reason, /Subscribe to continue reading/i);
    const l = await checkSource(`${A.base}/login-wall`, fresh());
    assert.equal(l.check.status, "paywalled", l.check.reason);
  });

  test("PDF → text via unpdf, kind pdf, page offsets", async () => {
    const { check, text, pageOffsets } = await checkSource(`${A.base}/report.pdf`, fresh());
    assert.equal(check.status, "ok", check.reason);
    assert.equal(check.kind, "pdf");
    assert.match(text!, /Revenue was \$4\.6 million in fiscal 2024/);
    assert.match(text!, /headcount grew to 120/);
    assert.equal(pageOffsets?.length, 2);
    assert.equal(check.contentHash, sha256(text!));
  });

  test("PDF without a text layer → empty", async () => {
    const { check } = await checkSource(`${A.base}/scan.pdf`, fresh());
    assert.equal(check.status, "empty", check.reason);
  });

  test("CSV and JSON → text; image → unsupported_type", async () => {
    const csv = await checkSource(`${A.base}/data.csv`, fresh());
    assert.equal(csv.check.status, "ok");
    assert.equal(csv.check.kind, "text");
    assert.match(csv.text!, /2024,4600000/);
    assert.equal((await checkSource(`${A.base}/data.json`, fresh())).check.kind, "text");
    const img = await checkSource(`${A.base}/image.png`, fresh());
    assert.equal(img.check.status, "unsupported_type");
    assert.match(img.check.reason, /image\/png/);
  });

  test("redirects are followed and finalUrl recorded; loops stop after 5", async () => {
    const r = await checkSource(`${A.base}/hop1`, fresh());
    assert.equal(r.check.status, "ok");
    assert.equal(r.check.finalUrl, `${A.base}/article`);
    const loop = await checkSource(`${A.base}/loop`, fresh());
    assert.equal(loop.check.status, "error");
    assert.match(loop.check.reason, /More than 5 redirects/);
    assert.equal(A.hits.filter((h) => h === "/loop").length, 6);
  });

  test("timeout → error", async () => {
    const { check } = await checkSource(`${A.base}/slow`, { ...fresh(), timeoutMs: 300 });
    assert.equal(check.status, "error");
    assert.match(check.reason, /Timed out/);
  });

  test("body size cap → error", async () => {
    const { check } = await checkSource(`${A.base}/big`, { ...fresh(), maxBytes: 10_000 });
    assert.equal(check.status, "error");
    assert.match(check.reason, /larger than/);
  });

  test("private-network guard (hosted mode) refuses loopback", async () => {
    const { check } = await checkSource(`${A.base}/article`, { ...fresh(), blockPrivateNetwork: true });
    assert.equal(check.status, "error");
    assert.match(check.reason, /private/);
  });

  test("invalid and non-http URLs", async () => {
    assert.equal((await checkSource("not a url")).check.status, "error");
    assert.equal((await checkSource("ftp://example.com/x")).check.status, "unsupported_type");
  });

  test("official alternatives for well-known data sources", () => {
    assert.equal(officialAlternativeFor("www.reddit.com"), "the Reddit Data API");
    assert.equal(officialAlternativeFor("x.com"), "the X API (paid)");
    assert.equal(officialAlternativeFor("www.sec.gov"), "SEC EDGAR APIs (data.sec.gov)");
    assert.equal(officialAlternativeFor("example.com"), undefined);
  });
});

describe("helpers", () => {
  test("parseContentSignal", () => {
    assert.deepEqual(parseContentSignal("search=yes, ai-train=no, ai-input=no"), {
      path: undefined, directives: { search: "yes", "ai-train": "no", "ai-input": "no" },
    });
    assert.deepEqual(parseContentSignal("/news/ ai-input=no").path, "/news/");
  });

  test("htmlToText keeps table cells apart", () => {
    const { body } = htmlToText("<table><tr><td>2023</td><td>4.1%</td></tr><tr><td>2024</td><td>3.9%</td></tr></table>");
    assert.equal(body, "2023 | 4.1%\n2024 | 3.9%");
  });

  test("htmlToMarkdown keeps links absolute", () => {
    const md = htmlToMarkdown(REPORT_HTML, "http://h.test/r/report.html");
    assert.match(md, /\[Acme\]\(http:\/\/h\.test\/article\)/);
    assert.match(md, /- Users reached 12,500 \[source\]\(http:\/\/h\.test\/r\/data\.csv#t\)/);
    assert.doesNotMatch(md, /Home/);
  });
});

// ---------------------------------------------------------------------------
// verifyClaims / auditReport: deterministic evidence verdicts (A1's extractor is stubbed here).

const stubExtractor = (md: string): Claim[] => {
  const out: Claim[] = [];
  for (const line of md.split("\n")) {
    const fig = line.match(/\$?\d[\d,.]*(?: million)?/);
    if (!fig) continue;
    const link = line.match(/\]\(([^)]+)\)/)?.[1];
    out.push({ text: line.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim(), ...(link ? { sourceUrl: link } : {}) });
  }
  return out;
};

describe("verifyClaims", () => {
  test("deterministic verdicts, dedupes URLs, uses caller text without fetching", async () => {
    const hitsBefore = A.hits.filter((h) => h === "/article").length;
    const claims: Claim[] = [
      { text: "Revenue was $4.6 million in 2024", sourceUrl: `${A.base}/article` },
      { text: "Users: 12,500", sourceUrl: `${A.base}/article#table` },
      { text: "Revenue was $9.9 million", sourceUrl: `${A.base}/article` },
      { text: "Blocked thing 42", sourceUrl: `${A.base}/forbidden` },
      { text: "Uncited 17" },
      { text: "Supplied 77 widgets", sourceUrl: `${A.base}/never-fetched`, sourceText: "We sold 77 widgets." },
    ];
    const results = await verifyClaims(claims, { ...fresh(), perHostDelayMs: 20 });
    assert.deepEqual(results.map((r) => r.verdict), ["needs_judgment", "needs_judgment", "not_found", "source_unavailable", "no_source", "needs_judgment"]);
    assert.ok(results.every((r) => !r.judgment), "no verdict is judged without an agent");
    assert.equal(A.hits.filter((h) => h === "/article").length - hitsBefore, 1, "same URL fetched once");
    assert.ok(!A.hits.includes("/never-fetched"));
    // Figures with per-figure on-page flags; passages for claims that need judgment.
    assert.deepEqual(results[0].figures, [{ raw: "$4.6 million", onPage: true }]);
    assert.match(results[0].passages[0].text, /\$4\.6 million in fiscal 2024/);
    assert.ok(!results[0].passages[0].text.includes("SCRIPTTEXT"));
    assert.match(results[1].passages[0].text, /Year \| Users/, "table passage carries the header row");
    assert.deepEqual(results[2].figures, [{ raw: "$9.9 million", onPage: false }]);
    assert.equal(results[2].passages.length, 0);
    assert.match(results[2].reason, /None of the claim's figures/);
    assert.match(results[3].reason, /HTTP 403/);
    assert.equal(results[3].source?.status, "blocked");
    const supplied = results[5];
    assert.equal(supplied.source?.suppliedByCaller, true);
    assert.equal(supplied.claim.sourceText, undefined, "caller text is not echoed back");
    for (const r of results) {
      assert.ok(r.passages.length <= 3);
      assert.ok(r.passages.every((p) => p.text.length <= 700));
    }
  });

  test("PDF passage location names the page", async () => {
    const [r] = await verifyClaims([{ text: "headcount 120", sourceUrl: `${A.base}/report.pdf` }], fresh());
    assert.equal(r.verdict, "needs_judgment");
    assert.match(r.passages[0].location, /^page 2, chars? \d+/);
  });

  test("polite per-host spacing", async () => {
    const start = A.times.length;
    await verifyClaims([
      { text: "a 1", sourceUrl: `${A.base}/data.csv` },
      { text: "b 2", sourceUrl: `${A.base}/data.json` },
    ], { ...fresh(), perHostDelayMs: 300 });
    const pages = A.times.slice(start).filter((t) => t.path !== "/robots.txt");
    assert.equal(pages.length, 2);
    assert.ok(pages[1].start - pages[0].end! >= 280, `gap was ${pages[1].start - pages[0].end!} ms`);
  });
});

describe("verifyClaims time budget", () => {
  test("sources not reached within the budget are reported as not checked", async () => {
    const results = await verifyClaims([
      { text: "slow 1", sourceUrl: `${A.base}/slow` },
      { text: "csv 2", sourceUrl: `${A.base}/data.csv` },
    ], { ...fresh(), perHostDelayMs: 500, budgetMs: 1500 });
    assert.equal(results[0].verdict, "source_unavailable");
    assert.match(results[0].reason, /Timed out/);
    assert.equal(results[1].verdict, "source_unavailable");
    assert.match(results[1].reason, /time budget of 2 s ran out/);
  });
});

describe("auditReport", () => {
  let home: string;
  before(async () => { home = await mkdtemp(join(tmpdir(), "sp-test-")); process.env.CITERECEIPT_HOME = home; });
  after(async () => { delete process.env.CITERECEIPT_HOME; await rm(home, { recursive: true, force: true }); });

  test("markdown input: receipt with summary, hash, version; saved with short quotes only", async () => {
    const md = `# R\n\nAcme revenue was $4.6 million [Acme](${A.base}/article).\n\nUncited 99 things.\n\nBlocked 5 [x](${A.base}/forbidden)\n\nAcme revenue was $7.7 million [Acme](${A.base}/article).\n`;
    const receipt = await auditReport(md, { ...fresh(), extractor: stubExtractor, perHostDelayMs: 20, save: true, name: "r.md" });
    assert.match(receipt.receiptId, /^[A-Za-z0-9_-]{8,64}$/);
    assert.equal(receipt.input.kind, "markdown");
    assert.equal(receipt.input.hash, sha256(md));
    assert.ok(receipt.toolVersion);
    const s = receipt.summary;
    assert.deepEqual(
      { t: s.total, j: s.needsJudgment, nf: s.notFound, u: s.unavailable, n: s.noSource, sup: s.supported },
      { t: 4, j: 1, nf: 1, u: 1, n: 1, sup: 0 },
    );
    assert.equal(s.coverage, 0, "coverage (supported / total) stays 0 until an agent records judgments");
    // The in-memory receipt keeps full passages; the saved one keeps quotes of at most 300 characters plus a hash.
    const judged = receipt.results.find((r) => r.verdict === "needs_judgment")!;
    assert.match(judged.passages[0].text, /Acme posts record year/, "short lines with several numbers come with the lines above them");
    const loaded = await loadReceipt(receipt.receiptId);
    assert.ok(loaded);
    assert.equal(loaded!.receiptId, receipt.receiptId);
    for (const r of loaded!.results) {
      for (const p of r.passages) {
        assert.ok(p.text.length <= 300, `quote of ${p.text.length} chars`);
        assert.match(p.sha256 ?? "", /^[0-9a-f]{64}$/);
      }
    }
    const saved = loaded!.results.find((r) => r.verdict === "needs_judgment")!;
    assert.match(saved.passages[0].text, /\$4\.6 million/, "the quote is centred on the matched figure");
    assert.equal(saved.passages[0].sha256, sha256(judged.passages[0].text));
    const raw = await readFile(join(home, "receipts", `${receipt.receiptId}.json`), "utf8");
    assert.ok(!raw.includes("FOOTERTEXT") && !raw.includes(filler.repeat(2)), "no full page text in receipts");
  });

  test("URL input (HTML report): links resolved against the report URL", async () => {
    const receipt = await auditReport(`${A.base}/report.html`, { ...fresh(), extractor: stubExtractor, perHostDelayMs: 20 });
    assert.equal(receipt.input.kind, "url");
    const first = receipt.results[0];
    assert.equal(first.claim.sourceUrl, `${A.base}/article`);
    assert.equal(first.verdict, "needs_judgment");
  });

  test("unreadable report URL throws a specific error", async () => {
    await assert.rejects(auditReport(`${A.base}/forbidden`, { ...fresh(), extractor: stubExtractor }), /Could not read the report .*HTTP 403/);
  });
});

// ---------------------------------------------------------------------------
// Live checks against stable public pages: opt in with LIVE=1 (at most 3 pages).

describe("live", { skip: process.env.LIVE !== "1" && "set LIVE=1 to run live fetches" }, () => {
  const live = { robotsCache: new RobotsCache() };
  test("Wikipedia article is readable", async () => {
    const { check, text } = await checkSource("https://en.wikipedia.org/wiki/Robots.txt", live);
    assert.equal(check.status, "ok", check.reason);
    assert.match(text!, /robots/i);
  });
  test("RFC 9309 plain text is readable", async () => {
    const { check } = await checkSource("https://www.rfc-editor.org/rfc/rfc9309.txt", live);
    assert.equal(check.status, "ok", check.reason);
    assert.equal(check.kind, "text");
  });
  test("Reddit is reported plainly, with the official API as alternative", async () => {
    const { check } = await checkSource("https://www.reddit.com/r/all/", live);
    assert.ok(["robots_disallowed", "blocked"].includes(check.status), `${check.status}: ${check.reason}`);
    assert.equal(check.officialAlternative, "the Reddit Data API");
  });
});
