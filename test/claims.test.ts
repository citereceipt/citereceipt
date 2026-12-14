import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cleanMarkdown, extractClaims, findLinks } from "../src/claims.ts";

test("a sentence with a figure and a markdown link becomes one claim", () => {
  const claims = extractClaims("Postiz reached **$548k MRR** in December ([TrustMRR](https://trustmrr.com/startup/postiz)).");
  assert.equal(claims.length, 1);
  assert.equal(claims[0].id, "c1");
  assert.equal(claims[0].sourceUrl, "https://trustmrr.com/startup/postiz");
  assert.equal(claims[0].text, "Postiz reached $548k MRR in December.");
});

test("each figure takes the link right after it", () => {
  const md = "Tally reported $2M ARR with a team of five ([HN](https://news.ycombinator.com/item?id=1)), and Zernio crossed $1M with five people ([HN](https://news.ycombinator.com/item?id=2)).";
  const claims = extractClaims(md);
  assert.equal(claims.length, 2);
  assert.match(claims[0].text, /\$2M ARR/);
  assert.equal(claims[0].sourceUrl, "https://news.ycombinator.com/item?id=1");
  assert.match(claims[1].text, /\$1M/);
  assert.equal(claims[1].sourceUrl, "https://news.ycombinator.com/item?id=2");
});

test("a figure after the last link uses the last link in the sentence", () => {
  const claims = extractClaims("According to [Wix](https://wix.com/q3) the unit grew to $250M ARR.");
  assert.equal(claims.length, 1);
  assert.equal(claims[0].sourceUrl, "https://wix.com/q3");
});

test("units with figures but no link get no sourceUrl", () => {
  const claims = extractClaims("Only 17.3% of new subscription apps ever reach $1k a month.");
  assert.equal(claims.length, 1);
  assert.equal(claims[0].sourceUrl, undefined);
});

test("bare URLs and autolinks are citations", () => {
  const a = extractClaims("Revenue hit $3M in 2025, see https://example.com/report.");
  assert.equal(a[0].sourceUrl, "https://example.com/report");
  const b = extractClaims("Revenue hit $3M in 2025 <https://example.com/r2>");
  assert.equal(b[0].sourceUrl, "https://example.com/r2");
});

test("reference-style links and footnotes resolve to their URLs", () => {
  const md = [
    "Revenue hit $3M [per the filing][sec].",
    "",
    "Users reached 2M.[^1]",
    "",
    "[sec]: https://sec.gov/filing",
    "[^1]: Company blog, https://blog.example.com/2m-users",
  ].join("\n");
  const claims = extractClaims(md);
  assert.deepEqual(claims.map((c) => c.sourceUrl), ["https://sec.gov/filing", "https://blog.example.com/2m-users"]);
});

test("code blocks and headings are skipped", () => {
  const md = [
    "# Revenue hit $5M",
    "## Q3: 40% growth",
    "```",
    "const revenue = 4600000; // $4.6M",
    "```",
    "~~~",
    "price = $9.99",
    "~~~",
    "**Key numbers: $5M**",
    "",
    "Body text says $7M ([src](https://a.example)).",
  ].join("\n");
  const claims = extractClaims(md);
  assert.equal(claims.length, 1);
  assert.match(claims[0].text, /\$7M/);
});

test("units whose only figures are dates or years are skipped", () => {
  assert.deepEqual(extractClaims("Lou launched it in October 2025 ([X](https://x.com/a)). In 2026 it grew."), []);
});

test("figures inside link URLs do not create claims", () => {
  const md = "See the write-up ([Marc Lou](https://marclou.com/p/i-made-1-032-000-in-2025)) for details.";
  assert.deepEqual(extractClaims(md), []);
});

test("table rows get column headers as compact context and the row entity as keyword", () => {
  const md = [
    "| Product (team) | Revenue claim (type, date) | Speed to $1M pace |",
    "|---|---|---|",
    "| **Postiz** (Nevo David, solo) | $548k MRR, Dec 2026 ([TrustMRR](https://trustmrr.com/startup/postiz)) | ~21 months |",
  ].join("\n");
  const claims = extractClaims(md);
  assert.equal(claims.length, 2);
  assert.equal(claims[0].text, "Product (team): Postiz; Revenue claim (type, date): $548k MRR, Dec 2026");
  assert.equal(claims[0].sourceUrl, "https://trustmrr.com/startup/postiz");
  assert.deepEqual(claims[0].keywords, ["Postiz"]);
  // the header figure "$1M" is dropped so it never becomes a figure to check
  assert.equal(claims[1].text, "Product (team): Postiz; Speed to pace: ~21 months");
});

