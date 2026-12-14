// Number and date normalization for the core matcher (rule-based, deterministic, no dependencies).
import type { NormalizedNumber, Unit } from "./types.js";

/** Outcome of comparing a claimed figure with a figure found in a source. */
export type Comparison = "equal" | "rounded_equal" | "different" | "incomparable";

/** A NormalizedNumber with matcher-internal extras. Still assignable to NormalizedNumber. */
export interface ParsedNumber extends NormalizedNumber {
  /** Set when the figure is one end of a range such as "$1–3 billion". */
  rangeRole?: "from" | "to";
  /** True when `per` was stated explicitly next to the figure (not inferred). */
  perExplicit?: boolean;
  /** Set for "percentage points" / "basis points" figures (unit is "percent"). */
  points?: boolean;
  /** Negative sign written directly before the figure. */
  negative?: boolean;
  /** Written in words ("a million copies", "five times", "two weeks"); only with { words: true }. */
  word?: boolean;
  /** The number as written before scaling, for figures written in words ("a million" -> 1). */
  mantissa?: number;
}

/** Options for parseNumbers. */
export interface ParseOptions {
  /** Also parse figures written in words: "a million", "five times", "two weeks", "a dozen", "half of". */
  words?: boolean;
}

/** A calendar mention: a year, a month and year, or a full date. Never an amount. */
export interface DateMention {
  raw: string;
  year?: number;
  month?: number; // 1..12
  day?: number;
  quarter?: number; // 1..4
  start: number;
  end: number;
}

export interface Span { start: number; end: number }

// ---------------------------------------------------------------------------
// Vocabulary

export const MONTHS: Readonly<Record<string, number>> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const MONTH_ALT =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";

const SCALE_WORDS: Readonly<Record<string, number>> = {
  thousand: 1e3, k: 1e3, million: 1e6, mn: 1e6, mm: 1e6, m: 1e6, mil: 1e6, mln: 1e6, billion: 1e9, bn: 1e9, b: 1e9,
  trillion: 1e12, tn: 1e12, t: 1e12, quadrillion: 1e15,
};

const CURRENCY_PREFIX: ReadonlyArray<[string, string]> = [
  ["US$", "USD"], ["USD", "USD"], ["AU$", "AUD"], ["A$", "AUD"], ["CA$", "CAD"], ["C$", "CAD"],
  ["NZ$", "NZD"], ["HK$", "HKD"], ["S$", "SGD"], ["R$", "BRL"], ["$", "USD"], ["€", "EUR"],
  ["EUR", "EUR"], ["£", "GBP"], ["GBP", "GBP"], ["¥", "JPY"], ["JPY", "JPY"], ["₹", "INR"], ["INR", "INR"],
];
const CURRENCY_SUFFIX: ReadonlyArray<[RegExp, string]> = [
  [/^\s?(?:USD|US dollars?|dollars?)\b/i, "USD"], [/^\s?(?:EUR|euros?)\b/i, "EUR"],
  [/^\s?(?:GBP|pounds sterling)\b/i, "GBP"], [/^\s?(?:JPY|yen)\b/i, "JPY"], [/^\s?(?:INR|rupees?)\b/i, "INR"],
];

/** Canonical qualifier for words that commonly sit next to a figure. */
export const QUALIFIERS: Readonly<Record<string, string>> = {
  mrr: "MRR", arr: "ARR", "run-rate": "run-rate", "run rate": "run-rate", revenue: "revenue", revenues: "revenue",
  sales: "sales", gross: "gross", turnover: "revenue", gmv: "GMV", profit: "profit", profits: "profit",
  income: "income", earnings: "earnings", cash: "cash", funding: "funding", raised: "funding", seed: "funding",
  valuation: "valuation", valued: "valuation", users: "users", user: "users", mau: "MAU", dau: "DAU",
  downloads: "downloads", download: "downloads", installs: "downloads", subscribers: "subscribers",
  subscriber: "subscribers", subs: "subscribers", followers: "followers", follower: "followers",
  copies: "copies", units: "copies", players: "players", player: "players", customers: "customers",
  customer: "customers", clients: "customers", employees: "employees", staff: "employees",
  people: "people", views: "views", visitors: "visitors", visits: "visitors", members: "members",
  stars: "stars", wishlists: "wishlists", signups: "signups", "sign-ups": "signups", margin: "margin",
  loss: "loss", losses: "loss", donations: "donations", servers: "servers", connectors: "connectors",
  requests: "requests", listings: "listings", apps: "apps", companies: "companies", businesses: "businesses",
};

/** Units of measure written after a figure, with canonical names. Different measures never compare. */
const MEASURES: ReadonlyArray<[RegExp, string]> = [
  [/^\s?(?:metric\s+tons?|tonnes?|mt)\b/i, "metric ton"], [/^\s?short\s+tons?\b/i, "short ton"],
  [/^\s?long\s+tons?\b/i, "long ton"], [/^\s?tons?\b/i, "ton"],
  [/^\s?(?:kilograms?|kgs?)\b/i, "kg"], [/^\s?(?:grams?)\b/i, "g"], [/^\s?(?:pounds?|lbs?)\b(?!\s+sterling)/i, "lb"],
  [/^\s?(?:ounces?|oz)\b/i, "oz"], [/^\s?(?:barrels?|bbl)\b/i, "barrel"], [/^\s?(?:gallons?|gal)\b/i, "gallon"],
  [/^\s?(?:liters?|litres?)\b/i, "liter"], [/^\s?(?:cubic\s+feet|cubic\s+foot|cf)\b/i, "cubic foot"],
  [/^\s?(?:kilowatt[- ]?hours?|kilowatthours?|kwh)\b/i, "kWh"], [/^\s?(?:megawatt[- ]?hours?|megawatthours?|mwh)\b/i, "MWh"],
  [/^\s?(?:gigawatt[- ]?hours?|gigawatthours?|gwh)\b/i, "GWh"], [/^\s?(?:terawatt[- ]?hours?|terawatthours?|twh)\b/i, "TWh"],
  [/^\s?(?:megawatts?|mw)\b/i, "MW"], [/^\s?(?:gigawatts?|gw)\b/i, "GW"], [/^\s?(?:kilowatts?|kw)\b/i, "kW"],
  [/^\s?quads?\b/i, "quad"], [/^\s?(?:british thermal units|btu)\b/i, "Btu"],
  [/^\s?acres?\b/i, "acre"], [/^\s?(?:hectares?|ha)\b/i, "hectare"], [/^\s?square\s+(?:miles?|mi)\b/i, "square mile"],
  [/^\s?square\s+(?:kilometers?|kilometres?|km)\b/i, "square km"], [/^\s?square\s+(?:feet|foot|ft)\b/i, "square foot"],
  [/^\s?(?:miles?|mi)\b/i, "mile"], [/^\s?(?:kilometers?|kilometres?|km)\b/i, "km"], [/^\s?(?:meters?|metres?)\b/i, "meter"],
  [/^\s?(?:feet|foot|ft)\b/i, "foot"], [/^\s?(?:degrees?|°)\s?(?:fahrenheit|f)\b/i, "°F"], [/^\s?(?:degrees?|°)\s?(?:celsius|c)\b/i, "°C"],
];
const MEASURE_NAMES: ReadonlySet<string> = new Set(MEASURES.map(([, n]) => n));

