# CiteReceipt

**Check every figure in an AI agent's draft against the source it cites, and get a receipt.**

CiteReceipt reads each cited page lawfully. It finds every passage where the claim's numbers appear, and flags figures that are not on the cited page at all. It hands the remaining claims back to your agent as compact evidence packets with a strict rubric. It also says plainly when a source was blocked, empty or never cited, so an agent cannot quietly write from a page it never read.

It runs as an MCP server (stdio or HTTP), a CLI and a TypeScript library. It is read-only toward the web and sends no telemetry.

Real output, abbreviated, from auditing one of our own AI-written research reports:

```
$ citereceipt audit "Unmet needs of AI agent builders.md"
Sources: 63 URL(s), 50 readable, 13 unavailable
  blocked (11)
    https://www.gartner.com/en/newsroom/press-releases/… — HTTP 403 from www.gartner.com; bot challenge page ("cf-chl") (1 claim(s))
    …
  robots_disallowed (1)
    https://www.theregister.com/2025/12/08/publishers_say_no_ai_scrapers/ — robots.txt rule "Disallow: /" for * on www.theregister.com disallows this path; not fetched (2 claim(s))

Not on the page (6): none of the claim's figures appears on the cited page, in any unit or scale
  c65   "One community server exposes 188 tools over 36 federal APIs."  figures: 188, 36  lzinga.github.io/us-gov-open-data-mcp/
  c100  "Parallel's Core tier lists at $25 per 1,000 requests"  figures: $25  parallel.ai/pricing
  c110  "It rules out fake reviews, which carry FTC penalties of up to $53,088…"  figures: $53,088  dlapiper.com/en/insights/…
  …

Needs judgment: 51 claim(s) have evidence passages to judge. …
No source cited: 96 claim(s)
```

In that run, c65 had gone out of date: the cited page now lists 354 tools across 43 APIs. Two other flags were genuine: c100's price and c110's penalty are not on the pages cited for them.

## Why it is built this way

We first built a rule-based matcher that decided "supported" or "wrong" by itself. On the benchmark it was tuned on, it scored perfectly. On a blind set from eight agencies it had never seen, it **approved 11% of wrong claims**. Rules only know the units and contrasts someone wrote down: ppm vs ppb, cm vs mm, knots vs mph, rates per 1,000 vs per 100,000, men vs women.

So CiteReceipt splits the job into two parts.

**The tool** does what code does reliably:
- fetches pages honestly and reports their access status;
- finds every passage containing the claim's figures, at any unit or scale, with table headers attached;
- marks a claim **not found** when none of its figures appears on the readable page.

**Your agent** does what language models do reliably. It reads only those passages and decides **supported**, **mismatch** or **unsupported** against a fixed rubric (`citereceipt rubric`), then records the verdicts in the receipt.

## Accuracy

Benchmarks: 464 claims checked against 60 saved US federal pages. About half the claims are true and the rest carry planted errors: wrong magnitude, unit, period, entity or digit, or a figure absent from the page. The judge model never saw the labels. Details are in [`bench/`](bench/) and [`RESULTS.md`](RESULTS.md).

| | Wrong claims approved | Planted errors caught | True claims confirmed |
|---|---|---|---|
| Blind set (NASA, Fed, EPA, BJS, FAA, NPS, NIH, NOAA; 176 claims) | **0 / 99** | 81 / 81 | 76 / 77 |
| Development set (EIA, Census, BEA, USGS, CMS, NCES, USDA, NCI; 288 claims) | **0 / 158** | 129 / 129 | 130 / 130 |
| Rules-only matcher, blind set (for comparison) | 11 / 99 | 70 / 81 | 35 / 77 |

**On its own,** the deterministic "not found on the page" flag fired on 74 benchmark claims and was right every time.

**Caveats:**
- The judge in these runs was a Claude Sonnet model. Weaker models were not tested.
- The blind set is 176 claims.
- Five generic number-lookup gaps were fixed after looking at blind-set misses: trailing-zero rounding, ratios as percents and spelled-out numbers.

