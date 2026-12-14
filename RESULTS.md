# Quick-kill results (14 December 2026)

Working name: SourceProof. Its .com is taken, and it sits close to two AI-visibility tools, "Proofsource" and "CiteProof". The best alternative found is **CiteReceipt**: free on npm and as both .com and .dev.

## Verdict

The original design failed the blind test. A redesigned version passes every gate.

**Original design:** a rule-based matcher decides whether a claim is supported. It was tuned on one benchmark and scored perfectly there. On a blind set from eight new agencies, it approved 11% of wrong claims and confirmed only 45% of true ones. The cause is structural: rules know only the units and contrasts someone wrote down, such as ppm vs ppb, cm vs mm, knots vs mph, per 1,000 vs per 100,000, and men vs women.

**Redesign:** the work is split into two steps.
1. **The tool** does what code does reliably:
   - fetches pages lawfully and reports their access status honestly;
   - finds every passage where each of the claim's figures appears, at any unit or scale, with table headers attached;
   - flags claims whose figures are **not on the cited page at all**, a deterministic check;
   - keeps a receipt.
2. **The calling agent's own model** judges each claim against a fixed rubric, using only the passages the tool returns.

## Gate K1: accuracy (judge = a Claude Sonnet model; labels never shown to it)

| Set | Items | Wrong claims approved | Injected errors caught | True claims confirmed |
|---|---|---|---|---|
| Tuned set (US federal; EIA, Census and others) | 288 | 0 / 158 (0.0%) | 129 / 129 | 130 / 130 |
| Blind set (NASA, Fed, EPA, BJS, FAA, NPS, NIH, NOAA) | 176 | 0 / 99 (0.0%) | 81 / 81 | 76 / 77 |
| Rules-only matcher, blind set (for comparison) | 176 | 11 / 99 (11.1%) | 70 / 81 | 35 / 77 |

**The "not on the cited page" flag on its own** fired on 74 benchmark items and was right every time. It never fired on a true claim.

**Caveats:**
- The blind set has 176 items, below the 200 target.
- Five generic number-lookup gaps were fixed after viewing blind-set misses: trailing-zero rounding, ratio as percent, and spelled-out numbers. The tuned set confirms those fixes independently.
- The judge was one model family. A weaker judge model may do worse; this is untested.

## Gate K2: real use (our own two AI-written research reports, live sources)

- **Figures checked:** 409 figures extracted. 149 cited no source, and 230 had a source the tool could read.
- **Readable sources:** 86% of distinct cited pages (164 of 190). The rest were blocked (Indie Hackers, Medium, Forbes, Gartner, GitHub pages, FTC and others), disallowed by robots.txt, behind a paywall, or empty. The tool reports these plainly and never guesses.
- **"Not on the cited page" flags:** 21, all hand-checked. 16 of 21 (76%) are correct, which passes the 70% gate.
  - **9 real problems in our reports:**
    - A revenue figure differs from its source: the report says $68k a month, while the cited Starter Story page says $83K a month.
    - Two figures are out of date: the source page now shows 354 tools across 43 APIs, and a revenue figure has moved.
    - Two FTC penalty figures are cited to a law-firm page that doesn't contain them.
    - A pricing figure isn't on the cited pricing page.
    - A documentation limit isn't on the cited documentation page.
    - Two figures in table cells have no source of their own.
  - **6 derived figures:** our own arithmetic or our own prices, placed next to a citation for something else. The flag is accurate, and an editor would want those marked as derived.
  - **5 tool false alarms:**
    - "one year" was not matched to 12 months;
    - "eight months" was not read as a number;
    - "three years and nine months" was not matched to 45 months;
    - a spoken-transcript number ("1 2 million") was missed;
    - a table-row link was attributed to the wrong cell.
    The first three are being fixed.
  - **1 ambiguous:** a count that appears only in the page's JavaScript.
- **Rules-only matcher, first run:** all 7 of its "mismatch" flags were false alarms. That result is what triggered the redesign.

### Final version, same two reports (after the fixes; not an independent test)

- **Table links:** table figures now take only the links in their own cell, or a Source column. That leaves 206 of 409 figures with no source of their own.
- **Readable sources:** 150 of 174 distinct cited pages (86%).
- **"Not on the cited page" flags:** 10, all hand-checked.
  - 6 real errors: $68k vs $83K, two figures out of date, two FTC penalties not on the cited page, and one price not on the cited page.
  - 3 derived figures.
  - 1 count rendered only by JavaScript.
  - 0 false alarms. The earlier false alarms were fixed on these same reports, so this is not independent evidence.

## Gate K3: works with agents

- **Pass:** an MCP client connects over stdio, lists all tools (each with a title and read-only hints) and calls them.
- **Speed: borderline.**
  - A full live audit of a report with 119 sources took about 155 s at concurrency 8, and one with 71 sources took about 185 s.
  - Typical agent reports cite 10–30 sources, which comes to roughly 30–60 s.
  - The MCP server stops fetching at 45 s and marks unfetched sources "not checked".

## What the market test still has to answer (not testable without publishing)

- Will agent builders install it? Measures: GitHub stars, npm installs and directory installs.
- Will anyone pay for hosted checks, saved receipts or team use?
- That test needs the owner's accounts (GitHub, npm, a domain or Cloudflare, and the directory listings).