/** Qualifier families: figures with qualifiers from different families measure different things. */
const QUALIFIER_FAMILY: Readonly<Record<string, string>> = {
  MRR: "revenue", ARR: "revenue", "run-rate": "revenue", revenue: "revenue", sales: "revenue",
  gross: "revenue", earnings: "revenue", income: "income", cash: "cash", GMV: "gmv", profit: "profit",
  funding: "funding", valuation: "valuation", users: "users", MAU: "users", DAU: "dau",
};

const TIME_PERIODS: ReadonlySet<string> = new Set(["second", "minute", "hour", "day", "week", "month", "quarter", "year"]);

const PER_WORDS: Readonly<Record<string, string>> = {
  month: "month", months: "month", mo: "month", mth: "month", m: "month", year: "year", years: "year",
  yr: "year", y: "year", annum: "year", week: "week", wk: "week", day: "day", quarter: "quarter",
  qtr: "quarter", hour: "hour", hr: "hour", user: "user", seat: "seat", head: "head", person: "person",
  employee: "employee", customer: "customer", slot: "slot", request: "request", call: "call",
  unit: "unit", copy: "copy", member: "member", subscriber: "subscriber", install: "install",
  kilogram: "kg", kg: "kg", ton: "ton", tonne: "metric ton", pound: "lb", lb: "lb", barrel: "barrel",
  gallon: "gallon", kwh: "kWh", mwh: "MWh", capita: "person", household: "household", share: "share",
  acre: "acre", hectare: "hectare", ounce: "oz", mile: "mile", liter: "liter", btu: "Btu", resident: "person",
};

const DURATION_DAYS: Readonly<Record<string, number>> = {
  second: 1 / 86400, minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30.4375, quarter: 91.3125,
  year: 365.25, decade: 3652.5,
};

const LABEL_WORDS: ReadonlySet<string> = new Set([
  "day", "week", "month", "page", "p", "pp", "no", "step", "level", "chapter", "episode", "season",
  "version", "ver", "series", "ios", "android", "windows", "python", "node", "item", "line", "section",
  "figure", "fig", "table", "row", "rank", "ranked", "phase", "stage", "tier", "grade", "room", "route",
  "gen", "generation", "part", "vol", "volume", "issue", "article", "rule", "clause", "footnote", "note",
  "number", "lane", "gate", "exit", "unit", "suite", "apt", "box", "ward", "district", "zone", "sprint",
  "edition", "round", "game", "match", "verse", "psalm", "act", "scene", "ep", "q", "h", "fy", "top",
  "guideline", "guidelines", "sec", "paragraph", "para", "appendix", "exhibit", "schedule", "form",
]);
// "top 10" is kept as a figure only when written with a count noun; treat bare "top N" as a label.

// ---------------------------------------------------------------------------
// Masking: spans of text whose digits are never amounts (URLs, emails, phones, times, versions).

function pushAll(re: RegExp, text: string, out: Span[]): void {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ start: m.index, end: m.index + m[0].length });
    if (m[0].length === 0) re.lastIndex++;
  }
}

const TLDS =
  "com|org|net|io|ai|co|dev|app|lv|gg|me|ly|so|xyz|info|biz|edu|gov|news|blog|tech|uk|de|fr|jp|ru|cn|in|us|ca|au|tv|fm|sh|to|is|it|es|nl|se|no|fi|pl|kr|br|vc|rocks|cc|eu|ch|at|be|dk|ie|nz|sg|hk|tw|id|my|ph|vn|th|il|ae|za|mx|ar|cl|pe|site|online|store|page|link|club|space|website|ws|md|pdf|html|htm|php|aspx";

/** Spans of URLs, domains, emails, phone numbers, clock times, version strings and similar. */
export function maskedSpans(text: string): Span[] {
  const spans: Span[] = [];
  pushAll(/\]\([^)\s]*\)/g, text, spans); // markdown link targets
  pushAll(/\b(?:https?|ftp):\/\/[^\s<>"'\])]+/gi, text, spans);
  pushAll(/\bwww\.[^\s<>"'\])]+/gi, text, spans);
  pushAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, text, spans);
  pushAll(new RegExp(`\\b(?:[a-z0-9][a-z0-9-]*\\.)+(?:${TLDS})\\b(?:\\/[^\\s<>"'\\])]*)?`, "gi"), text, spans);
  // phone numbers: +1 (555) 123-4567, 555-123-4567, 555.123.4567
  pushAll(/(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)\s?|\b\d{3}[\s.-])\d{3}[\s.-]\d{4}\b/g, text, spans);
  // clock times and am/pm times
  pushAll(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?[ap]\.?m\.?)?/gi, text, spans);
  pushAll(/\b\d{1,2}\s?[ap]\.?m\.?(?![a-z])/gi, text, spans);
  // version strings: v1.32, 1.2.3 (but not European thousands like 1.234.567)
  pushAll(/\bv\d+(?:\.\d+)*\b/gi, text, spans);
  pushAll(/\b\d+\.\d+\.\d+(?:\.\d+)*\b/g, text, spans);
  // slashed numbers: 24/7, 3/4, 06/18/2025
  pushAll(/\b\d+(?:\/\d+)+\b/g, text, spans);
  // footnote-style references [12] and [^3]
  pushAll(/\[\^?\d+\]/g, text, spans);
  return spans;
}