test("a figure in a cell without links never borrows another cell's link (Unmet needs, rank 5)", () => {
  const md = [
    "| Rank | Problem | Strongest evidence | Trend | How well tools serve it in late 2026 |",
    "|---|---|---|---|---|",
    "| 5 | Eval confidence | 87% run evals; 12% very confident | Adoption solved, effectiveness worse | Crowded; OpenAI wound down its Evals product on 30 Nov 2026 ([OpenAI](https://openai.com/index/introducing-agentkit/)) |",
  ].join("\n");
  const claims = extractClaims(md);
  const evals = claims.find((c) => c.text.includes("87% run evals"));
  assert.ok(evals, JSON.stringify(claims));
  assert.equal(evals.sourceUrl, undefined);
  assert.ok(!claims.some((c) => /87%|12%/.test(c.text) && c.sourceUrl));
});

test("a figure in a cell without links has no source when no column is a source column (Tiny teams, Designjoy)", () => {
  const md = [
    "| Business (team) | Revenue claim (type, date) | Speed | Verification | Growth channel | Copyable? |",
    "|---|---|---|---|---|---|",
    "| **Designjoy** (Brett Williams, solo) | ~$145k MRR, Feb 2025 ([Stork.ai](https://www.stork.ai/blog/the-3m-empire-built-in-7-hours)); \"over $2M/year\", 2026 ([FirstOrg](https://firstorg.ai/blog/one-person-b2b-companies-past-1m-arr/)) | Passed $1M before 2025 | Self-reported | Product Hunt, then X | Low: sells his own design work at $4,995 a month |",
  ].join("\n");
  const claims = extractClaims(md);
  const byText = (re: RegExp) => claims.find((c) => re.test(c.text));
  assert.equal(byText(/\$145k MRR/)?.sourceUrl, "https://www.stork.ai/blog/the-3m-empire-built-in-7-hours");
  assert.equal(byText(/over \$2M\/year/)?.sourceUrl, "https://firstorg.ai/blog/one-person-b2b-companies-past-1m-arr/");
  assert.equal(byText(/Passed \$1M before 2025/)?.sourceUrl, undefined);
  assert.equal(byText(/\$4,995 a month/)?.sourceUrl, undefined);
});

test("a figure in a cell without links uses the row's Source column", () => {
  const md = [
    "| Company | ARR | Team | Sources |",
    "|---|---|---|---|",
    "| Acme | $12M ARR, 2026 | 14 staff | [TechCrunch](https://techcrunch.com/acme); [Blog](https://acme.com/blog) |",
    "| Beta | $3M ARR ([Own](https://beta.com/arr)) | 11 staff | [Forbes](https://forbes.com/beta) |",
    "| Gamma | $5M ARR | 20 staff | none |",
  ].join("\n");
  const claims = extractClaims(md);
  const byText = (re: RegExp) => claims.find((c) => re.test(c.text));
  assert.equal(byText(/Acme; ARR: \$12M/)?.sourceUrl, "https://techcrunch.com/acme");
  assert.equal(byText(/Acme; Team: 14 staff/)?.sourceUrl, "https://techcrunch.com/acme");
  // a link in the figure's own cell wins over the source column
  assert.equal(byText(/Beta; ARR: \$3M/)?.sourceUrl, "https://beta.com/arr");
  assert.equal(byText(/Beta; Team: 11 staff/)?.sourceUrl, "https://forbes.com/beta");
  assert.equal(byText(/Gamma; ARR: \$5M/)?.sourceUrl, undefined);
});

test("a table cell without a link falls back to the row's Source column", () => {
  const md = [
    "| Game | Copies | Source |",
    "|---|---|---|",
    "| Megabonk | 1M copies | [Game Developer](https://gamedeveloper.com/megabonk) |",
  ].join("\n");
  const claims = extractClaims(md);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].sourceUrl, "https://gamedeveloper.com/megabonk");
});

test("a cell with several citations is split per citation", () => {
  const md = [
    "| Product | Revenue |",
    "|---|---|",
    "| Postiz | $548k MRR ([A](https://a.example)); founder claims >$5M ARR ([B](https://b.example)) |",
  ].join("\n");
  const claims = extractClaims(md);
  assert.deepEqual(claims.map((c) => c.sourceUrl), ["https://a.example", "https://b.example"]);
  assert.match(claims[1].text, />\$5M ARR/);
  assert.doesNotMatch(claims[1].text, /548k/);
});

