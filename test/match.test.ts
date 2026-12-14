import { test } from "node:test";
import assert from "node:assert/strict";
import { contrastsWith, evidenceQuote, looksLikeSlip, matchClaim } from "../src/match.ts";
import { parseNumbers } from "../src/normalize.ts";

const BLS = `The Employment Situation — June 2025

The unemployment rate edged down to 4.1 percent in June 2025, and the number of unemployed people was 7.0 million.
The youth unemployment rate rose to 10.4 percent. Total nonfarm payroll employment increased by 147,000 in June.
Average hourly earnings rose by 0.2 percent to $36.30.`;

const STARTUPS = `Postiz, a solo-run social scheduler, reported $548,123 MRR in December 2026, read from Stripe.
Acme, a competitor in the same market, reported $120k MRR.
1Lookup collected $4,612,000 in cash over the past 12 months.
Base44 reached $1M ARR three weeks after launch and sold to Wix for about $80M in June 2025. The company launched in January 2025.
Zigpoll's annual recurring revenue was $1.03M ARR. Halo AI grew to $151,234 a month by December 2025.
Megabonk sold 1M copies in two weeks. Mewgenics reached 600k wishlists.`;

const v = (text: string, source: string, extra: Record<string, unknown> = {}) => matchClaim({ text, ...extra }, source);

// --- supported ---------------------------------------------------------------

test("exact figure in matching context is supported", () => {
  const r = v("US unemployment was 4.1% in June 2025", BLS);
  assert.equal(r.verdict, "supported");
  assert.equal(r.method, "exact");
  assert.ok(r.confidence > 0.7 && r.confidence <= 1);
  assert.equal(r.found?.value, 4.1);
});

test("rounded figure within the claimed precision is supported", () => {
  const r = v("1Lookup collected $4.6M in cash over the past 12 months", STARTUPS);
  assert.equal(r.verdict, "supported");
  assert.equal(r.method, "rounded");
});

test("approximate claim is supported with extra tolerance", () => {
  const r = v("Halo AI made about $150k a month in December 2025", STARTUPS);
  assert.equal(r.verdict, "supported");
});

test("supported result carries a short evidence quote with a char location", () => {
  const r = v("Postiz reported $548k MRR", STARTUPS);
  assert.equal(r.verdict, "supported");
  assert.ok(r.evidence);
  assert.ok(r.evidence!.quote.length <= 300);
  assert.match(r.evidence!.quote, /548,123/);
  assert.match(r.evidence!.location, /^char \d+$/);
  const at = Number(r.evidence!.location.slice(5));
  assert.equal(STARTUPS.slice(at, at + 8), "$548,123");
});

test("count with scale word matches a written-out number", () => {
  assert.equal(v("Payroll employment increased by 147 thousand", BLS).verdict, "supported");
});

test("lower bound claim is supported by a larger figure", () => {
  assert.equal(v("Zigpoll passed over $1M ARR", STARTUPS).verdict, "supported");
});

test("a claim with several figures is supported only if all are", () => {
  assert.equal(v("Base44 reached $1M ARR and sold to Wix for about $80M", STARTUPS).verdict, "supported");
  assert.notEqual(v("Base44 reached $1M ARR and sold to Wix for about $90M", STARTUPS).verdict, "supported");
});

test("caller-supplied keywords count as context", () => {
  const src = "Row: Postiz | 548,123 | monthly";
  const r = matchClaim({ text: "548,123", keywords: ["Postiz"] }, src);
  assert.equal(r.verdict, "supported");
});

test("caller-supplied value is used as the figure to check", () => {
  const r = matchClaim({ text: "Postiz reported $548k MRR and 12 staff", value: 548000, unit: "currency" }, STARTUPS);
  assert.equal(r.verdict, "supported");
  assert.equal(r.claimed?.value, 548000);
});

test("date claims: 'launched in January 2025' is supported by a nearby date", () => {
  assert.equal(v("Base44 launched in January 2025", STARTUPS).verdict, "supported");
});

// --- injected errors -----------------------------------------------------------------

test("one-digit change is caught as a mismatch quoting the source", () => {
  const r = v("US unemployment was 4.2% in June 2025", BLS);
  assert.equal(r.verdict, "mismatch");
  assert.equal(r.found?.value, 4.1);
  assert.match(r.reason, /4\.1 percent/);
  assert.ok(r.evidence && r.evidence.quote.includes("4.1 percent"));
});