function inSpans(spans: readonly Span[], start: number, end: number): boolean {
  for (const s of spans) if (start < s.end && end > s.start) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Dates

/** Find years, month-year and full-date mentions. These are never amounts. */
export function parseDates(text: string): DateMention[] {
  const out: DateMention[] = [];
  const taken: Span[] = [];
  const add = (m: RegExpExecArray, d: Omit<DateMention, "raw" | "start" | "end">): void => {
    const start = m.index, end = m.index + m[0].length;
    if (inSpans(taken, start, end)) return;
    taken.push({ start, end });
    out.push({ raw: m[0], start, end, ...d });
  };
  const mon = (s: string): number => MONTHS[s.toLowerCase().replace(/\.$/, "")] ?? 0;
  let m: RegExpExecArray | null;
  // ISO 2025-06-18
  const iso = /\b((?:19|20)\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g;
  while ((m = iso.exec(text)) !== null) add(m, { year: +m[1], month: +m[2], day: +m[3] });
  // 14 Dec 2026 / 14th of December, 2026 / 14 December
  const dmy = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_ALT})\\.?(?:,?\\s+((?:19|20)\\d{2}))?\\b`, "gi");
  while ((m = dmy.exec(text)) !== null) {
    const day = +m[1];
    if (day >= 1 && day <= 31) add(m, { day, month: mon(m[2]), year: m[3] ? +m[3] : undefined });
  }
  // Dec 14, 2026 / December 14 / Dec. 14th 2026
  const mdy = new RegExp(`\\b(${MONTH_ALT})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?!\\d|[.,]\\d|\\s*(?:%|percent|[kKmMbB]\\b|million|billion|thousand))(?:,?\\s+((?:19|20)\\d{2}))?\\b`, "gi");
  while ((m = mdy.exec(text)) !== null) {
    const day = +m[2];
    if (day >= 1 && day <= 31) add(m, { day, month: mon(m[1]), year: m[3] ? +m[3] : undefined });
  }
  // March 2025 / Mar. 2025 / mid-March 2025
  const my = new RegExp(`\\b(${MONTH_ALT})\\.?,?\\s+((?:19|20)\\d{2})\\b`, "gi");
  while ((m = my.exec(text)) !== null) add(m, { month: mon(m[1]), year: +m[2] });
  // Quarters: "third quarter of 2026", "Q3 2026", "2nd quarter"
  const qWord: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, "1st": 1, "2nd": 2, "3rd": 3, "4th": 4 };
  const qa = /\b(first|second|third|fourth|1st|2nd|3rd|4th)[\s-]+quarter(?:\s+of)?(?:,?\s+((?:19|20)\d{2}))?\b/gi;
  while ((m = qa.exec(text)) !== null) add(m, { quarter: qWord[m[1].toLowerCase()], year: m[2] ? +m[2] : undefined });
  const qb = /\bQ([1-4])(?:\s*(?:of\s+)?((?:19|20)\d{2})|\s*['’](\d{2}))?\b/g;
  while ((m = qb.exec(text)) !== null) add(m, { quarter: +m[1], year: m[2] ? +m[2] : m[3] ? 2000 + +m[3] : undefined });
  // Year ranges 2025–26 / 2023-2024
  const yr = /(?<![\d$€£¥.,])((?:19|20)\d{2})\s?[–—-]\s?((?:19|20)?\d{2})(?!\d|[.,]\d|%|\s?(?:k|m|bn|million|billion|thousand)\b)/gi;
  while ((m = yr.exec(text)) !== null) {
    const a = +m[1];
    let b = +m[2];
    if (m[2].length === 2) b = Math.floor(a / 100) * 100 + b;
    if (b > a && b - a <= 10) {
      add(m, { year: a });
      out.push({ raw: m[2], start: m.index + m[0].length - m[2].length, end: m.index + m[0].length, year: b });
    }
  }
  // Bare years 1900-2099, also FY2025 / mid-2026
  const year = /(?<![\d$€£¥.,:/])(?:FY\s?)?((?:19|20)\d{2})(?!\d|,\d|\.\d|\s?(?:%|percent|[kKmMbB]\b|million|billion|thousand|x\b|×))/g;
  while ((m = year.exec(text)) !== null) {
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 24);
    if (/^\s+(?:[A-Za-z]+\s+)?(?:users|copies|people|employees|customers|downloads|followers|subscribers|players|stars|members|apps|companies|businesses|units)\b/i.test(after)) continue;
    add(m, { year: +m[1] });
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

// ---------------------------------------------------------------------------
// Number parsing

const NUM_TOKEN =
  /(?<![\w.,])([-−+])?(US\$|AU\$|CA\$|NZ\$|HK\$|A\$|C\$|S\$|R\$|\$|€|£|¥|₹|(?:USD|EUR|GBP|JPY|INR)\s?)?(\d{1,3}(?:\.\d{3})+,\d+|\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)/g;

const MIN_RE =
  /(?:\bmore than|\bover|\bat least|\babove|\bupwards of|\bnorth of|\bin excess of|\bexceeding|\bexceeded|\bgreater than|\bjust over|\bjust above|\btopped|>=?|≥)\s*$/i;
const MAX_RE =
  /(?:\bless than|\bunder|\bup to|\bfewer than|\bbelow|\bat most|\bno more than|\bjust under|\bjust below|\bas (?:few|little) as|<=?|≤)\s*$/i;
const APPROX_RE =
  /(?:\babout|\bapproximately|\bapprox\.?|\baround|\broughly|\bnearly|\balmost|\bsome|\bcirca|\bca\.|\ban estimated|\bestimated|\bclose to|\bupwards of|\bjust over|\bjust under|\bjust shy of|\bthe better part of|~|≈|\bc\.)\s*$/i;
const DIRECTION_RE =
  /\b(?:rose|rise|risen|rising|fell|fall|fallen|falling|up|down|increased?|increasing|decreased?|decreasing|declined?|declining|climbed?|dropped|drop|gained?|lost|jumped?|slipped|grew|grow|shrank|higher|lower|by)\s+(?:by\s+)?$/i;

const DURATION_RE =
  /^\s?-?\s?(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|wks?|months?|mos?|quarters?|years?|yrs?|decades?)\b/i;

const STOP_QUAL: ReadonlySet<string> = new Set([
  "a", "an", "the", "of", "in", "on", "at", "to", "for", "and", "or", "but", "with", "by", "from", "as",
  "is", "was", "were", "are", "be", "been", "that", "which", "who", "this", "these", "those", "it", "its",
  "than", "per", "each", "every", "after", "before", "within", "over", "under", "into", "about", "more",
  "less", "times", "plus", "while", "when", "then", "so", "if", "not", "no", "all", "only", "just", "also",
]);

function durationKey(word: string): string {
  const w = word.toLowerCase();
  if (w.startsWith("sec")) return "second";
  if (w.startsWith("min")) return "minute";
  if (w.startsWith("h")) return "hour";
  if (w.startsWith("d") && w !== "decade" && w !== "decades") return "day";
  if (w.startsWith("dec")) return "decade";
  if (w.startsWith("w")) return "week";
  if (w.startsWith("mo")) return "month";
  if (w.startsWith("q")) return "quarter";
  return "year";
}

function parseMantissa(s: string): { value: number; decimals: number } {
  if (/^\d{1,3}(?:\.\d{3})+,\d+$/.test(s)) {
    const [i, d] = s.split(",");
    return { value: Number(i.replace(/\./g, "") + "." + d), decimals: d.length };
  }
  const clean = s.replace(/,/g, "");
  const dot = clean.indexOf(".");
  return { value: Number(clean), decimals: dot >= 0 ? clean.length - dot - 1 : 0 };
}

interface Draft extends ParsedNumber { scaled: boolean }

// ---------------------------------------------------------------------------
// Figures written in words

const SMALL_WORDS: Readonly<Record<string, number>> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11,
  twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS_WORDS: Readonly<Record<string, number>> = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const NUM_WORD = "(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|a hundred|one hundred)";

/** Value of a number word ("twenty-five" -> 25, "a" -> 1), or undefined. */
export function wordValue(w: string): number | undefined {
  const t = w.toLowerCase().trim().replace(/\s+/g, " ");
  if (t === "a" || t === "an") return 1;
  if (t === "a hundred" || t === "one hundred") return 100;
  if (t === "half" || t === "half a" || t === "half an" || t === "a half") return 0.5;
  if (SMALL_WORDS[t] !== undefined) return SMALL_WORDS[t];
  const m = /^([a-z]+)(?:[- ]([a-z]+))?$/.exec(t);
  if (m && TENS_WORDS[m[1]] !== undefined) {
    if (!m[2]) return TENS_WORDS[m[1]];
    const u = SMALL_WORDS[m[2]];
    if (u !== undefined && u < 10) return TENS_WORDS[m[1]] + u;
  }
  return undefined;
}

const WORD_SCALE_RE = new RegExp(`\\b(half an?|${NUM_WORD}|an?)\\s+(thousand|million|billion|trillion)\\b`, "gi");
const WORD_DOZEN_RE = new RegExp(`\\b(half an?|${NUM_WORD}|an?)\\s+dozen\\b`, "gi");
const WORD_TIMES_RE = new RegExp(`\\b(${NUM_WORD})(?:\\s+times\\b|-fold\\b)|\\b(twice)\\b(?=\\s+(?:as|the|its|their|his|her|that)\\b)`, "gi");
const WORD_DURATION_RE = new RegExp(`\\b(${NUM_WORD})(-|\\s+)(seconds?|minutes?|hours?|days?|weeks?|months?|years?|decades?)\\b`, "gi");
const WORD_HALF_RE = /\b(half)\s+(?:of\s+(?:the|its|their|his|her|all|our|this|that|these|those|[a-z]+\b)|the\b|its\b|their\b|his\b|her\b|all\b)/gi;

function parseWordNumbers(text: string, taken: readonly Span[], masked: readonly Span[]): ParsedNumber[] {
  const out: ParsedNumber[] = [];
  const busy = (a: number, b: number): boolean => inSpans(taken, a, b) || inSpans(masked, a, b) || out.some((o) => a < o.end && b > o.start);
  const decorate = (n: ParsedNumber): ParsedNumber => {
    const before = text.slice(Math.max(0, n.start - 40), n.start);
    const pre = before.replace(/[*_(\["“'\s]+$/, "") + (/\s$/.test(before) ? " " : "");
    if (MIN_RE.test(pre)) { n.bound = "min"; n.approx = true; }
    else if (MAX_RE.test(pre)) { n.bound = "max"; n.approx = true; }
    if (APPROX_RE.test(pre)) n.approx = true;
    const after = text.slice(n.end, n.end + 40);
    const orMore = /^\s+or\s+(more|higher|greater|above|less|fewer|lower|below|under)\b/i.exec(after);
    if (orMore && !n.bound) { n.bound = /more|higher|greater|above/i.test(orMore[1]) ? "min" : "max"; n.approx = true; }
    return n;
  };
  const base = (raw: string, start: number, value: number, mantissa: number, unit: Unit): ParsedNumber =>
    ({ raw, value, unit, decimals: 0, approx: false, start, end: start + raw.length, word: true, mantissa });
  let m: RegExpExecArray | null;
  // "a million copies", "two billion dollars", "half a million users"
  WORD_SCALE_RE.lastIndex = 0;
  while ((m = WORD_SCALE_RE.exec(text)) !== null) {
    const v = wordValue(m[1]);
    if (v === undefined || busy(m.index, m.index + m[0].length)) continue;
    const scale = SCALE_WORDS[m[2].toLowerCase()];
    let raw = m[0];
    let unit: Unit = "count";
    let currency: string | undefined;
    const tail = text.slice(m.index + raw.length, m.index + raw.length + 60);
    const cur = /^\s+(?:US\s+)?(dollars|euros|pounds)\b/i.exec(tail);
    if (cur) { raw += cur[0]; unit = "currency"; currency = /dollar/i.test(cur[1]) ? "USD" : /euro/i.test(cur[1]) ? "EUR" : "GBP"; }
    const n = base(raw, m.index, v * scale, v, unit);
    if (currency) n.currency = currency;
    else {
      const q = /^\s+([A-Za-z][A-Za-z-]+)/.exec(tail);
      const w = q?.[1].toLowerCase();
      if (w && w.length >= 3 && !STOP_QUAL.has(w)) n.qualifier = QUALIFIERS[w] ?? QUALIFIERS[w.replace(/s$/, "")] ?? w;
    }
    out.push(decorate(n));
  }
  // "a dozen", "half a dozen"
  WORD_DOZEN_RE.lastIndex = 0;
  while ((m = WORD_DOZEN_RE.exec(text)) !== null) {
    const v = wordValue(m[1]);
    if (v === undefined || busy(m.index, m.index + m[0].length)) continue;
    out.push(decorate(base(m[0], m.index, v * 12, v * 12, "count")));
  }
  // "five times", "ten-fold", "twice as"
  WORD_TIMES_RE.lastIndex = 0;
  while ((m = WORD_TIMES_RE.exec(text)) !== null) {
    const v = m[2] ? 2 : wordValue(m[1]);
    if (v === undefined || v < 2 || busy(m.index, m.index + m[0].length)) continue;
    // "three times a week" is a frequency, not a multiple
    if (/^\s+(?:a|an|per|each|every)\s+(?:day|week|month|year|hour|session)\b/i.test(text.slice(m.index + m[0].length, m.index + m[0].length + 20))) continue;
    out.push(decorate(base(m[0], m.index, v, v, "multiple")));
  }
  // "two weeks", "six months"
  WORD_DURATION_RE.lastIndex = 0;
  while ((m = WORD_DURATION_RE.exec(text)) !== null) {
    const v = wordValue(m[1]);
    if (v === undefined || busy(m.index, m.index + m[0].length)) continue;
    // "a two-week trial": an adjective label, not a figure
    if (m[2] === "-" && /^\s+[a-z]/.test(text.slice(m.index + m[0].length, m.index + m[0].length + 3))) continue;
    const key = durationKey(m[3]);
    const n = base(m[0], m.index, v * DURATION_DAYS[key], v, "duration");
    out.push(decorate(n));
  }
  // "half of revenue", "more than half the users"
  WORD_HALF_RE.lastIndex = 0;
  while ((m = WORD_HALF_RE.exec(text)) !== null) {
    const start = m.index;
    if (busy(start, start + 4)) continue;
    const prev = /([A-Za-z]+)\s*$/.exec(text.slice(Math.max(0, start - 20), start))?.[1]?.toLowerCase();
    if (prev && /^(?:first|second|last|latter|former|back|front|other|top|bottom|better|one|a)$/.test(prev)) continue;
    if (/^half\s+of\s+(?:the\s+)?(?:(?:19|20)\d\d|year|month|decade|century|season|quarter|game|match|day|week)\b/i.test(text.slice(start, start + 30))) continue;
    out.push(decorate(base(m[1], start, 50, 50, "percent")));
  }
  return out;
}

/**
 * True for figures worth checking: small bare integers ("2 founders", "(3)") are context, not claims.
 * A figure is material when it has a currency, percent, multiple, duration, scale word or measurement
 * unit, or is at least 10, or is not a whole number.
 */
export function isMaterialFigure(n: NormalizedNumber): boolean {
  if (n.unit !== "count") return true;
  if (Math.abs(n.value) >= 10 || !Number.isInteger(n.value)) return true;
  if (n.qualifier && MEASURE_NAMES.has(n.qualifier)) return true;
  return false;
}

/** Parse every figure in free text. Years, dates, URLs, versions, phone numbers and ordinals are skipped. */
export function parseNumbers(text: string, opts: ParseOptions = {}): ParsedNumber[] {
  const masked = maskedSpans(text);
  const dates = parseDates(text);
  const dateSpans: Span[] = dates.map((d) => ({ start: d.start, end: d.end }));
  const consumed: Span[] = []; // e.g. the "1,000" in "per 1,000 requests"
  const drafts: Draft[] = [];
  NUM_TOKEN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NUM_TOKEN.exec(text)) !== null) {
    const sign = m[1] ?? "";
    const curTok = (m[2] ?? "").trim();
    let numStr = m[3];
    const numStart = m.index + sign.length + (m[2] ?? "").length;
    // a footnote marker glued to a grouped figure: "was $61,600.6 While ..." is $61,600 plus note 6
    const fn = /^(\d{1,3}(?:,\d{3})+)\.\d$/.exec(numStr);
    if (fn && /^\s+[A-Z]/.test(text.slice(numStart + numStr.length, numStart + numStr.length + 3))) {
      numStr = fn[1];
      NUM_TOKEN.lastIndex = numStart + numStr.length + 2;
    }
    const numEnd = numStart + numStr.length;
    const start = m.index + (sign === "+" ? 1 : 0);
    if (inSpans(masked, numStart, numEnd) || inSpans(dateSpans, numStart, numEnd) || inSpans(consumed, numStart, numEnd)) continue;
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    // F-16, GPT-4, COVID-19, trailing-12-month
    if (/[A-Za-z]-$/.test(before) && !curTok) continue;
    if (/[#№]\s*$/.test(before) && !curTok) continue;
    // margins of error "(±0.4 percent)" are not figures
    if (/(?:±|\+\/-|\+\/−)\s*$/.test(before)) continue;
    const prevWord = /([A-Za-z]+)\.?\s+$/.exec(before)?.[1]?.toLowerCase();
    if (!curTok && prevWord && LABEL_WORDS.has(prevWord)) continue;
    // part of a name: "Lemorion 1224," "Base 1." (a capitalized word mid-sentence, then a bare number and punctuation)
    if (!curTok && /[a-z,;]\s+[A-Z][A-Za-z]+\s$/.test(before) && !/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s$/.test(before) &&
      /^(?:[,;:)]|\.(?!\d))/.test(text.slice(numEnd, numEnd + 2))) continue;
    // ordered-list markers "1. " / "2) " at line start
    if (!curTok && /(^|\n)\s*$/.test(before) && /^[.)]\s/.test(text.slice(numEnd, numEnd + 2))) continue;
    let after = text.slice(numEnd, numEnd + 80);
    if (/^(?:st|nd|rd|th)\b/i.test(after)) continue; // ordinals
    if (!curTok && /^\((?:[a-z]{1,3}|[ivx]{1,4}|\d{1,2})\)/.test(after)) continue; // section numbers "4.1(a)"
    if (/§\s*$/.test(before)) continue;
    // European decimal comma "1,5" is ambiguous with lists; only "1.234,5" style handled above.

    const { value: mant, decimals } = parseMantissa(numStr);
    if (!Number.isFinite(mant)) continue;
    let currency: string | undefined;
    for (const [p, code] of CURRENCY_PREFIX) if (curTok === p) { currency = code; break; }
    let pos = numEnd;
    let scale = 1;
    let scaled = false;
    // scale word or suffix
    const sm = /^(?:\s?(thousand|million|billion|trillion|quadrillion|mn|bn|tn|mil|mln)(?:\d{1,2})?\b|(mm|bn|tn|mn|[kKmMbBT])(?![A-Za-z0-9]))/.exec(after);
    if (sm) {
      const word = (sm[1] ?? sm[2]).toLowerCase();
      const caseSensitive = sm[2];
      let ok = true;
      if (caseSensitive && ["m", "mm", "b", "t"].includes(caseSensitive)) {
        ok = !!currency || /^\s+(?:[A-Za-z]+\s+)?(?:users|downloads|followers|subscribers|views|players|copies|customers|people|members|visitors|installs)\b/i.test(after.slice(sm[0].length));
      }
      if (caseSensitive === "T" && !currency) ok = false;
      // "US$64mil" is $64 million; a bare "64 mil" may be a distance or a thickness
      if ((sm[1] === "mil" || sm[1] === "mln") && !currency) ok = false;
      if (ok) {
        scale = SCALE_WORDS[word];
        scaled = true;
        pos += sm[0].length;
      }
    }
    after = text.slice(pos, pos + 80);
    if (!currency) {
      for (const [re, code] of CURRENCY_SUFFIX) {
        const cm = re.exec(after);
        if (cm) { currency = code; pos += cm[0].length; after = text.slice(pos, pos + 80); break; }
      }
    }
    let bound: "min" | "max" | undefined;
    let approx = false;
    const plus = /^(?:\+(?!\d)|-plus\b|\s?plus\b)/.exec(after);
    if (plus) { bound = "min"; approx = true; pos += plus[0].length; after = text.slice(pos, pos + 80); }

    let unit: Unit = currency ? "currency" : "count";
    let points = false;
    let durationUnit: string | undefined;
    let measure: [RegExp, string] | undefined;
    let measureName: string | undefined;
    const pct = /^\s?(?:%|percent\b|per cent\b|pct\b)/i.exec(after);
    const pp = /^\s?(?:percentage[ -]points?|pp|ppts?|pts?)\b/i.exec(after);
    const bps = /^\s?(?:bps|basis points?)\b/i.exec(after);
    const pointsWord = /^\s?points?\b/i.exec(after);
    const mult = /^(?:\s?×|[xX](?![A-Za-z0-9]))/.exec(after);
    if (!currency && pct) { unit = "percent"; pos += pct[0].length; }
    else if (!currency && bps) { unit = "percent"; points = true; scale = 0.01; pos += bps[0].length; }
    else if (!currency && pp) { unit = "percent"; points = true; pos += pp[0].length; }
    else if (!currency && pointsWord && DIRECTION_RE.test(before)) { unit = "percent"; points = true; pos += pointsWord[0].length; }
    else if (!currency && mult) { unit = "multiple"; pos += mult[0].length; }
    else if (!currency && (measure = MEASURES.find(([re]) => re.test(after)))) {
      const mm = measure[0].exec(after)!;
      pos += mm[0].length;
      // "35.9 quadrillion Btu" is 35.9 quads
      if (measure[1] === "Btu" && scale === 1e15) { scale = 1; scaled = false; measureName = "quad"; }
      else measureName = measure[1];
    }
    else if (!currency && !scaled) {
      const dm = DURATION_RE.exec(after);
      // "4-year institutions", "12-month plan": a label, not a figure
      if (dm && /^-/.test(after) && /^\s+[a-z]/.test(text.slice(pos + dm[0].length, pos + dm[0].length + 3))) continue;
      if (dm) { unit = "duration"; durationUnit = durationKey(dm[1]); scale = DURATION_DAYS[durationUnit]; pos += dm[0].length; }
    }
    after = text.slice(pos, pos + 80);
    if (unit !== "currency" && unit !== "count" && !bound) {
      const p2 = /^\+(?!\d)/.exec(after);
      if (p2) { bound = "min"; approx = true; pos += 1; after = text.slice(pos, pos + 80); }
    }
    // a bare number glued to letters (1Lookup, 3D, 5G) is not a figure
    if (pos === numEnd && /^[A-Za-z]/.test(after)) continue;
    const orMore = /^\s+or\s+(more|higher|greater|above|less|fewer|lower|below|under)\b/i.exec(after);
    if (orMore && !bound) {
      bound = /more|higher|greater|above/i.test(orMore[1]) ? "min" : "max";
      approx = true;
    }

    // approximation and bound words before the figure
    const pre = before.replace(/[*_(\["“'\s]+$/, "") + (/\s$/.test(before) ? " " : "");
    const preTrim = pre.replace(/[*_(\["“']+$/, "");
    if (!bound && MIN_RE.test(preTrim)) { bound = "min"; approx = true; }
    else if (!bound && MAX_RE.test(preTrim)) { bound = "max"; approx = true; }
    if (APPROX_RE.test(preTrim) || /~\s*$/.test(before)) approx = true;

    // rate denominator and qualifier
    let per: string | undefined;
    let perExplicit = false;
    let qualifier: string | undefined = measureName;
    const tail = text.slice(pos, pos + 120);
    let tpos = 0;
    const takePer = (s: string): boolean => {
      const slash = /^\s*\/\s*([A-Za-z]+)\b/.exec(s);
      const word = /^\s*(?:a|an|per|each|every)\s+([A-Za-z]+)\b/i.exec(s);
      const perNum = /^\s*per\s+(\d{1,3}(?:,\d{3})+|\d+)\s+([A-Za-z]+)/i.exec(s);
      if (perNum) {
        const n = perNum[1].replace(/,/g, "");
        const p = `${n} ${perNum[2].toLowerCase()}`;
        per = per ? `${per}/${p}` : p;
        const numAt = pos + tpos + perNum[0].indexOf(perNum[1]);
        consumed.push({ start: numAt, end: numAt + perNum[1].length });
        tpos += perNum[0].length;
        return true;
      }
      const hit = slash ?? word;
      if (hit) {
        const w = hit[1].toLowerCase();
        const canon = PER_WORDS[w] ?? PER_WORDS[w.replace(/s$/, "")];
        if (canon && !(word && !slash && (w === "m" || w === "y"))) {
          per = per ? `${per}/${canon}` : canon;
          tpos += hit[0].length;
          return true;
        }
      }
      return false;
    };
    if (unit === "currency" || unit === "count" || unit === "percent") {
      if (takePer(tail.slice(tpos))) { perExplicit = true; takePer(tail.slice(tpos)); }
      // up to three following words: qualifier and period adjectives
      const words = /^[\s"“”'*]*((?:[A-Za-z][A-Za-z'’-]*[\s"“”'*]*){1,3})/.exec(tail.slice(tpos));
      if (words) {
        const list = words[1].split(/[\s"“”'*]+/).filter(Boolean);
        // "95% profit margins": the margin is what the percent measures
        if (unit === "percent" && list.some((x) => /^margins?$/i.test(x))) qualifier = "margin";
        for (const raw of list) {
          const w = raw.toLowerCase().replace(/['’]s$/, "");
          if (!per && /^(monthly|annual|annually|annualized|yearly|weekly|daily|quarterly)$/.test(w)) {
            per = w.startsWith("month") ? "month" : w.startsWith("week") ? "week" : w.startsWith("dai") ? "day" : w.startsWith("quarter") ? "quarter" : "year";
            perExplicit = true;
            continue;
          }
          if (!qualifier && QUALIFIERS[w]) { qualifier = QUALIFIERS[w]; continue; }
          if (qualifier) break;
        }
        if (!qualifier && unit === "count") {
          const first = list[0]?.toLowerCase();
          if (first && first.length >= 3 && !STOP_QUAL.has(first) && !/^(?:monthly|annual|annually|yearly|weekly|daily)$/.test(first)) qualifier = first;
        }
        if (qualifier && !per) {
          // "$548k MRR a month" or "$1M ARR per year"
          const restIdx = tail.slice(tpos).toLowerCase().indexOf(list[list.length - 1].toLowerCase());
          if (restIdx >= 0 && takePer(tail.slice(tpos + restIdx + list[list.length - 1].length))) perExplicit = true;
        }
      }
      if (!qualifier) {
        // qualifier written before the figure: "MRR of $548k", "raised $30M", "valued at $250M"
        const pm = /\b([A-Za-z][A-Za-z-]*)\s*(?:of|was|is|were|are|at|hit|reached|reaching|totaling|totalling|topped|:|=)?\s*$/i.exec(
          before.replace(/(?:about|approximately|around|roughly|nearly|almost|over|more than|at least|under|less than|up to|~|≈|>|<|[*_("“'])+\s*$/i, ""),
        );
        if (pm) {
          const w = pm[1].toLowerCase();
          if (QUALIFIERS[w] && (unit === "currency" ? QUALIFIER_FAMILY[QUALIFIERS[w]] !== undefined : true)) qualifier = QUALIFIERS[w];
        }
      }
      if (!per && /\b(monthly|annual|annualized|yearly)\s+(?:recurring\s+)?(?:revenue|sales|income|profit|run[- ]rate)\s*(?:of|was|is|at|hit|reached|:)?\s*(?:about|approximately|around|roughly|nearly|over|more than|~)?\s*[*_]*$/i.test(before)) {
        per = /monthly/i.test(RegExp.$1) ? "month" : "year";
        perExplicit = true;
      }
      if (!per) {
        // "barrels of petroleum per day", "(0.7 percent at a monthly rate)", "annual rate of 1,309,000"
        const clause = /^[^,;.()!?\d]{0,48}/.exec(tail)?.[0] ?? "";
        const pm2 = /\bper\s+([A-Za-z]+)\b/i.exec(clause);
        const canon = pm2 ? PER_WORDS[pm2[1].toLowerCase()] ?? PER_WORDS[pm2[1].toLowerCase().replace(/s$/, "")] : undefined;
        const rateAfter = /^\s*(?:\([^)]*\)\s*)?,?\s*at\s+an?\s+(?:seasonally\s+adjusted\s+)?(annual|annualized|monthly|quarterly|yearly|weekly)\s+rate\b/i.exec(tail);
        const rateBefore = /\b(annual|annualized|monthly|quarterly|yearly|weekly)\s+rate\s+(?:of\s+)?(?:about|approximately|around|roughly|nearly|~)?\s*$/i.exec(before);
        const word = (rateAfter ?? rateBefore)?.[1]?.toLowerCase();
        if (canon) { per = canon; perExplicit = true; }
        else if (word) {
          per = word.startsWith("month") ? "month" : word.startsWith("quarter") ? "quarter" : word.startsWith("week") ? "week" : "year";
          perExplicit = true;
        }
      }
      if (!per && qualifier === "MRR") per = "month";
      if (!per && (qualifier === "ARR" || qualifier === "run-rate")) per = "year";
      if (!per && qualifier === "MAU") per = "month";
      if (!per && qualifier === "DAU") per = "day";
      if ((qualifier === "MRR" || qualifier === "ARR" || qualifier === "run-rate") && per) perExplicit = true;
    }

    const negative = sign === "-" || sign === "−";
    let value = mant * scale;
    if (negative) value = -value;
    const d: Draft = {
      raw: text.slice(start, pos),
      value,
      unit,
      decimals,
      approx,
      start,
      end: pos,
      scaled,
    };
    if (currency) d.currency = currency;
    if (per) d.per = per;
    if (perExplicit) d.perExplicit = true;
    if (qualifier) d.qualifier = qualifier;
    if (points) { d.points = true; d.qualifier = d.qualifier ?? "percentage points"; }
    if (bound) d.bound = bound;
    if (negative) d.negative = true;
    drafts.push(d);
    NUM_TOKEN.lastIndex = Math.max(NUM_TOKEN.lastIndex, pos);
  }
  if (opts.words) {
    const taken: Span[] = [...drafts, ...consumed, ...dateSpans];
    for (const w of parseWordNumbers(text, taken, masked)) drafts.push({ ...w, scaled: w.unit !== "duration" && w.unit !== "percent" && w.value !== w.mantissa });
    drafts.sort((a, b) => a.start - b.start);
  }
  linkRanges(text, drafts);
  return drafts
    .filter((d) => !inSpans(consumed, d.start, d.end))
    .map(({ scaled: _s, ...rest }) => rest as ParsedNumber);
}

/** "$1–3 billion", "45–60 days", "between 2 and 3%": share unit, scale, currency, period and qualifier. */
function linkRanges(text: string, drafts: Draft[]): void {
  for (let i = 0; i + 1 < drafts.length; i++) {
    const a = drafts[i], b = drafts[i + 1];
    const gap = text.slice(a.end, b.start);
    const dash = /^\s?[–—-]\s?$/.test(gap);
    const between = /^\s+and\s+$/.test(gap) && /\bbetween\s+$/i.test(text.slice(Math.max(0, a.start - 9), a.start));
    // "1.8 to 2 million copies": the scale and unit of the second figure apply to the first
    const to = /^\s+to\s+$/i.test(gap) && !a.scaled && !a.currency && a.unit === "count" && !a.qualifier && !a.per;
    if (!dash && !between && !to) continue;
    if (to) {
      // "from 1.8 to 2 million" or "grew 3 to 5 times" describe a change: share scale and unit only
      const change = /\b(?:from|grew|grow|rose|rise|fell|fall|increased?|decreased?|declined?|jumped|dropped|went|climbed|up|down)\s+(?:[~≈]|about|around|roughly|nearly|approximately\s+)?$/i.test(text.slice(Math.max(0, a.start - 30), a.start));
      const bm = parseMantissa(/[\d.,]+/.exec(b.raw.replace(/^[^\d.]+/, ""))?.[0] ?? "1").value;
      const bScale = bm ? Math.abs(b.value) / bm : 1;
      if (b.scaled && Math.abs(a.value) < bm * 10) { a.value *= bScale; a.scaled = true; }
      else if (b.scaled) continue;
      if (b.unit !== "count") { a.unit = b.unit; if (b.currency) a.currency = b.currency; }
      if (b.unit === "duration") a.value *= bScale;
      if (!a.qualifier && b.qualifier) a.qualifier = b.qualifier;
      if (!a.per && b.per) { a.per = b.per; if (b.perExplicit) a.perExplicit = true; }
      if (change) continue;
      a.rangeRole = "from";
      b.rangeRole = "to";
      if (!a.bound) a.bound = "min";
      if (!b.bound) b.bound = "max";
      if (a.approx || b.approx) { a.approx = true; b.approx = true; }
      continue;
    }
    const aBare = a.unit === "count" && !a.qualifier && !a.per;
    if (aBare && b.unit !== "count") {
      a.unit = b.unit;
      if (b.unit === "duration" || (b.unit === "percent" && b.points)) {
        const bm = parseMantissa(/[\d.,]+/.exec(b.raw.replace(/^[^\d.]+/, ""))?.[0] ?? "1").value;
        const bScale = bm ? Math.abs(b.value) / bm : 1;
        a.value *= bScale;
      }
      if (b.points) a.points = true;
    }
    if (!a.scaled && b.scaled && (a.unit === b.unit || (a.unit === "currency" && b.unit === "count"))) {
      const bm = parseMantissa(/[\d.,]+/.exec(b.raw.replace(/^[^\d.]+/, ""))?.[0] ?? "1").value;
      const bScale = bm ? Math.abs(b.value) / bm : 1;
      if (Math.abs(a.value) < bm || bScale > 1) { a.value *= bScale; a.scaled = true; }
    }
    if (a.currency && !b.currency && b.unit === "count") { b.unit = "currency"; b.currency = a.currency; }
    if (b.currency && !a.currency && a.unit === "count") { a.unit = "currency"; a.currency = b.currency; }
    if (a.unit !== b.unit) continue;
    if (!a.per && b.per) { a.per = b.per; if (b.perExplicit) a.perExplicit = true; }
    if (!a.qualifier && b.qualifier) a.qualifier = b.qualifier;
    if (!a.bound) a.bound = "min";
    if (!b.bound) b.bound = "max";
    a.rangeRole = "from";
    b.rangeRole = "to";
    if (a.approx || b.approx) { a.approx = true; b.approx = true; }
  }
}

// ---------------------------------------------------------------------------
// Precision and comparison

export interface PrecisionInfo {
  mantissa: number;      // the written number before scaling, e.g. 4.6 for "$4.6M"
  scale: number;         // multiplier from mantissa to value, e.g. 1e6
  decimals: number;
  trailingZeros: number; // trailing zeros of an integer mantissa ("150" -> 1)
  sigDigits: number;     // significant digits, trailing integer zeros not counted
}

/** Precision of a figure as written, derived from its raw text and value. */
export function precisionOf(n: NormalizedNumber): PrecisionInfo {
  const m = /(\d{1,3}(?:\.\d{3})+,\d+|\d[\d,]*(?:\.\d+)?|\.\d+)/.exec(n.raw ?? "");
  let mantissa = Math.abs(n.value);
  let digits = String(mantissa);
  const wordMantissa = (n as ParsedNumber).mantissa;
  if (wordMantissa !== undefined && !m) {
    mantissa = Math.abs(wordMantissa);
    digits = String(mantissa);
  } else if (m) {
    const pm = parseMantissa(m[1]);
    if (Number.isFinite(pm.value)) { mantissa = pm.value; digits = m[1]; }
  }
  const absV = Math.abs(n.value);
  const scale = mantissa > 0 && absV > 0 ? absV / mantissa : 1;
  const decimals = Number.isFinite(n.decimals) ? n.decimals : 0;
  const pure = digits.replace(/[^\d.]/g, "");
  const [intPart = "", fracPart = ""] = pure.split(".");
  let trailingZeros = 0;
  if (decimals === 0) {
    const z = /0+$/.exec(intPart.replace(/^0+/, ""));
    trailingZeros = z ? z[0].length : 0;
  }
  const allDigits = (intPart + fracPart).replace(/^0+/, "");
  let sigDigits = decimals === 0 ? allDigits.replace(/0+$/, "").length : allDigits.length;
  if (sigDigits === 0) sigDigits = 1;
  return { mantissa, scale, decimals, trailingZeros, sigDigits };
}

function halfStep(n: NormalizedNumber, coarse: boolean): number {
  const p = precisionOf(n);
  const step = p.decimals > 0 ? Math.pow(10, -p.decimals) : coarse ? Math.pow(10, p.trailingZeros) : 1;
  return 0.5 * step * p.scale;
}

/**
 * How far a found value may sit from the claimed value and still count as the claim rounded
 * to its written precision. Exact claims are strict; "about" claims get a little extra room.
 */
export function roundingTolerance(claimed: NormalizedNumber): number {
  const abs = Math.abs(claimed.value);
  const p = precisionOf(claimed);
  const approx = claimed.approx;
  let tol = halfStep(claimed, approx);
  // A one-significant-digit figure ("$1M", "300k") is coarse: never let it absorb large gaps.
  if (p.sigDigits <= 1) tol = Math.min(tol, (approx || claimed.bound) ? 0.1 * abs : 0.02 * abs);
  if (approx && !claimed.bound) tol = Math.min(Math.max(tol, 0.02 * abs), 1.5 * tol);
  return tol + 1e-9 * Math.max(1, abs);
}

function foundTolerance(found: NormalizedNumber): number {
  const abs = Math.abs(found.value);
  const p = precisionOf(found);
  let tol = halfStep(found, true);
  if (p.sigDigits <= 1) tol = Math.min(tol, 0.1 * abs);
  return tol + 1e-9 * Math.max(1, abs);
}

export function isPoints(n: NormalizedNumber): boolean {
  return (n as ParsedNumber).points === true || n.qualifier === "percentage points";
}

const KNOWN_QUALIFIERS: ReadonlySet<string> = new Set(Object.values(QUALIFIERS));

/** False when both figures carry known qualifiers that measure different things (MRR vs users). */
export function qualifiersCompatible(a?: string, b?: string): boolean {
  if (!a || !b || a === b) return true;
  const ma = MEASURE_NAMES.has(a), mb = MEASURE_NAMES.has(b);
  if (ma && mb) {
    // a bare "ton" may be metric or short; anything else must match exactly
    const tons = ["ton", "metric ton", "short ton", "long ton"];
    return (a === "ton" && tons.includes(b)) || (b === "ton" && tons.includes(a));
  }
  if (ma || mb) return !(KNOWN_QUALIFIERS.has(ma ? b : a) || MEASURE_NAMES.has(ma ? b : a));
  if (!KNOWN_QUALIFIERS.has(a) || !KNOWN_QUALIFIERS.has(b)) return true;
  return (QUALIFIER_FAMILY[a] ?? a) === (QUALIFIER_FAMILY[b] ?? b);
}

/** "same" when compatible, "differs" for month vs year style mismatches, else "incomparable". */
export function periodCompat(a?: string, b?: string): "same" | "differs" | "incomparable" {
  if (!a || !b || a === b) return "same";
  if (TIME_PERIODS.has(a) && TIME_PERIODS.has(b)) return "differs";
  return "incomparable";
}

/** Factor that converts an amount per `from` into an amount per `to` (only month <-> year). */
export function periodFactor(from?: string, to?: string): number | undefined {
  if (from === "month" && to === "year") return 12;
  if (from === "year" && to === "month") return 1 / 12;
  return undefined;
}

function nearlyEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

function compareMagnitudes(claimed: NormalizedNumber, found: NormalizedNumber): Comparison {
  const cv = claimed.value, fv = found.value;
  const eq = nearlyEqual(cv, fv);
  const cb = (claimed as ParsedNumber).rangeRole ? undefined : claimed.bound;
  const fb = (found as ParsedNumber).rangeRole ? undefined : found.bound;
  const tol = roundingTolerance(claimed);
  const eps = 1e-9 * Math.max(1, Math.abs(cv));
  if (cb === "min") {
    if (fb === "max") return fv <= cv + eps ? "different" : "incomparable";
    if (fb === "min") return eq ? "equal" : fv > cv && fv <= 2 * cv ? "rounded_equal" : "incomparable";
    if (fv < cv - eps) return "different";
    return fv <= 2 * Math.abs(cv) + eps ? "rounded_equal" : "incomparable";
  }
  if (cb === "max") {
    if (fb === "min") return fv >= cv - eps ? "different" : "incomparable";
    if (fb === "max") return eq ? "equal" : fv < cv && fv >= cv / 2 ? "rounded_equal" : "incomparable";
    if (fv > cv + eps) return "different";
    return fv >= cv / 2 - eps ? "rounded_equal" : "incomparable";
  }
  if (fb === "min") {
    if (cv < fv - tol) return "different";
    // "1M copies" restating "over a million copies": a one-significant-digit claim at the bound itself
    if (eq) return claimed.approx || precisionOf(claimed).sigDigits <= 1 ? "rounded_equal" : "incomparable";
    return "incomparable";
  }
  if (fb === "max") {
    if (cv > fv + tol) return "different";
    if (eq) return claimed.approx ? "rounded_equal" : "incomparable";
    return "incomparable";
  }
  if (eq) return "equal";
  const diff = Math.abs(cv - fv);
  if (diff <= tol) return "rounded_equal";
  // The source is less precise than the claim ("$4.61M" vs "$4.6M"): consistent but not confirmable.
  if (diff <= foundTolerance(found)) return "incomparable";
  // The claim truncates the source ("$61,600" for $61,600.6): not a rounding, but not a contradiction either.
  if (!claimed.approx && Math.abs(fv) >= Math.abs(cv) && Math.abs(fv) - Math.abs(cv) < 2 * halfStep(claimed, false) && Math.sign(fv) === Math.sign(cv)) return "incomparable";
  return "different";
}

/**
 * Compare a claimed figure with one found in a source.
 * - "equal": same value. "rounded_equal": the claim is the found value rounded to the claim's precision
 *   (or satisfies the claim's bound). "different": same kind of figure, different value (including a
 *   monthly vs annual mismatch). "incomparable": different units, currencies, qualifiers or rate bases.
 */
export function compareValues(claimed: NormalizedNumber, found: NormalizedNumber): Comparison {
  if (claimed.unit !== found.unit || claimed.unit === "unknown") return "incomparable";
  if (claimed.unit === "currency" && (claimed.currency ?? "USD") !== (found.currency ?? "USD")) return "incomparable";
  if (claimed.unit === "percent" && isPoints(claimed) !== isPoints(found)) return "incomparable";
  const pc = periodCompat(claimed.per, found.per);
  if (pc === "incomparable") return "incomparable";
  if (!qualifiersCompatible(claimed.qualifier, found.qualifier)) return "incomparable";
  const v = compareMagnitudes(claimed, found);
  if (pc === "differs") return v === "incomparable" ? "incomparable" : "different";
  return v;
}

/** The found figure re-expressed per the claim's period (month <-> year only), or undefined. */
export function scaleToPeriod(found: NormalizedNumber, per: string): NormalizedNumber | undefined {
  const f = periodFactor(found.per, per);
  if (f === undefined) return undefined;
  const scaled: ParsedNumber = { ...found, value: found.value * f, per, raw: found.raw };
  // precision follows the scaled magnitude: keep decimals but no rounding credit from the source
  return scaled;
}

/** Short human description of a figure, e.g. "$4.6M (per month)". */
export function describeNumber(n: NormalizedNumber): string {
  let s = n.raw.trim();
  if (n.qualifier && KNOWN_QUALIFIERS.has(n.qualifier) && !s.toLowerCase().includes(n.qualifier.toLowerCase())) s += ` ${n.qualifier}`;
  if (n.per && n.qualifier !== "MRR" && n.qualifier !== "ARR") s += ` per ${n.per}`;
  return s;
}

/** Build a NormalizedNumber for a caller-supplied value (Claim.value / Claim.unit). */
export function numberFromValue(value: number, unit: Unit = "count"): ParsedNumber {
  const raw = String(value);
  const dot = raw.indexOf(".");
  return {
    raw,
    value,
    unit,
    currency: unit === "currency" ? "USD" : undefined,
    decimals: dot >= 0 && !raw.includes("e") ? raw.length - dot - 1 : 0,
    approx: false,
    start: 0,
    end: raw.length,
  };
}
