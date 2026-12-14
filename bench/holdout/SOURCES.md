# Held-out benchmark sources

This is a **blind held-out set** for the matcher. It was built without opening, running or testing anything
in `src/` or `test/`, and `npm run bench` was not run. It shares no agency with `bench/SOURCES.md`.

Snapshots in `bench/holdout/snapshots/` are plain-text extracts of the pages below. All were retrieved on
**2026-12-14** (UTC). Every source is a work of the U.S. federal government and is in the public domain in the
United States (17 U.S.C. § 105). No Wikipedia, news or other copyrighted text is included.

The live pages change. The snapshot, not the live URL, is the ground truth for every item in
`bench/holdout/claims.jsonl`.

## Sources

| id | URL | agency | retrieved | licence | description | items |
|----|-----|--------|-----------|---------|-------------|------:|
| h001 | https://nssdc.gsfc.nasa.gov/planetary/factsheet/ | NASA (GSFC NSSDCA) | 2026-12-14 | public domain (NASA) | Planetary Fact Sheet, metric: table of 20 parameters x 10 bodies (units only in row labels) | 7 |
| h002 | https://nssdc.gsfc.nasa.gov/planetary/factsheet/earthfact.html | NASA (GSFC NSSDCA) | 2026-12-14 | public domain (NASA) | Earth Fact Sheet: bulk/orbital parameters, atmosphere composition | 6 |
| h003 | https://nssdc.gsfc.nasa.gov/planetary/factsheet/moonfact.html | NASA (GSFC NSSDCA) | 2026-12-14 | public domain (NASA) | Moon Fact Sheet: Moon/Earth comparison table, orbit, recession rate | 5 |
| h004 | https://nssdc.gsfc.nasa.gov/planetary/factsheet/marsfact.html | NASA (GSFC NSSDCA) | 2026-12-14 | public domain (NASA) | Mars Fact Sheet: Mars/Earth table, atmosphere, Phobos/Deimos table | 8 |
| h005 | https://www.federalreserve.gov/releases/g17/current/default.htm | Federal Reserve Board | 2026-12-14 | public domain (Federal Reserve Board) | G.17 Industrial Production and Capacity Utilization, October 2026 (text + summary tables) | 6 |
| h006 | https://www.federalreserve.gov/releases/h15/ | Federal Reserve Board | 2026-12-14 | public domain (Federal Reserve Board) | H.15 Selected Interest Rates, daily table Dec 4-10, 2026 | 6 |
| h007 | https://www.federalreserve.gov/monetarypolicy/openmarket.htm | Federal Reserve Board | 2026-12-14 | public domain (Federal Reserve Board) | Open Market Operations: FOMC target rate changes table, 2003-2026 (year shown only as a heading above each block) | 7 |
| h008 | https://www.federalreserve.gov/releases/g19/current/g19.pdf | Federal Reserve Board | 2026-12-14 | public domain (Federal Reserve Board) | **PDF** (all 3 pages). G.19 Consumer Credit, October 2026: growth rates, levels and flows (billions of dollars, units only in headers), terms of credit | 7 |
| h009 | https://www.federalreserve.gov/monetarypolicy/files/fomcprojtabl20241218.pdf | Federal Reserve Board | 2026-12-14 | public domain (Federal Reserve Board) | **PDF** (pages 1-2 of 17). FOMC Summary of Economic Projections, December 2024, Table 1 (medians, central tendencies, ranges) | 5 |
| h010 | https://www.federalreserve.gov/publications/2024-economic-well-being-of-us-households-in-2023-executive-summary.htm | Federal Reserve Board | 2026-12-14 | public domain (Federal Reserve Board) | SHED "Economic Well-Being of U.S. Households in 2023", executive summary (many figures spelled out, e.g. "Sixty-three percent") | 7 |
| h011 | https://www.federalreserve.gov/releases/h41/current/default.htm | Federal Reserve Board | 2026-12-14 | public domain (Federal Reserve Board) | H.4.1 Factors Affecting Reserve Balances, week ended Dec 9, 2026 (millions of dollars; change columns vs prior week and prior year) | 5 |
| h012 | https://www.epa.gov/greenvehicles/greenhouse-gas-emissions-typical-passenger-vehicle | EPA | 2026-12-14 | public domain (EPA) | Greenhouse Gas Emissions from a Typical Passenger Vehicle (per gallon, per mile, per year) | 5 |
| h013 | https://www.epa.gov/facts-and-figures-about-materials-waste-and-recycling/national-overview-facts-and-figures-materials | EPA | 2026-12-14 | public domain (EPA) | National Overview: Facts and Figures on Materials, Wastes and Recycling (2018 MSW; recycling-rate table 1960-2018; GHG benefits table) | 8 |
| h014 | https://www.epa.gov/ghgemissions/sources-greenhouse-gas-emissions | EPA | 2026-12-14 | public domain (EPA) | Sources of Greenhouse Gas Emissions (2022 totals and trends; sector shares are chart images only) | 6 |
| h015 | https://www.epa.gov/ghgemissions/overview-greenhouse-gases | EPA | 2026-12-14 | public domain (EPA) | Overview of Greenhouse Gases (2022 total; gas shares are chart images only; unit explanations) | 4 |
| h016 | https://bjs.ojp.gov/library/publications/criminal-victimization-2023 | DOJ Bureau of Justice Statistics | 2026-12-14 | public domain (BJS/DOJ) | Criminal Victimization, 2023: publication page with highlights | 4 |
| h017 | https://bjs.ojp.gov/document/cv23.pdf | DOJ Bureau of Justice Statistics | 2026-12-14 | public domain (BJS/DOJ) | **PDF** (pages 1-5 of 36). Criminal Victimization, 2023 bulletin: highlights, Tables 1-3 (two-column layout) | 8 |
| h018 | https://www.faa.gov/air_traffic/by_the_numbers | FAA (DOT) | 2026-12-14 | public domain (FAA) | Air Traffic By The Numbers page; the infographic's figures exist only as image alt text, which was kept | 5 |
| h019 | https://www.faa.gov/air_traffic/by_the_numbers/air-traffic-by-the-numbers-FY2024.pdf | FAA (DOT) | 2026-12-14 | public domain (FAA) | **PDF** (pages 5-11 of 61). Air Traffic by the Numbers FY2024: introduction bullets, Section 1 overview table, pilot certificates, commercial flight trends | 9 |
| h020 | https://www.nps.gov/aboutus/national-park-system.htm | National Park Service (DOI) | 2026-12-14 | public domain (NPS) | National Park System: unit count, acreage, list of units by designation | 5 |
| h021 | https://www.nps.gov/aboutus/visitation-numbers.htm | National Park Service (DOI) | 2026-12-14 | public domain (NPS) | Visitation Numbers: recreation visits by year 1904-2024 in a 5-pair-per-row table | 7 |
| h022 | https://www.nimh.nih.gov/health/statistics/mental-illness | NIH (NIMH) | 2026-12-14 | public domain (NIMH/NIH) | Mental Illness statistics (2022 NSDUH; NCS-A adolescents), text plus figure data tables | 6 |
| h023 | https://www.nimh.nih.gov/health/statistics/major-depression | NIH (NIMH) | 2026-12-14 | public domain (NIMH/NIH) | Major Depression statistics (2021 NSDUH), text plus figure data tables | 7 |
| h024 | https://www.nimh.nih.gov/health/statistics/suicide | NIH (NIMH) | 2026-12-14 | public domain (NIMH/NIH) | Suicide statistics: leading causes of death table (2023), rates 2000-2023, methods, 2024 NSDUH | 8 |
| h025 | https://nida.nih.gov/research-topics/trends-statistics/overdose-death-rates | NIH (NIDA) | 2026-12-14 | public domain (NIDA/NIH) | Drug Overdose Deaths: Facts and Figures (CDC WONDER data, 2023) | 7 |
| h026 | https://www.nhc.noaa.gov/climo/ | NOAA (NWS National Hurricane Center) | 2026-12-14 | public domain (NOAA) | Tropical Cyclone Climatology: 1991-2020 season averages, Tables 1-2, Central Pacific table | 6 |
| h027 | https://www.nhc.noaa.gov/aboutsshws.php | NOAA (NWS National Hurricane Center) | 2026-12-14 | public domain (NOAA) | Saffir-Simpson Hurricane Wind Scale table (mph, kt, km/h in one cell) | 4 |
| h028 | https://www.nhc.noaa.gov/data/tcr/AL092024_Helene.pdf | NOAA (NWS National Hurricane Center) | 2026-12-14 | public domain (NOAA) | **PDF** (pages 1-5 and 17-19 of 107). Tropical Cyclone Report: Hurricane Helene (synoptic history; casualty, damage and power-outage statistics, deaths-by-state tables) | 8 |