test("one-digit change in a currency figure is not supported", () => {
  const r = v("Postiz reported $549k MRR", STARTUPS);
  assert.equal(r.verdict, "mismatch");
});

test("x1000 magnitude error is caught", () => {
  const r = v("1Lookup collected $4.6B in cash over the past 12 months", STARTUPS);
  assert.notEqual(r.verdict, "supported");
  assert.equal(r.verdict, "mismatch");
});

test("decimal-place error is caught", () => {
  assert.notEqual(v("US unemployment was 41% in June 2025", BLS).verdict, "supported");
});

test("rounding outside the claimed precision is not supported", () => {
  assert.notEqual(v("1Lookup collected $4.7M in cash over the past 12 months", STARTUPS).verdict, "supported");
});

test("percent vs percentage points is not supported", () => {
  const src = "The unemployment rate rose 2% over the year.";
  assert.notEqual(v("The unemployment rate rose 2 points over the year", src).verdict, "supported");
  const src2 = "The unemployment rate rose 2 percentage points over the year.";
  assert.notEqual(v("The unemployment rate rose 2% over the year", src2).verdict, "supported");
});

test("the right number on the wrong entity is not supported", () => {
  const r = v("Acme reported $548k MRR", STARTUPS);
  assert.notEqual(r.verdict, "supported");
  const y = v("Youth unemployment was 4.1% in June 2025", BLS);
  assert.notEqual(y.verdict, "supported");
});

test("an entity the source never mentions is not supported (the figure alone needs review)", () => {
  const r = v("Gumroad reported $548k MRR", STARTUPS);
  assert.equal(r.verdict, "needs_review");
  assert.match(r.reason, /never mentions Gumroad/);
  assert.ok(r.evidence && r.evidence.quote.includes("$548,123"));
});

test("monthly vs annual is not supported", () => {
  assert.notEqual(v("Postiz reported $548k ARR", STARTUPS).verdict, "supported");
  assert.notEqual(v("Zigpoll made $1.03M a month", STARTUPS).verdict, "supported");
});

test("$87k a month is not supported by a source saying $1M ARR", () => {
  const src = "fly.pieter.com hit $1M ARR in 17 days.";
  assert.notEqual(v("fly.pieter.com made $87k a month", src).verdict, "supported");
});

test("an annual claim can be scaled from an explicit monthly source figure", () => {
  const src = "fly.pieter.com peaked at $87k MRR in March 2025.";
  const r = v("fly.pieter.com reached about $1M ARR in March 2025", src);
  assert.equal(r.verdict, "supported");
  assert.equal(r.method, "scaled");
  assert.ok(r.confidence <= 0.6);
});

test("wrong year is not supported", () => {
  const r = v("US unemployment was 4.1% in June 2024", BLS);
  assert.notEqual(r.verdict, "supported");
  assert.match(r.reason, /date/);
});

test("wrong month for a dated figure is not supported", () => {
  assert.notEqual(v("Halo AI grew to about $150k a month by March 2025", STARTUPS).verdict, "supported");
});

test("a year in the source is never matched as an amount", () => {
  const src = "Polsia was founded in 2025 and its revenue grew quickly.";
  assert.notEqual(v("Polsia revenue was $2,025", src).verdict, "supported");
  assert.notEqual(v("Polsia had 2,025 customers", src).verdict, "supported");
});

test("figures inside URLs in the source are ignored", () => {
  const src = "Postiz revenue details: https://trustmrr.com/startup/postiz-548k-mrr and more at the link.";
  assert.equal(v("Postiz reported $548k MRR", src).verdict, "not_found");
});

test("a matching number in an unrelated context is not supported", () => {
  const src = "The stadium seats 80,000 fans. Separately, Wix reported strong quarterly results driven by its editor.";
  assert.notEqual(v("Base44 had 80,000 users when Wix bought it", src).verdict, "supported");
});

test("the same number with a different qualifier is not supported", () => {
  const src = "Megabonk reached 1M wishlists before launch.";
  assert.notEqual(v("Megabonk sold 1M copies", src).verdict, "supported");
});

