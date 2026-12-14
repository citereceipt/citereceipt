import { test } from "node:test";
import assert from "node:assert/strict";
import { compareValues, isMaterialFigure, parseDates, parseNumbers, roundingTolerance } from "../src/normalize.ts";
import type { NormalizedNumber } from "../src/types.ts";

function one(text: string): NormalizedNumber {
  const nums = parseNumbers(text);
  assert.equal(nums.length, 1, `expected one figure in ${JSON.stringify(text)}, got ${JSON.stringify(nums.map((n) => n.raw))}`);
  return nums[0];
}
const cmp = (a: string, b: string) => compareValues(one(a), one(b));

// --- currency -------------------------------------------------------------

test("currency with suffix: $4.6M", () => {
  const n = one("$4.6M");
  assert.equal(n.value, 4_600_000);
  assert.equal(n.unit, "currency");
  assert.equal(n.currency, "USD");
  assert.equal(n.decimals, 1);
  assert.equal(n.raw, "$4.6M");
});

test("currency with scale word: $4.6 million", () => {
  const n = one("revenue of $4.6 million");
  assert.equal(n.value, 4_600_000);
  assert.equal(n.decimals, 1);
});

test("prefixed and other currencies: US$1.2bn, €14.5M, £300k", () => {
  assert.deepEqual([one("US$1.2bn").value, one("US$1.2bn").currency], [1.2e9, "USD"]);
  assert.deepEqual([one("€14.5M").value, one("€14.5M").currency], [14.5e6, "EUR"]);
  assert.deepEqual([one("£300k").value, one("£300k").currency], [300_000, "GBP"]);
});

test("thousands separators and tiny amounts: $1,032,000 and $0.005", () => {
  assert.equal(one("$1,032,000").value, 1_032_000);
  assert.equal(one("$1,032,000").decimals, 0);
  const tiny = one("$0.005 per 1,000 requests");
  assert.equal(tiny.value, 0.005);
  assert.equal(tiny.decimals, 3);
  assert.equal(tiny.per, "1000 requests");
});

test("currency range $1–3 billion yields two numbers", () => {
  const nums = parseNumbers("a $1–3 billion market");
  assert.equal(nums.length, 2);
  assert.deepEqual(nums.map((n) => n.value), [1e9, 3e9]);
  assert.ok(nums.every((n) => n.unit === "currency" && n.currency === "USD"));
  assert.deepEqual(nums.map((n) => n.bound), ["min", "max"]);
});

test("range with currency on both ends and a rate: $85k–$249k a month", () => {
  const nums = parseNumbers("$85k–$249k a month in cash");
  assert.deepEqual(nums.map((n) => [n.value, n.per]), [[85_000, "month"], [249_000, "month"]]);
});

test("scale suffixes k, K, thousand, M, mm, mn, B, bn, T, trillion", () => {
  assert.equal(one("$5k").value, 5e3);
  assert.equal(one("5K users").value, 5e3);
  assert.equal(one("5 thousand users").value, 5e3);
  assert.equal(one("$7mm").value, 7e6);
  assert.equal(one("$7m").value, 7e6);
  assert.equal(one("$7 mn").value, 7e6);
  assert.equal(one("$2B").value, 2e9);
  assert.equal(one("$2 billion").value, 2e9);
  assert.equal(one("$1.5T").value, 1.5e12);
  assert.equal(one("$1.5 trillion").value, 1.5e12);
});

// --- percent, points, multiples ---------------------------------------------

test("percent: 4.1%, 4.1 percent, 17.3%", () => {
  assert.deepEqual([one("4.1%").value, one("4.1%").unit], [4.1, "percent"]);
  assert.deepEqual([one("4.1 percent").value, one("4.1 percent").unit], [4.1, "percent"]);
  assert.equal(one("Only 17.3% of apps").decimals, 1);
});

test("percentage points are distinguished from percent", () => {
  const pts = one("unemployment rose 2 points");
  const pct = one("unemployment rose 2%");
  assert.equal(pts.unit, "percent");
  assert.equal(pts.qualifier, "percentage points");
  assert.equal(pct.qualifier, undefined);
  assert.equal(compareValues(pct, pts), "incomparable");
  assert.equal(one("a 1.5 percentage point gain").qualifier, "percentage points");
});

test("'points' without a direction word is a plain count", () => {
  const n = one("drew 1,001 HN points");
  assert.equal(n.unit, "count");
  assert.equal(n.value, 1001);
});

test("multiples: 2.4×, 2.4x, 13x", () => {
  for (const s of ["2.4×", "2.4x", "grew 13x"]) assert.equal(one(s).unit, "multiple");
  assert.equal(one("2.4x").value, 2.4);
  assert.equal(cmp("13x", "13%"), "incomparable");
});

// --- counts, durations, rates -------------------------------------------------

