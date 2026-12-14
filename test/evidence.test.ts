import { test } from "node:test";
import assert from "node:assert/strict";
import { findEvidence, MAX_PASSAGE_CHARS, MAX_PASSAGES } from "../src/evidence.ts";

const ev = (claim: string, page: string) => findEvidence({ text: claim }, page);
const onPage = (claim: string, page: string) => ev(claim, page).figures.map((f) => f.found);

test("single-digit number words before a unit or scale word are found", () => {
  assert.deepEqual(onPage("The pilot ran for 8 months.", "The pilot ran for eight months before the full launch."), [true]);
  assert.deepEqual(onPage("Acme had 8 million users.", "Acme now has eight million users."), [true]);
  assert.deepEqual(onPage("Acme had 2 billion rows.", "Acme stores two billion rows."), [true]);
  assert.deepEqual(onPage("Sales rose 5%.", "Sales rose five percent."), [true]);
  assert.deepEqual(onPage("Output grew 3 times over.", "Output grew three times over the decade."), [true]);
  assert.deepEqual(onPage("The project took 4 years.", "The project took four years."), [true]);
  // A different number word is not a match.
  assert.deepEqual(onPage("The pilot ran for 9 months.", "The pilot ran for eight months before the full launch."), [false]);
  assert.deepEqual(onPage("Acme had 7 million users.", "Acme now has eight million users and 17 staff."), [false]);
});

test('"One Year" on the page matches "under 12 months" in the claim', () => {
  const page = "From Zero To $1M ARR In One Year\n\nHow Acme grew its revenue.";
  assert.deepEqual(onPage("Under 12 months", page), [true]);
  const e = ev("Acme reached $1M ARR in under 12 months.", page);
  assert.deepEqual(e.figures.map((f) => [f.raw, f.found]), [["$1M", true], ["12 months", true]]);
  assert.match(e.passages[0].text, /One Year/);
});

test('"three years and nine months" on the page matches "~45 months"', () => {
  const e = ev("The build took ~45 months.", "Construction took three years and nine months in total.");
  assert.deepEqual(e.figures.map((f) => f.found), [true]);
  assert.match(e.passages[0].text, /three years and nine months/);
  assert.deepEqual(onPage("The build took 45 months.", "It took 3 years, 9 months."), [true]);
  assert.deepEqual(onPage("The build took 40 months.", "Construction took three years and nine months in total."), [false]);
});

test("durations convert between years, months, weeks and days", () => {
  assert.deepEqual(onPage("The trial lasted 18 months.", "The trial lasted 1.5 years."), [true]);
  assert.deepEqual(onPage("The trial lasted 2 years.", "The trial lasted 24 months."), [true]);
  assert.deepEqual(onPage("Recovery took 6 weeks.", "Recovery took 42 days."), [true]);
  assert.deepEqual(onPage("By month 8 the team had shipped.", "In the eighth month the team shipped."), [true]);
  assert.deepEqual(onPage("The trial lasted 30 months.", "The trial lasted 2 years."), [false]);
});

test("figures match at any unit scale; table passages carry the header and caption", () => {
  const rows = Array.from({ length: 60 }, (_, i) => `Item ${i} | ${1000 + i} | ${900 + i}`).join("\n");
  const page = `Income statement\nMillions of dollars\nLine | 2024 | 2023\n${rows}\nRevenue | 4,600 | 3,900\n`;
  const e = ev("Revenue was $4.6 billion in 2024.", page);
  assert.equal(e.figures[0].found, true);
  const p = e.passages[0].text;
  assert.ok(p.length <= MAX_PASSAGE_CHARS);
  assert.match(p, /^Income statement\nMillions of dollars\nLine \| 2024 \| 2023\n…\n/, p);
  assert.match(p, /Revenue \| 4,600 \| 3,900\nCell 4,600: row "Revenue", column "2024"$/);
});