test("absent figure is not_found", () => {
  const r = v("Mewgenics sold 3M copies", STARTUPS);
  assert.notEqual(r.verdict, "supported");
});

test("lower bound contradicted by a smaller figure", () => {
  const src = "Zigpoll's annual recurring revenue was $0.9M ARR at the time.";
  const r = v("Zigpoll had over $1M ARR", src);
  assert.notEqual(r.verdict, "supported");
});

test("wrong date in a date claim is not supported", () => {
  const r = v("Base44 launched in March 2025", STARTUPS);
  assert.notEqual(r.verdict, "supported");
});

// --- general properties ------------------------------------------------------------

test("empty source text gives not_found with low confidence", () => {
  const r = v("Postiz reported $548k MRR", "   ");
  assert.equal(r.verdict, "not_found");
  assert.ok(r.confidence <= 0.3);
});

test("claims without figures or dates are not_found", () => {
  assert.equal(v("Postiz is a scheduler", STARTUPS).verdict, "not_found");
});

test("matching is deterministic", () => {
  const a = v("Postiz reported $548k MRR", STARTUPS);
  const b = v("Postiz reported $548k MRR", STARTUPS);
  assert.deepEqual(a, b);
});

test("results never echo the source owner field and keep confidence in range", () => {
  for (const t of ["US unemployment was 4.1% in June 2025", "Acme reported $548k MRR", "Mewgenics sold 3M copies"]) {
    const r = v(t, BLS + "\n" + STARTUPS);
    assert.equal("source" in r, false);
    assert.ok(r.confidence >= 0 && r.confidence <= 1);
    assert.ok(r.reason.length > 0);
  }
});

test("evidenceQuote stays within 300 chars and cuts at word boundaries", () => {
  const words = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ");
  const text = words + " the figure $4.6M sits here " + words;
  const at = text.indexOf("$4.6M");
  const q = evidenceQuote(text, at, at + 5);
  assert.ok(q.quote.length <= 300);
  assert.match(q.quote, /\$4\.6M/);
  assert.match(q.quote, /^…word\d+ /);
  assert.match(q.quote, / word\d+…$/);
  assert.equal(q.location, `char ${at}`);
});

test("looksLikeSlip spots digit and magnitude slips", () => {
  const [a, b, c, d] = parseNumbers("$4.6M $4.8M $4.6B $1M");
  assert.equal(looksLikeSlip(a, b), true);
  assert.equal(looksLikeSlip(a, c), true);
  assert.equal(looksLikeSlip(a, d), false);
});

test("a figure in a contrasting quantity (farm-level vs retail) does not support the claim", () => {
  const src = "Egg prices are forecast to decrease 29.5 percent in 2026. Farm-level egg prices are forecast to decrease by 81.9 percent in 2026.";
  assert.notEqual(v("Retail egg prices are forecast to fall 81.9% in 2026.", src).verdict, "supported");
  assert.equal(v("Farm-level egg prices are forecast to fall 81.9% in 2026.", src).verdict, "supported");
  assert.equal(contrastsWith("U.S. imports of cobalt", "Exports 4,080 3,430"), true);
  assert.equal(contrastsWith("U.S. imports of cobalt", "Imports and exports both rose"), false);
});

test("a list item owned by a neighbouring figure does not support the claim", () => {
  const src = "Employment-based insurance covered 53.7 percent of the population, followed by Medicaid (18.9 percent), direct-purchase coverage (10.2 percent), TRICARE (2.6 percent), and VA coverage (1.0 percent).";
  assert.notEqual(v("Direct-purchase coverage covered 2.6% of people in 2023.", src).verdict, "supported");
  assert.equal(v("Direct-purchase coverage covered 10.2% of people.", src).verdict, "supported");
});

test("a table row beats a prose sentence that names the entity only in a list", () => {
  const src = [
    "In 2023, about 4,178 billion kWh of electricity were generated at utility-scale electricity generation facilities. About 60% of this electricity generation was from fossil fuels—coal, natural gas, petroleum, and other gases.",
    "",
    "U.S. utility-scale electricity generation by source, amount, and share of total in 2023",
    "",
    "Energy source | Billion kWh | Share of total",
    "",
    "Natural gas | 1,802 | 43.1%",
    "",
    "Coal | 675 | 16.2%",
  ].join("\n");
  assert.equal(v("Natural gas accounted for 43.1% of U.S. utility-scale electricity generation in 2023.", src).verdict, "supported");
  assert.equal(v("Coal supplied 16.2% of U.S. utility-scale electricity generation in 2023.", src).verdict, "supported");
});

