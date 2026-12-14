> **Status, 14 Dec 2026:** this is the original build spec. Parts are superseded.
> - Final verdicts are no longer rule-based: the tool returns evidence passages and the calling agent judges them (see README.md and RESULTS.md).
> - The product was renamed CiteReceipt; env vars are `CITERECEIPT_HOME` and `CITERECEIPT_CACHE_DIR`.

# SourceProof (working name): build spec

## What it is
A read-only tool for AI agents. For each figure or citation in an agent's draft, it checks the cited source and returns a verdict:
- `supported`
- `mismatch`, quoting what the source actually says
- `not_found`
- `source_unavailable`, with the reason (blocked, robots-disallowed, empty, paywalled...)
- `no_source`

It ships as one TypeScript package containing three pieces:
- a library
- a CLI (`sourceproof`)
- an MCP server (stdio, plus Streamable HTTP for hosting later)

## Principles (non-negotiable)
- **Honest fetching.**
  - Identify ourselves with User-Agent `SourceProof/0.1 (+https://github.com/sourceproof/sourceproof; verification bot)`. The URL is a placeholder.
  - Obey robots.txt for that agent and for `*`.
  - Honour Content-Signal `ai-input=no`.
  - Never use stealth browsers, CAPTCHA solvers, proxies or any workaround. If a page blocks us, say so plainly.
- **Callers may supply the source text themselves** (`sourceText`). This lets an agent check a page it already read within its own permissions, without us fetching it.
- **Minimal storage.** Receipts hold content hashes and quotes of at most 300 characters, never full page text.
- **Narrow verdict wording.** Verdicts say what the cited source shows. They never call a claim "false" or "a lie".
- **Rule-based number matching.** The core matcher uses no LLM calls, and it must be deterministic.
- **Precision over recall.** A false `supported` is the worst error. When unsure, return `not_found` with a low confidence score, not `supported`.

## Shared types
See `src/types.ts`. Do not change existing fields without a note in this file. Adding optional fields is fine.

## Module ownership (parallel builders: edit only your own files)
- **Core matcher** (builder A1):
  - `src/normalize.ts`:
    - `parseNumbers(text: string): NormalizedNumber[]`
    - `compareValues(claimed: NormalizedNumber, found: NormalizedNumber): "equal" | "rounded_equal" | "different" | "incomparable"`
  - `src/match.ts`: `matchClaim(claim: Claim, sourceText: string): Omit<ClaimResult, "source">`
  - `src/claims.ts`: `extractClaims(markdown: string): Claim[]`. Finds figures in a Markdown draft and ties each to the citation link in the same sentence, table row or bullet. A figure with no link gets no `sourceUrl`.
  - Tests: `test/normalize.test.ts`, `test/match.test.ts`, `test/claims.test.ts`
- **Fetch and interfaces** (builder A2):
  - `src/fetch.ts`: `checkSource(url: string, opts?): Promise<{ check: SourceCheck; text?: string }>`. Covers HTML-to-text, PDF-to-text via `unpdf`, robots.txt via `robots-parser`, Content-Signal parsing, status classification, a content hash, and timeouts and size caps.
  - `src/verify.ts`:
    - `verifyClaims(claims: Claim[], opts?): Promise<ClaimResult[]>`, which fetches each distinct URL once and caches it
    - `auditReport(markdown: string, opts?): Promise<AuditReceipt>`
  - `src/receipts.ts`: local JSON receipt store (`~/.sourceproof/receipts/` by default; configurable)
  - `src/mcp.ts`: MCP server with tools `check_source`, `verify_claims`, `audit_report` and `get_receipt`. All are read-only, with titles and `readOnlyHint: true`. Descriptions start with "Use this when…". No text may tell the model to call a tool unprompted.
  - `src/cli.ts`: `sourceproof audit <file.md|url>`, `sourceproof check <url>` and `sourceproof verify --claim "..." --source <url>`, with JSON output via `--json`
  - `src/index.ts`: public exports
  - Tests: `test/fetch.test.ts`, using a local HTTP server for fixtures, and an MCP stdio smoke test
- **Benchmark** (builder B):
  - `bench/claims.jsonl`, `bench/snapshots/`, `bench/SOURCES.md`
  - `bench/run.ts`, which runs `matchClaim` offline on the snapshots and prints the metrics

## Benchmark item schema (`bench/claims.jsonl`, one JSON object per line)
```json
{"id":"b001","claim":"US unemployment was 4.1% in June 2025","source_url":"https://...","snapshot":"bench/snapshots/s001.txt","expected":"supported","error_type":null,"notes":"..."}
```
- `expected`: `supported`, `mismatch` or `not_found`.
- `error_type`:
  - `null` for a true claim
  - `magnitude` (×1000, ×1e6, wrong decimal place)
  - `unit` (% vs points, $ vs count)
  - `period` (monthly vs annual, wrong year)
  - `entity` (a figure belonging to a different thing on the same page)
  - `digit` (one digit changed)
  - `absent` (the figure does not appear at all)
  - `rounding_ok` (a correctly rounded true claim, e.g. "about $4.6M" for $4,612,000; `expected` is `supported`)

## Quick-kill gates (decide go or pivot fast)
- **K1, offline accuracy.** On at least 200 benchmark claims (about 50% true including rounding cases, about 50% injected errors):
  - false-`supported` rate of at most 1%;
  - at least 90% of injected errors caught (verdict is not `supported`);
  - at least 80% of true claims marked `supported`.

  If the false-`supported` rate is still above 1% after two fix rounds, drop the `supported` verdict and pivot to returning only "found / not found".
- **K2, real-world value.** Audit this project's own agent-written research reports (`reports/*.md`, kept outside this repo). Report:
  - the share of figures that have a citation;
  - the share of cited sources we can read lawfully;
  - the number of `mismatch` flags.

  Hand-check 20 or more mismatch flags; precision must be at least 70%. If at least 70% of sources are unreadable and the flags are mostly false alarms, the hosted product has weak value, so pivot.
- **K3, agent usability.** An MCP client can list and call all four tools over stdio, and a full audit of one report finishes in under 2 minutes.