test("a multi-row table header is kept whole, down to the first data row", () => {
  const rows = Array.from({ length: 40 }, (_, i) => `Item ${i} | ${1000 + i} | + ${i} | - ${i + 5}`).join("\n\n");
  const page = [
    "Millions of dollars",
    "Assets | Week ended Dec 9, 2026 | Change from week ended",
    "Dec 2, 2026 | Dec 10, 2025",
    rows,
    "Mortgage-backed securities | 1,869,590 | 0 | - 184,075",
  ].join("\n\n");
  const p = ev("Holdings fell by $184 billion from a year earlier.", page).passages[0].text;
  assert.ok(p.length <= MAX_PASSAGE_CHARS);
  assert.match(p, /Assets \| Week ended Dec 9, 2026 \| Change from week ended\nDec 2, 2026 \| Dec 10, 2025\n…\n/, p);
  assert.match(p, /Mortgage-backed securities \| 1,869,590 \| 0 \| - 184,075\n/);
});

test("a matched cell is labelled with its row and column; the column only when the header lines up", () => {
  const planets = [
    "| MERCURY | VENUS | URANUS | NEPTUNE",
    "Mass (10^24kg) | 0.330 | 4.87 | 86.8 | 102",
    "Orbital Period (days) | 88.0 | 224.7 | 30,589 | 59,800",
  ].join("\n\n");
  const p = ev("Neptune takes about 30,589 days to orbit the Sun.", planets).passages[0].text;
  assert.match(p, /\nCell 30,589: row "Orbital Period \(days\)", column "URANUS"$/, p);
  // Header with fewer cells than the row (merged columns): row only, never a guessed column.
  const merged = ["Item | Week ended | Change", "Dec 2 | Dec 10", "Securities | 1,869,590 | 0 | - 184,075"].join("\n\n");
  assert.match(ev("Holdings were $1.87 trillion.", merged).passages[0].text, /\nCell 1,869,590: row "Securities"$/);
  // Prose is not labelled.
  assert.doesNotMatch(ev("Acme had 42 staff.", "Acme had 42 staff in 2025.").passages[0].text, /Cell /);
});

test("calendar dates are figures, found in any common format and checked for the year", () => {
  for (const page of [
    "1 | Jun 20 | Aug 11 | Sep 1",
    "The first hurricane forms on 11 August on average.",
    "Average date: August 11th.",
    "Date: 8/11/2026",
    "Date: 11.08.2026",
    "Date: 2026/08/11",
    "Opens 11-Aug-26",
    "Season window Aug 9–11, 2026",
  ]) {
    assert.deepEqual(onPage("The first hurricane forms by August 11.", page), [true], page);
  }
  assert.deepEqual(onPage("The first hurricane forms by August 11.", "1 | Jun 20 | Aug 12 | Sep 1"), [false]);
  assert.deepEqual(onPage("The release was dated December 9, 2026.", "Released Dec 9, 2025."), [false]);
  assert.deepEqual(onPage("The release was dated December 9, 2026.", "Released Dec 9."), [true]);
  // Years alone and month-year mentions are still not figures.
  assert.deepEqual(ev("It launched in March 2025.", "It launched in April 2024.").figures, []);
  // Beside an amount, a date is context: finding it must not hide that the amount is missing.
  const asOf = ev("The 10-year rate was 4.07% on December 10, 2026.", "Rates on December 10, 2026: 10-year 4.14%.");
  assert.deepEqual(asOf.figures.map((f) => [f.raw, f.found]), [["4.07%", false]]);
});

test("at most 3 passages per claim, each at most 700 characters", () => {
  const para = (n: number) => `Section ${n}. ` + "Background text about the market and its many participants. ".repeat(12) + `Acme had 42 staff in year ${n}. `;
  const page = Array.from({ length: 10 }, (_, i) => para(i)).join("\n\n");
  const e = ev("Acme had 42 staff.", page);
  assert.equal(MAX_PASSAGES, 3);
  assert.equal(e.passages.length, 3);
  assert.ok(e.passages.every((p) => p.text.length <= MAX_PASSAGE_CHARS && /42 staff/.test(p.text)));
});

test("a claim without figures gets the passages sharing the most words with it", () => {
  const page = "Weather report for the week.\n\nAcme opened a new research laboratory in Lisbon this spring.\n\nOther news follows.";
  const e = ev("Acme opened a research laboratory in Lisbon.", page);
  assert.equal(e.figures.length, 0);
  assert.match(e.passages[0].text, /research laboratory in Lisbon/);
  assert.equal(ev("Totally unrelated words here.", page).passages.length, 0);
});