test("a daily rate in the same sentence does not block a matching total", () => {
  const src = "In 2025, the United States consumed an average of about 20.6 million barrels of petroleum per day, or a total of about 7.52 billion barrels of petroleum.";
  assert.equal(v("The United States used roughly 7.5 billion barrels of petroleum in 2025.", src).verdict, "supported");
});

test("a date attached to a comparison figure is not the claimed figure's date", () => {
  const src = "At 4-year institutions, average tuition and fees in 2022–23 were\n\n$40,700 for private nonprofit institutions, which was 8 percent higher than $37,600 in 2012–13.";
  assert.equal(v("Average tuition and fees at private nonprofit 4-year institutions were $40,700 in 2022–23.", src).verdict, "supported");
  assert.notEqual(v("Average tuition and fees at private nonprofit 4-year institutions were $37,600 in 2022–23.", src).verdict, "supported");
});

// --- fix round 1: false alarms (change B) -----------------------------------

const TYPINGMIND = `TypingMind: $1M in revenue

November 2024

Today, I checked our PnL and found that TypingMind has reached $1M in revenue in the last 12 months. So, I thought this would be an excellent chance to share a recap and some updates!

20 months to reach $1M

I launched TypingMind in March 2023 (and made $22K in the first 7 days). So, it took me 20 months to reach $1M.`;

test("c27: an exact '20 months to reach $1M' beats the nearer '12 months'", () => {
  const r = v("Product (team): TypingMind; Speed to pace: ~20 months to $1M of trailing-12-month revenue, reached Nov 2024", TYPINGMIND, { keywords: ["TypingMind"] });
  assert.notEqual(r.verdict, "mismatch");
  assert.equal(r.verdict, "supported");
});

test("c134: a range '~1.8–2M copies' matches 'around 1.8 to 2 million copies'", () => {
  const src = "As for the most important metric for most game developers – the number of units sold – Schedule I is currently estimated to have sold around 1.8 to 2 million copies, effectively making TVGS an overnight millionaire.";
  const r = v("Game (team): Schedule I; Revenue claim (type, date): ~1.8–2M copies in its first week", src, { keywords: ["Schedule I"] });
  assert.equal(r.verdict, "supported");
});

test("c150: '~1–2 weeks' keeps its unit across the range", () => {
  const src = "Only two weeks after its launch on May 1, Gambonanza sold over 200,000 units across all platforms, becoming a massive hit for its solo developer.";
  const r = v("Game (team): Gambonanza; Speed: ~1–2 weeks", src, { keywords: ["Gambonanza"] });
  assert.notEqual(r.verdict, "mismatch");
  assert.equal(r.verdict, "supported");
});

test("c160: '$10M in total revenue' is a different metric from '29 months to his first $1M'", () => {
  const src = "My complete $10M journey | Justin Welsh\n\nA few weeks ago, my business passed $10M in total revenue, five years and nine months after launching. Of course, I never expected this success.";
  const r = v("Business (team): Justin Welsh; Speed: 29 months to his first $1M, before 2025", src, { keywords: ["Justin Welsh"] });
  assert.notEqual(r.verdict, "mismatch");
});

test("c223: '$1B in ad spend' is not the metric of '$1,000 of Apple Search Ads buys 265–445 installs'", () => {
  const src = "Global benchmarks come from AppTweak's Campaign Manager benchmark: nearly 3,500 apps, 50,000 campaigns and $1B in ad spend across 38 countries and all four Apple Ads placements. The average cost per install in the U.S. was $3.10.";
  const r = v("At $2.24–$3.77 per install, $1,000 of Apple Search Ads buys about 265–445 iPhone installs.", src);
  assert.notEqual(r.verdict, "mismatch");
});

test("a valuation in a headline supports 'Modal at $15.75B'", () => {
  const src = "AI cloud startup Modal raises $750M at $15.75B valuation\n\nThe round was led by existing investors.";
  const r = v("Modal at $15.75B", src);
  assert.equal(r.verdict, "supported");
  const wrong = v("Modal raised $750M at a $17.5B valuation", src);
  assert.notEqual(wrong.verdict, "supported");
});