test("counts with qualifiers", () => {
  assert.deepEqual([one("1,303 connectors").value, one("1,303 connectors").qualifier], [1303, "connectors"]);
  assert.deepEqual([one("92,429 servers").value, one("92,429 servers").qualifier], [92_429, "servers"]);
  const f = one("1.2M followers");
  assert.deepEqual([f.value, f.unit, f.qualifier], [1_200_000, "count", "followers"]);
});

test("2M+ copies is a lower bound", () => {
  const n = one("sold 2M+ copies");
  assert.deepEqual([n.value, n.bound, n.qualifier, n.approx], [2_000_000, "min", "copies", true]);
});

test("durations are normalized to days", () => {
  assert.deepEqual([one("45 days").value, one("45 days").unit], [45, "duration"]);
  assert.equal(one("3 weeks").value, 21);
  assert.equal(cmp("3 weeks", "21 days"), "equal");
  assert.equal(cmp("45 days", "45 months"), "different");
});

test("measurement units are qualifiers that never cross-compare", () => {
  assert.equal(one("466 acres").qualifier, "acre");
  assert.equal(cmp("466 hectares", "466 acres"), "incomparable");
  assert.equal(cmp("20.6 million gallons per day", "20.6 million barrels of petroleum per day"), "incomparable");
  assert.equal(cmp("1.53 billion short tons", "1.53 billion metric tons"), "incomparable");
  assert.equal(cmp("5 million tons", "5 million metric tons"), "equal");
  assert.equal(cmp("$46,000 per kilogram", "$46,000 per ton"), "incomparable");
  assert.equal(cmp("35.9 quadrillion Btu", "35.9 quads"), "equal");
});

test("rate wording: 'annual rate of' and 'at a monthly rate'", () => {
  assert.equal(one("grew at an annual rate of 0.7 percent").per, "year");
  assert.equal(one("(0.7 percent at a monthly rate)").per, "month");
  assert.equal(cmp("annual rate of 0.7 percent", "0.7 percent at a monthly rate"), "different");
});

test("quarters are dates, not amounts", () => {
  assert.deepEqual(parseNumbers("in the third quarter of 2026 and in Q3 2026"), []);
  const d = parseDates("the third quarter of 2026; Q2 2025");
  assert.deepEqual(d.map((x) => [x.quarter, x.year]), [[3, 2026], [2, 2025]]);
});

test("rates: MRR, ARR, a month, /month, a year", () => {
  assert.deepEqual([one("$548k MRR").per, one("$548k MRR").qualifier], ["month", "MRR"]);
  assert.equal(one("$87k a month").per, "month");
  assert.equal(one("$250k/month").per, "month");
  assert.deepEqual([one("$1M ARR").per, one("$1M ARR").qualifier], ["year", "ARR"]);
  assert.equal(one("$4.6M a year").per, "year");
  assert.equal(one("$137k monthly revenue").per, "month");
  assert.equal(one("MRR of $548k").qualifier, "MRR");
});

test("qualifier words next to figures", () => {
  assert.equal(one("10k downloads").qualifier, "downloads");
  assert.equal(one("50,000 subscribers").qualifier, "subscribers");
  assert.equal(one("320,000 players").qualifier, "players");
  assert.equal(one("$4.2M revenue").qualifier, "revenue");
  assert.equal(one("1.5M users").qualifier, "users");
});

// --- approximation and bounds ----------------------------------------------------

test("approximation words set approx without a bound", () => {
  for (const s of ["about $150k", "approximately $150k", "~$150k", "roughly $150k", "nearly $150k", "almost $150k"]) {
    const n = one(s);
    assert.equal(n.approx, true, s);
    assert.equal(n.bound, undefined, s);
  }
});

test("bound words set min or max", () => {
  for (const s of ["over $1M", "more than $1M", "at least $1M", ">$1M", "$1M-plus", "400k+"]) assert.equal(one(s).bound, "min", s);
  for (const s of ["under $1M", "less than $1M", "up to 45 days", "fewer than 10 users", "≤6 months"]) assert.equal(one(s).bound, "max", s);
});

// --- things that are not amounts ----------------------------------------------------

test("years, dates and ordinals are never amounts", () => {
  assert.deepEqual(parseNumbers("In 2025 the firm moved"), []);
  assert.deepEqual(parseNumbers("on 14 Dec 2026"), []);
  assert.deepEqual(parseNumbers("on Dec 14, 2026"), []);
  assert.deepEqual(parseNumbers("in 2025–26"), []);
  assert.deepEqual(parseNumbers("the 3rd launch and the 21st"), []);
  assert.deepEqual(parseNumbers("by mid-2026"), []);
});