test("bullets are separate units", () => {
  const md = "- Halo AI hit $300k MRR ([P](https://p.example))\n- Stella hit $300k MRR\n  within two months";
  const claims = extractClaims(md);
  assert.equal(claims.length, 2);
  assert.equal(claims[0].sourceUrl, "https://p.example");
  assert.equal(claims[1].sourceUrl, undefined);
  assert.match(claims[1].text, /within two months/);
});

test("paragraphs split into sentences; a citation after the full stop stays with its sentence", () => {
  const md = "Base44 sold for about $80M. ([TechCrunch](https://tc.example/base44)) Halo AI hit $300k MRR in 45 days.";
  const claims = extractClaims(md);
  assert.equal(claims.length, 2);
  assert.equal(claims[0].sourceUrl, "https://tc.example/base44");
  assert.equal(claims[1].sourceUrl, undefined);
});

test("decimals, abbreviations and domains do not break sentences", () => {
  const claims = extractClaims("The U.S. Census counted 130,356 firms, e.g. fly.pieter.com, with $1.5M each ([F](https://f.example)).");
  assert.equal(claims.length, 1);
  assert.equal(claims[0].sourceUrl, "https://f.example");
});

test("ids are stable and sequential", () => {
  const md = "A made $1M ([a](https://a.example)).\n\nB made $2M.\n\nC made $3M ([c](https://c.example)).";
  const one = extractClaims(md);
  const two = extractClaims(md);
  assert.deepEqual(one.map((c) => c.id), ["c1", "c2", "c3"]);
  assert.deepEqual(one, two);
});

test("findLinks handles URLs with parentheses and skips images", () => {
  const links = findLinks("![logo](https://img.example/a.png) [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)) end");
  assert.equal(links.length, 1);
  assert.equal(links[0].url, "https://en.wikipedia.org/wiki/Foo_(bar)");
});

test("cleanMarkdown drops citation-only parentheses and keeps anchor text", () => {
  assert.equal(cleanMarkdown("Rose to **$5M** ([A](https://a); [B](https://b)) per [Stripe](https://s)."), "Rose to $5M per Stripe.");
});

test("rank columns, bare small team sizes and section numbers do not become claims", () => {
  const md = [
    "| # | Product (team) | Revenue claim (type, date) | Speed |",
    "|---|---|---|---|",
    "| 1 | **Pingo AI** (2 founders; YC lists 4 staff) | $1M ARR, Nov 2025 ([YC](https://ycombinator.com/companies/pingo)) | ~6 months |",
    "| 2 | **QUITTR** (3 founders + virtual assistants) | $500k a month ([TC](https://techcrunch.com/q)) | 4–6 months |",
    "",
    "Under section 4.1(a) and Rule 10b-5, v2.3 of the policy took effect [1](https://example.com/rule).",
  ].join("\n");
  const claims = extractClaims(md);
  assert.deepEqual(claims.map((c) => c.text), [
    "Product (team): Pingo AI; Revenue claim (type, date): $1M ARR, Nov 2025",
    "Product (team): Pingo AI; Speed: ~6 months",
    "Product (team): QUITTR; Revenue claim (type, date): $500k a month",
    "Product (team): QUITTR; Speed: 4–6 months",
  ]);
  // the row key (not the rank column, not the header labels) is the subject
  assert.deepEqual(claims[0].keywords, ["Pingo AI"]);
  assert.deepEqual(claims[2].keywords, ["QUITTR"]);
});

test("a team size of ten or more, or with a unit, is still a figure", () => {
  const claims = extractClaims("Acme has 12 staff [a](https://example.com/a). Beta took 3 weeks to launch [b](https://example.com/b). Gamma has 2 founders [c](https://example.com/c).");
  assert.deepEqual(claims.map((c) => c.sourceUrl), ["https://example.com/a", "https://example.com/b"]);
});

// The research report lives outside the repo; set CITERECEIPT_REPORT or keep it in ../reports next to the repo.
const REPORT = process.env.CITERECEIPT_REPORT
  ?? fileURLToPath(new URL("../../reports/Tiny teams reaching millions fast.md", import.meta.url));
test("real report yields hundreds of claims, most with URLs", { skip: !existsSync(REPORT) }, () => {
  const claims = extractClaims(readFileSync(REPORT, "utf8"));
  assert.ok(claims.length >= 200, `got ${claims.length}`);
  const withUrl = claims.filter((c) => c.sourceUrl).length;
  assert.ok(withUrl / claims.length > 0.5, `only ${withUrl}/${claims.length} have URLs`);
  assert.ok(claims.every((c, i) => c.id === `c${i + 1}`));
  // no figure from a URL leaks into claim text
  assert.ok(claims.every((c) => !/https?:\/\//.test(c.text)));
});