test("a mismatch needs the same subject and metric: a different figure for another kind of quantity is no mismatch", () => {
  const src = "Meccha Chameleon, made and published by solo developer Lemorion 1224, passed 1 million copies sold on Steam after launching on June 9, 2026.";
  assert.notEqual(v("Game (team): Meccha Chameleon; Revenue claim: 500k copies in its first week", src, { keywords: ["Meccha Chameleon"] }).verdict, "mismatch");
});

test("the claimed value stated elsewhere for the subject rules out a mismatch (page reporting a figure over time)", () => {
  const src = "1Lookup Passed $3M ARR as a Solo-Founder API\n\nThe business crossed $1.5 million ARR in 2023 to 2024, then reached about $3.2 million ARR in 2025 to 2026.";
  const r = v("Product (team): 1Lookup; Speed: Multi-year; passed $1.5M ARR in 2023–24", src, { keywords: ["1Lookup"] });
  assert.notEqual(r.verdict, "mismatch");
  assert.equal(r.verdict, "supported");
});

test("a mismatch still fires for the same subject, metric and sentence", () => {
  const r = v("Acme reported $548k MRR in December 2026.", "Acme reported $548,123 MRR in December 2026. Beta reported $120k MRR.");
  assert.equal(r.verdict, "supported"); // rounds
  const m = v("Acme reported $648,000 MRR in December 2026.", "Acme reported $548,123 MRR in December 2026. Beta reported $120k MRR.");
  assert.equal(m.verdict, "mismatch");
});

// --- fix round 1: needs_review semantics ------------------------------------

test("needs_review: a compatible figure whose link to the subject is uncertain, with a quote and a reason", () => {
  const src = "Koby Conrad built an app that hit $1M ARR in 10 months. He hired the #1 influencer in sobriety as an actual employee.\n\nIn this episode, Koby tells Joseph exactly how Sunflower scaled from zero to 10,000 paying subscribers.";
  const r = v("Product (team): Sunflower; Speed: 10 months", src, { keywords: ["Sunflower"] });
  assert.equal(r.verdict, "needs_review");
  assert.ok(r.evidence && r.evidence.quote.length <= 300 && r.evidence.quote.includes("10 months"));
  assert.match(r.reason, /Sunflower/);
});

test("not_found strictly means no compatible figure anywhere on the page", () => {
  const r = v("Acme had 61 staff in 2025.", "Acme had 48 staff in 2025. Beta had 12 staff.");
  assert.notEqual(r.verdict, "not_found");
  const nf = v("Acme sold 7,300 licences.", "Acme had 48 staff in 2025. Beta had 12 staff.");
  assert.equal(nf.verdict, "not_found");
  assert.match(nf.reason, /anywhere/);
});

test("a truncated source figure needs review rather than not_found: $85k vs $85,742", () => {
  const r = v("Acme earned about $85k a month.", "Acme earned $85,742.50 a month in May.");
  assert.ok(r.verdict === "needs_review" || r.verdict === "supported", r.reason);
  const t = v("Acme earned $249k a month.", "Acme earned $249,922 a month in May.");
  assert.equal(t.verdict, "needs_review");
  assert.match(t.reason, /precision/);
});

test("a footnote marker after a figure does not hide it: '$61,600.6 While'", () => {
  const src = "In 2020–21, the average base salary (in current 2020–21 dollars) for full-time public school teachers was $61,600.6 While salaries differ across the country, salary levels are often set by experience.";
  assert.equal(v("The average base salary for full-time public school teachers was $61,600 in 2020–21.", src).verdict, "supported");
});

test("a claimed range contains a single source value: '4–6 months' and 'five months'", () => {
  const src = "QUITTR hit its first big revenue month five months after launch.";
  assert.equal(v("Product (team): QUITTR; Speed: ~4–6 months", src, { keywords: ["QUITTR"] }).verdict, "supported");
  assert.notEqual(v("Product (team): QUITTR; Speed: ~7–9 months", src, { keywords: ["QUITTR"] }).verdict, "supported");
});

// --- fix round 1: recall on real prose (change D) ---------------------------