test("years remain available as dates", () => {
  const d = parseDates("Launched in March 2025; closed 14 Dec 2026; FY2024");
  assert.deepEqual(d.map((x) => [x.year, x.month ?? null, x.day ?? null]), [[2025, 3, null], [2026, 12, 14], [2024, null, null]]);
});

test("a year written as a dollar amount is an amount", () => {
  assert.equal(one("it costs $2025").value, 2025);
});

test("version numbers, phone numbers and model names are skipped", () => {
  assert.deepEqual(parseNumbers("upgrade to v1.32 now"), []);
  assert.deepEqual(parseNumbers("release 1.2.3 is out"), []);
  assert.deepEqual(parseNumbers("call 555-123-4567 or +1 (555) 123-4567"), []);
  assert.deepEqual(parseNumbers("an F-16 and GPT-4 and B2B"), []);
  assert.deepEqual(parseNumbers("Base44 and 1Lookup"), []);
});

test("figures inside URLs and domains are ignored", () => {
  assert.deepEqual(parseNumbers("see https://marclou.com/p/i-made-1-032-000-in-2025 today"), []);
  assert.deepEqual(parseNumbers("[ARR Club](https://www.arr.club/signal/postiz-passed-400k-mrr-growing-28x-in-a-year)"), []);
  assert.deepEqual(parseNumbers("reported by 80.lv and fly.pieter.com"), []);
  const nums = parseNumbers("$548k MRR ([TrustMRR](https://trustmrr.com/startup/postiz-2025))");
  assert.deepEqual(nums.map((n) => n.raw), ["$548k"]);
});

test("labels such as 'day 13' and list markers are not figures", () => {
  assert.deepEqual(parseNumbers("On day 13 he posted"), []);
  assert.deepEqual(parseNumbers("1. First item"), []);
});

test("offsets point at the figure", () => {
  const text = "Postiz reached $548k MRR.";
  const n = one(text);
  assert.equal(text.slice(n.start, n.end), "$548k");
});

test("European format 1.234,5 is read as 1234.5", () => {
  const n = one("1.234,5 EUR");
  assert.equal(n.value, 1234.5);
  assert.equal(n.currency, "EUR");
});

// --- compareValues ---------------------------------------------------------------------

test("equal values", () => {
  assert.equal(cmp("$4.6M", "$4,600,000"), "equal");
  assert.equal(cmp("4.1%", "4.1 percent"), "equal");
});

test("rounded within claimed precision: $4.6M vs $4,612,000", () => {
  assert.equal(cmp("$4.6M", "$4,612,000"), "rounded_equal");
});

test("rounding outside claimed precision is different: $4.6M vs $4,712,000", () => {
  assert.equal(cmp("$4.6M", "$4,712,000"), "different");
  assert.equal(cmp("$4.6M", "$4,480,000"), "different");
});

test("a truncated figure is neither support nor contradiction: $61,600 vs $61,600.6", () => {
  assert.equal(cmp("$61,600", "$61,600.6"), "incomparable");
  assert.equal(cmp("$4.6M", "$4,662,000"), "incomparable");
});

test("approximate claims get a little extra room: about $150k vs $151,234", () => {
  assert.equal(cmp("about $150k", "$151,234"), "rounded_equal");
  assert.equal(cmp("$150k", "$151,234"), "different");
});

test("$1M vs $1,032,000 is rounded_equal only when approximate or a lower bound", () => {
  assert.notEqual(cmp("$1M", "$1,032,000"), "rounded_equal");
  assert.notEqual(cmp("$1M", "$1,032,000"), "equal");
  assert.equal(cmp("about $1M", "$1,032,000"), "rounded_equal");
  assert.equal(cmp("over $1M", "$1,032,000"), "rounded_equal");
});

test("one-digit change is different", () => {
  assert.equal(cmp("$4.8M", "$4.6M"), "different");
  assert.equal(cmp("$549k", "$548,123"), "different");
  assert.equal(cmp("about $4.7M", "$4.6M"), "different");
});

test("x1000 magnitude is different", () => {
  assert.equal(cmp("$4.6B", "$4.6M"), "different");
  assert.equal(cmp("4.6k users", "4.6M users"), "different");
});

test("units, currencies and qualifiers that differ are incomparable", () => {
  assert.equal(cmp("$4.6M", "€4.6M"), "incomparable");
  assert.equal(cmp("$4.6M", "4.6M users"), "incomparable");
  assert.equal(cmp("2M users", "2M downloads"), "incomparable");
  assert.equal(cmp("4.1%", "4.1 million"), "incomparable");
});

test("monthly vs annual is different, not equal", () => {
  assert.equal(cmp("$87k a month", "$1M ARR"), "different");
  assert.equal(cmp("$87k a month", "$87k a year"), "different");
  assert.equal(cmp("$87k MRR", "$87k a month"), "equal");
});