28 sources from 8 agencies (NASA, Federal Reserve Board, EPA, BJS, FAA, NPS, NIH [NIMH, NIDA], NOAA [NHC]);
5 of them PDFs; 19 with real data tables (h001, h003, h004, h005, h006, h007, h008, h009, h011, h013, h017,
h019, h021, h022-h024, h026-h028). 176 benchmark items.

Attribution notes:
- NIMH and NIDA pages present data from SAMHSA (NSDUH) and CDC (WISQARS, WONDER), which are also federal.
  The NIMH adolescent figures come from a cited journal article (NCS-A); only NIMH's own page text is stored.
- The Helene report cites PowerOutage.US and media reports for some figures. Only NHC's public-domain text is
  stored.
- Images, photos and charts were not stored on any page.

## How the snapshots were made

- Requests: **47 HTTP requests** in total (16 robots.txt and 31 page or PDF requests), no redirects. The
  User-Agent was `SourceProof-bench/0.1 (research benchmark)`. Requests to the same host were at least 1.5 s
  apart. Every page path was checked against the host's robots.txt for both `*` and our User-Agent before it
  was fetched (federalreserve.gov returned 404 for robots.txt, which means no restrictions). No host set a
  Crawl-delay for `*`.
- HTML: a small stdlib `html.parser` extractor. Scripts, styles, navigation, forms and buttons were dropped,
  each table row was joined onto one line with ` | ` between cells, and `<sup>` was rendered as `^` (so
  `10^24 kg`, `^1` footnote marks). Content was restricted to `<main>` (EPA, BJS, NIMH, NIDA, FAA), to
  `div#main` (NPS), or cut with fixed start and end markers (Federal Reserve, NHC, NASA, where the curator's
  contact block at the foot was cut). For the five Federal Reserve HTML pages the page's own `<title>` text was
  added as the first line. For h010 the page's `<h3>Executive Summary</h3>` heading, which sits just before
  the start marker, was added after it. On h018 only, image `alt` text was kept, because the FAA infographic's numbers
  exist only there.