test("c212: 'some 70 competitors' supports or flags '~70 rivals' (synonym), never not_found", () => {
  const src = "MyFitnessPal has acquired Cal AI, the viral calorie app built by teens\n\n“We watch the entire competitor suite,” Fisher said, which, he said, encompasses some 70 competitors big and small.";
  const r = v("Market: AI calorie-counting apps; Evidence on structure: MyFitnessPal bought the leader, Cal AI, and tracks ~70 rivals", src);
  assert.ok(r.verdict === "supported" || r.verdict === "needs_review", r.reason);
  assert.equal(v("MyFitnessPal tracks about 70 rivals.", "MyFitnessPal tracks some 70 competitors big and small.").verdict, "supported");
});

test("c260: '5x ARR on $3K MRR' is 'five times its annual revenue … about $3k a month'", () => {
  const src = "One small app making $3K MRR sold for 5x ARR on Acquire.com last spring.";
  assert.equal(v("Even an app earning about $3k a month sold for roughly five times its annual revenue.", src).verdict, "supported");
  const back = "The app earned about $3k a month and sold for five times its annual revenue.";
  assert.equal(v("The app sold for 5x ARR at $3K MRR.", back).verdict, "supported");
});

test("c46: possessives and domains in names: Arcade's and Arcade.dev, Cal AI's and Cal AI", () => {
  assert.equal(v("Arcade's $60M Series A was led by a large fund.", "Arcade.dev Raises $60M Series A\n\nThe round was led by a large fund.").verdict, "supported");
  assert.equal(v("Cal AI's revenue reached $30M a year.", "Cal AI reached $30M in annual revenue, its founders said.").verdict, "supported");
});

test("c204: 'fell 52%' matches 'experienced a significant decline of 52%'", () => {
  const src = "However, looking at the monthly revenue drop, Umax experienced a significant decline of 52%, compared to a much smaller 28% for Looksmax.";
  assert.equal(v("AppMagic estimated that Umax's own revenue fell 52% at one point.", src).verdict, "supported");
  assert.notEqual(v("AppMagic estimated that Umax's own revenue fell 28% at one point.", src).verdict, "supported");
});

test("c136: word numbers in the source: 'over a million copies in two weeks'", () => {
  const src = "Megabonk sells one million copies in two weeks\n\nIndie hit Megabonk moves over a million copies in two weeks.";
  assert.equal(v("Megabonk sold 1M copies in two weeks.", src).verdict, "supported");
  // a price the source never gives leaves the claim for review, not a mismatch
  const r = v("Game (team): Megabonk; Revenue claim (type, date): 1M copies at $9.99 in two weeks, Sep–Oct 2025", src, { keywords: ["Megabonk"] });
  assert.equal(r.verdict, "needs_review");
  assert.match(r.reason, /\$9\.99/);
});

test("c63: a $15 manual service on a page about the subject is found, not not_found", () => {
  const src = "How Sway AI validated demand before building\n\nBefore investing the effort to build an app, they took real money, manually. When the screenshots arrived, the reply was: “That’ll be $15.” And people paid.";
  const r = v("Product (team): Sway AI; Growth channel: Instagram slideshows; sold $15 manual profile reviews before building", src, { keywords: ["Sway AI"] });
  assert.ok(r.verdict === "supported" || r.verdict === "needs_review", r.reason);
});

test("c77/c79: MRR and run-rate are monthly and annual: '~$84k/month (~$1.0M run-rate)'", () => {
  const src = "Kyan went from a broke college student to building ToneAdapt in three days. Now the guitar tone matching app brings in about $84K a month, almost all of it from UGC.";
  const r = v("Product (team): ToneAdapt; Revenue claim (type, date): ~$84k/month (~$1.0M run-rate)", src, { keywords: ["ToneAdapt"] });
  assert.equal(r.verdict, "supported");
  assert.notEqual(v("Product (team): ToneAdapt; Revenue claim (type, date): ~$84k ARR", src, { keywords: ["ToneAdapt"] }).verdict, "supported");
});

test("header labels are context, not subject words", () => {
  const src = "Speed matters. Our revenue claim: Beta shipped in 3 weeks.";
  assert.notEqual(v("Product (team): Acme; Speed: ~3 weeks", src, { keywords: ["Acme"] }).verdict, "supported");
});