test("lower bounds: over $1M is supported by $1.03M and contradicted by $0.9M", () => {
  assert.equal(cmp("over $1M", "$1.03M"), "rounded_equal");
  assert.equal(cmp("over $1M", "$0.9M"), "different");
  assert.equal(cmp("over $1M", "$1B"), "incomparable"); // far above: true but not evidence of this figure
});

test("upper bounds: up to 45 days", () => {
  assert.equal(cmp("up to 45 days", "40 days"), "rounded_equal");
  assert.equal(cmp("up to 45 days", "50 days"), "different");
});

test("exact claim against a bounded source", () => {
  // a one-significant-digit claim restating the bound ("1M copies" for "over a million copies")
  assert.equal(cmp("$1M", "over $1M"), "rounded_equal");
  assert.equal(cmp("$1.2M", "over $1.2M"), "incomparable");
  assert.equal(cmp("$1M", "under $1M"), "incomparable");
  assert.equal(cmp("$0.8M", "over $1M"), "different");
});

test("a source less precise than the claim is not a contradiction", () => {
  assert.equal(cmp("$4.61M", "$4.6M"), "incomparable");
});

test("rounding tolerance follows written precision", () => {
  assert.ok(Math.abs(roundingTolerance(one("$4.6M")) - 50_000) < 1);
  assert.ok(Math.abs(roundingTolerance(one("4.1%")) - 0.05) < 1e-6);
});

// --- fix round 1: ranges, word numbers, noise ---------------------------------

const brief = (text: string, words = false) =>
  parseNumbers(text, { words }).map((n) => ({ raw: n.raw, value: n.value, unit: n.unit, role: n.rangeRole, qualifier: n.qualifier }));

test("scale propagates to the first value of a range: 'around 1.8 to 2 million copies' and '~1.8–2M copies'", () => {
  for (const t of ["around 1.8 to 2 million copies", "~1.8–2M copies"]) {
    const [a, b] = brief(t);
    assert.deepEqual([a.value, a.role, a.qualifier], [1_800_000, "from", "copies"], t);
    assert.deepEqual([b.value, b.role], [2_000_000, "to"], t);
  }
});

test("a range keeps its unit on both ends: '~1–2 weeks'", () => {
  const [a, b] = brief("~1–2 weeks");
  assert.deepEqual([a.unit, a.value, a.role], ["duration", 7, "from"]);
  assert.deepEqual([b.unit, b.value, b.role], ["duration", 14, "to"]);
});

test("word numbers are parsed only when asked for", () => {
  assert.deepEqual(parseNumbers("over a million copies in two weeks"), []);
  const [copies, weeks] = parseNumbers("over a million copies in two weeks", { words: true });
  assert.deepEqual([copies.value, copies.bound, copies.qualifier, copies.word], [1_000_000, "min", "copies", true]);
  assert.deepEqual([weeks.unit, weeks.value], ["duration", 14]);
  const got = brief("a billion dollars, half of users, a dozen apps, five times its revenue", true);
  assert.deepEqual(got.map((n) => [n.unit, n.value]), [["currency", 1e9], ["percent", 50], ["count", 12], ["multiple", 5]]);
  assert.equal(one("5x ARR").unit, "multiple");
  // "first half of 2026" is a period and "two-week" an adjective
  assert.deepEqual(brief("first half of 2026 and a two-week sprint", true), []);
});

test("'mil' is a million only after a currency: US$64mil", () => {
  const [usd, thick] = parseNumbers("US$64mil and 64 mil thick");
  assert.deepEqual([usd.value, usd.currency], [64_000_000, "USD"]);
  assert.equal(thick.value, 64);
});

test("a 'margins' word marks a percentage as a margin", () => {
  assert.equal(one("95% profit margins").qualifier, "margin");
});

test("section, version and rule numbers are not figures", () => {
  assert.deepEqual(parseNumbers("See section 4.1(a), v2.3, Rule 10b-5 and § 12."), []);
});

test("a number that is part of a name is not a figure: 'developer Lemorion 1224, passed 1 million'", () => {
  assert.deepEqual(brief("made by solo developer Lemorion 1224, passed 1 million copies").map((n) => n.value), [1_000_000]);
});

test("a footnote marker glued to a grouped figure is dropped: '$61,600.6 While'", () => {
  assert.deepEqual(brief("teachers was $61,600.6 While salaries differ").map((n) => n.value), [61_600]);
  assert.equal(one("1,234.5 tons").value, 1234.5);
});

test("bare small counts are not material figures", () => {
  const material = (t: string) => parseNumbers(t).map(isMaterialFigure);
  assert.deepEqual(material("2 founders"), [false]);
  assert.deepEqual(material("12 founders"), [true]);
  assert.deepEqual(material("3 weeks"), [true]);
  assert.deepEqual(material("$5"), [true]);
  assert.deepEqual(material("4.5"), [true]);
});