**Real reports:** we ran CiteReceipt on two of our own AI-written research reports, with 409 figures.
- **Readable sources:** 150 of the 174 distinct cited pages (86%) could be read lawfully.
- **"Not on the cited page" flags:** 10, all checked by hand.
  - **6 were real errors in our reports:**
    - a revenue figure that differed from its source ($68k a month in our report, $83K on the cited page);
    - two figures that had gone out of date;
    - two penalty figures cited to a page that doesn't contain them;
    - a price that wasn't on its pricing page.
  - **3 were derived figures** placed next to a citation for something else.
  - **1 was a count** the page shows only through JavaScript.

An earlier version also raised 5 false alarms on these reports. They are fixed, but they were fixed on the same two reports, so the absence of false alarms there isn't an independent result.

## Install

Requires Node.js 22 or later.

```bash
npx -y citereceipt audit report.md       # CLI
npx -y citereceipt mcp                    # MCP server over stdio
```

**Claude Code**

```bash
claude mcp add citereceipt -- npx -y citereceipt mcp
```

Or install the plugin, which adds the MCP server plus a skill that tells Claude when to check figures:

```
/plugin marketplace add citereceipt/citereceipt
/plugin install citereceipt@citereceipt
```

**Skill only** (for agents that read `SKILL.md`, such as Claude Code, Codex, Cursor and OpenClaw; the skill runs the CLI through `npx`):

```bash
npx skills add citereceipt/citereceipt --skill citereceipt   # skills.sh
clawhub install citereceipt                                  # ClawHub
```

**Claude Desktop, Cursor, VS Code and other MCP clients**

```json
{
  "mcpServers": {
    "citereceipt": { "command": "npx", "args": ["-y", "citereceipt", "mcp"] }
  }
}
```

**HTTP (Streamable HTTP):** run `npx -y citereceipt mcp --http --port 3000`. In HTTP mode the server refuses to fetch private-network addresses.

## Tools

| Tool | What it does |
|---|---|
| `check_source` | Can this URL be read? Returns status (ok, blocked, robots_disallowed, signal_disallowed, paywalled, empty, not_found, unsupported_type, error), the evidence for it, content type, length and hash. |
| `verify_claims` | Checks a list of claims, each with a `sourceUrl` or caller-supplied `sourceText`. Returns deterministic flags plus evidence packets for the rest. |
| `audit_report` | Extracts every figure from a Markdown or HTML report (sentences, bullets and table cells, with their links) and verifies them all. Results come in pages; pass `nextCursor` back as `cursor`. |
| `record_judgments` | Your agent's verdicts (`supported` / `mismatch` / `unsupported`, with one-line reasons) go into the receipt. |
| `get_receipt` | Retrieves a stored receipt. |

## Verdicts

| Verdict | Decided by | Meaning |
|---|---|---|
| `no_source` | tool | The figure has no citation. |
| `source_unavailable` | tool | The cited page could not be read; the reason is given. |
| `not_found` | tool | None of the claim's figures appears on the readable page. |
| `needs_judgment` | tool | A figure is on the page; passages are attached. |
| `supported` / `mismatch` / `unsupported` | your agent | Recorded with `record_judgments`. |

## How it fetches

- It identifies itself: `CiteReceipt/0.1 (+https://github.com/citereceipt/citereceipt; verification bot)`.
- It reads and obeys `robots.txt`, checking again on every redirect, and honours a `Content-Signal: ai-input=no` signal.
- It waits at least one second between requests to the same host, longer if the site sets a crawl delay.
- It never retries a block with a different identity and never works around paywalls or bot challenges. A blocked page is reported as blocked.
- You can pass `sourceText` yourself, for example for a PDF you licensed. That text is never fetched, stored or echoed back.

## What it stores

Receipts live on your machine, in `~/.citereceipt/receipts` (set `CITERECEIPT_HOME` to change this). Each receipt holds the claims, verdicts, reasons, content hashes and short quotes of 300 characters or fewer. It never holds full page text.

Nothing is sent anywhere except the HTTP requests to the pages you cite. See [PRIVACY.md](PRIVACY.md).

## Limits

- **Pages that render in the browser:** figures that load only through JavaScript are not seen, which can produce false "not found" flags.
- **Spoken transcripts:** numbers split by spaces, such as "1 2 million", are missed.
- **Derived figures:** a figure the author calculated, placed next to a citation for something else, is flagged "not found". That is accurate, but it may not be an error.
- **Speed:** a report citing 100 or more sources takes about 2–3 minutes to fetch politely. The MCP server stops fetching after 45 seconds and marks sources it did not reach as "not checked".

## License

Apache-2.0.