- PDF: `pdftotext -layout` (poppler) on the page ranges listed above, with form feeds replaced by newlines.
  For h028 the two page ranges were concatenated with a blank line between them.
- Extraction artefacts are left in on purpose: footnote letters and digits glued to labels
  (`Total violent crimeb`, `Nonrevolving3`, `Student Loans9`, `7.4 million customers 17 (about ...`),
  two-column PDF text interleaved line by line (h017), layout-aligned PDF tables whose units are only in a
  header (h008 "Billions of dollars", h009 "Percent"), units only in a distant table title (h011 "Millions of
  dollars"), year headings separated from their table rows (h007), a value printed with dots as thousands
  separators (`1983 | 243.619.396`, h021) and a decimal comma (`AI/AN | 19,6`, h022).
- Known source inconsistencies, avoided when writing claims: on h022 the serious-mental-illness figure table
  (e.g. Overall 5.5) does not match the text (6.0%); on h024 the table lists `Alzheimer's Disease 14,034`
  for all ages, which looks truncated.

## Sources tried and not used

No attempt was made to get around any of these. No other User-Agent was tried and no request was retried.

| URL | result |
|-----|--------|
| https://www.cbo.gov/robots.txt | HTTP 403, so CBO was dropped before any page request |
| https://www.huduser.gov/robots.txt | HTTP 202 with an empty body (bot challenge). One page request, https://www.huduser.gov/portal/sites/default/files/pdf/2024-AHAR-Part-1.pdf, had already been sent and also returned 202 with an empty body. HUD was dropped; the fetcher was then changed to drop a host on any robots.txt status other than 200 or 404 |
| https://www.nih.gov/robots.txt | HTTP 403, so the NIH main site (budget page) was dropped. NIMH and NIDA are on separate hosts and allowed the fetch |
| https://www.nhtsa.gov/robots.txt | HTTP 403, so NHTSA was dropped |
| https://www.usmint.gov/robots.txt | HTTP 403, so the U.S. Mint (coin production table) was dropped |
| https://www.uspto.gov/web/offices/ac/ido/oeip/taf/us_stat.htm | HTTP 404 (page moved or removed), so USPTO was not used |
| https://home.treasury.gov/resource-center/data-chart-center/interest-rates/TextView?type=daily_treasury_yield_curve&field_tdr_date_value_month=202611 | HTTP 200, but the yield table loads client-side; the HTML holds only "Loading selected Treasury rates." and notes, so Treasury was not used |

## Item conventions (`bench/holdout/claims.jsonl`)

- Same fields as `bench/claims.jsonl`. Ids are `h001`-`h176`. Item ids and snapshot ids both start with `h`
  but are separate sequences.
- Mix: 77 `supported` (52 exact with `error_type: null`, 25 `rounding_ok`); 81 `mismatch` (entity 17,
  magnitude 16, unit 16, period 16, digit 16); 18 `not_found` (`absent`).
- Claims are written the way a research agent paraphrases: reordered, synonyms, agency names added or dropped,
  spelled-out numbers turned into digits (and the reverse), unit scaling (`6,743,107` millions -> "$6.74
  trillion", `0.3844` x 10^6 km -> "384,000 km", ratio `0.165` -> "16.5%"), and some claims that combine two
  figures. Many come from table cells whose row label and column header are far apart.
- Error items keep the subject and context of a true statement on the page and change only the figure, its
  unit or its period. Every `entity` and `period` item except h141 uses a figure that the same page gives for
  another subject or period; h141 keeps the right figure and attaches it to a year the page does not cover. Most `digit` items transpose two digits; one (h032) is off by one in the last digit.
- `notes` starts with `Source: "<verbatim text>"` (several quotes are separated by ` / `). Each quote is a
  substring of the snapshot once whitespace is collapsed; all 250 quotes were checked by script. Then comes
  `Rounding:`, `Error:`, `Note:` or (for `absent`) `Source (nearest context): ... Absent:` with the reason.

### Labels that could be disputed

- h096 (`absent`): gives females the 6.9 per 1,000 rate that the page reports for males. The page has no
  female figure for that measure, so it is labelled `not_found`; some would call it an `entity` mismatch.
- h141 (`period`): says 61.0% of adults with depression got treatment "in 2022". The figure is for 2021, and
  the page has no 2022 figure, so `not_found` is also defensible.
- h068 (`period`): uses the change from the previous week (+86,873 million) as the change from a year
  earlier. The label is `period`, but the error is also a wrong column.
- h017 (`rounding_ok`): "about 384,000 km" is the semimajor axis (0.3844 x 10^6 km). The page also gives
  378,000 km as the distance at opposition.
- h146 (`period`): 14.2 vs the true 14.1 per 100,000 is a small gap; a matcher with a loose tolerance may
  call it supported.
- h052 (`absent`): there is no 48-month loan series, but 7.4 appears elsewhere on the page in an unrelated
  row.
- h041 (`unit`): "0.75 basis points" where the page has 75 basis points (0.75 percentage point). The label
  is `unit` (wrong unit attached to a correct number), but as a value it is off by a factor of 100, so
  `magnitude` would also be defensible.
