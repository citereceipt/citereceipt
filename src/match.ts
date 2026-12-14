// Rule-based claim matcher: finds a claimed figure in source text and judges the surrounding context.
import type { Claim, RuleMatchResult as ClaimResult, NormalizedNumber } from "./types.js";
import {
  MONTHS,
  compareValues,
  describeNumber,
  isMaterialFigure,
  numberFromValue,
  parseDates,
  parseNumbers,
  periodFactor,
  precisionOf,
  qualifiersCompatible,
  roundingTolerance,
  scaleToPeriod,
  type Comparison,
  type DateMention,
  type ParsedNumber,
  type Span,
} from "./normalize.js";

export type MatchResult = Omit<ClaimResult, "source">;

/** Context score needed before a matching value counts as supported. */
export const SUPPORT_THRESHOLD = 0.35;
/** Context score needed before a different value is reported as a mismatch (higher when digits differ a lot). */
export const MISMATCH_THRESHOLD = 0.5;
export const MISMATCH_THRESHOLD_LOOSE = 0.65;
/** Characters on each side of a figure that count as its neighbourhood. */
export const WINDOW = 250;

export const STOPWORDS: ReadonlySet<string> = new Set(
  (
    "a about above after again against all almost also although am among an and another any are around as at be because been " +
    "before being below between both but by can could did do does doing done down during each either else even ever every few " +
    "for from further had has have having he her here hers herself him himself his how however i if in into is it its itself " +
    "just least less like made make makes many may me might more most much must my myself near nearly neither no nor not now of " +
    "off often on once one only onto or other others our ours ourselves out over own per perhaps quite rather really same she " +
    "should since so some such than that the their theirs them themselves then there these they this those though through thus " +
    "to too toward towards under until up upon us very via was we well were what when where whether which while who whom whose " +
    "why will with within without would yet you your yours yourself yourselves e.g i.e etc vs approximately roughly around " +
    "million billion trillion thousand percent per cent k m bn mn pct x times roughly reportedly according said says say new " +
    "first second third last next later still already than about over under least most plus u.s u.s.a usa u.k uk eu"
  ).split(/\s+/),
);

const GENERIC_CAPS: ReadonlySet<string> = new Set([
  "the", "a", "an", "in", "on", "at", "by", "for", "from", "of", "to", "and", "but", "or", "its", "it", "this", "that",
  "these", "those", "their", "his", "her", "our", "we", "they", "he", "she", "i", "you", "only", "about", "over", "more",
  "after", "before", "since", "during", "with", "without", "as", "if", "when", "while", "although", "though", "even",
  "every", "each", "all", "most", "some", "many", "few", "no", "not", "one", "two", "three", "first", "second", "third",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "today", "yesterday",
  "american", "americans", "british", "european", "europeans", "chinese", "canadian", "canadians", "japanese",
  "german", "germans", "french", "indian", "indians", "australian", "australians", "mexican", "mexicans",
  "united", "states", "kingdom", "national", "federal", "government", "q1", "q2", "q3", "q4", "h1", "h2",
]);

// ---------------------------------------------------------------------------
// Terms

const TERM_RE = /[A-Za-z][A-Za-z0-9]*(?:['’][A-Za-z]+)?(?:\.[A-Za-z0-9]+)*/g;

/** Light synonyms, applied after stemming: words that name the same metric or event meet. */
export const SYNONYMS: Readonly<Record<string, string>> = {
  rival: "competitor", competitor: "competitor", competitior: "competitor",
  fell: "declin", fall: "declin", fallen: "declin", declin: "declin", decreas: "declin", drop: "declin", dropp: "declin", plung: "declin",
  rose: "increas", rise: "increas", risen: "increas", increas: "increas", grew: "increas", grow: "increas", grown: "increas", jump: "increas", climb: "increas",
  sold: "sell", sell: "sell", sale: "sell", sal: "sell",
  bought: "buy", buy: "buy", acquir: "buy", acquisition: "buy", purchas: "buy",
  earn: "earn", earning: "earn",
  monthly: "month", annual: "year", annually: "year", annualiz: "year", yearly: "year", weekly: "week", daily: "day",
  staff: "employe", employe: "employe", headcount: "employe",
  valu: "valuation", valuation: "valuation",
  fundrais: "rais", rais: "rais",
  pass: "pass", cross: "pass", surpass: "pass", exceed: "pass", topp: "pass",
};

/** The distinctive label of a domain-like name: "Arcade.dev" -> "arcade", "fly.pieter.com" -> "fly". */
function domainStem(w: string): string {
  const labels = w.split(".").filter(Boolean);
  if (labels.every((l) => l.length <= 1)) return w; // "u.s", "e.g"
  const core = labels.filter((l, i) => !(i === 0 && l === "www") && !(i === labels.length - 1 && labels.length > 1 && /^[a-z]{2,6}$/.test(l)));
  return core[0] ?? labels[0];
}

/** Light, deterministic stemmer so that "launched"/"launch" and "users"/"user" meet. */
export function stem(word: string): string {
  let w = word.toLowerCase().replace(/['’]s?$/, "");
  if (w.includes(".")) {
    w = domainStem(w);
    if (w.includes(".")) return w;
  }
  const cut = (suffix: string, repl = ""): boolean => {
    if (w.endsWith(suffix) && w.length - suffix.length + repl.length >= 3) { w = w.slice(0, w.length - suffix.length) + repl; return true; }
    return false;
  };
  if (SYNONYMS[w]) return SYNONYMS[w];
  if (!cut("ies", "y") && !cut("sses", "ss") && !(w.endsWith("ss") || w.endsWith("us") || w.endsWith("is"))) cut("s");
  if (!cut("ing")) cut("ed");
  if (w.length > 3 && w.endsWith("e")) w = w.slice(0, -1);
  return SYNONYMS[w] ?? w;
}

export interface ClaimTerm {
  stem: string;
  /** The word as first written in the claim (for plain-language reasons). */
  word?: string;
  entity: boolean;
  keyword: boolean;
  /** Capitalized only because it starts the sentence: an entity unless the source uses it in lower case. */
  initialCap?: string;
}

/** Common words that often start a sentence; never treated as names. */
const COMMON_STARTERS: ReadonlySet<string> = new Set((
  "however also overall meanwhile still yet today since although despite most many several both total average median " +
  "revenue revenues sales users downloads prices price costs cost growth unemployment inflation employment payroll payrolls " +
  "wages earnings profit profits income spending margins margin shares stocks traffic usage adoption monthly annual weekly " +
  "daily global average consumer consumers customers subscribers players followers apps games companies businesses " +
  "founders developers teams team people workers jobs hiring funding investment investors valuation market markets " +
  "demand supply output production exports imports trade rates rate interest debt deficit budget population households " +
  "home homes rent rents survey respondents report reports data analysis research study studies estimates estimate " +
  "according roughly approximately nearly almost around about over under more less fewer just only even another other " +
  "every each new old first second third last next early late recent current former latest top bottom half quarter " +
  "year years month months week weeks day days launch launched founded built started reached hit grew rose fell dropped " +
  "gross net steam mobile web online paid free open solo small large big fast slow copies units views visits visitors " +
  "members signups installs stars wishlists records record share percent percentage gdp cpi there here what which who"
).split(/\s+/));

function isMonthWord(w: string): boolean {
  return MONTHS[w.toLowerCase().replace(/\.$/, "")] !== undefined && w.length >= 3;
}

/**
 * Header labels of a table-row claim ("Product (team): Postiz; Speed to pace: ~21 months"): context,
 * not subject words. Recognised only in the "Label: <row key>; Label: cell" form that extractClaims
 * writes, with the row key passed as the claim's first keyword.
 */
export function tableLabelSpans(text: string, keywords: readonly string[] = []): Span[] {
  const key = keywords[0]?.trim();
  if (!key) return [];
  const m = /^([^:;|\n]{1,60}?):\s+/.exec(text);
  if (!m || !text.slice(m[0].length).startsWith(key)) return [];
  const out: Span[] = [{ start: 0, end: m[0].length }];
  const rest = m[0].length + key.length;
  const m2 = /^;\s+([^:;|\n]{1,60}?):\s+/.exec(text.slice(rest));
  if (m2) out.push({ start: rest + 1, end: rest + m2[0].length });
  return out;
}

/**
 * Content terms of a claim (stopwords, figures and dates removed). Proper names are flagged as
 * entities; supplied keywords are always included.
 */
export function claimTerms(text: string, keywords: readonly string[] = [], skip: readonly Span[] = []): ClaimTerm[] {
  const out = new Map<string, ClaimTerm>();
  const tokens: { tok: string; start: number; initial: boolean }[] = [];
  TERM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TERM_RE.exec(text)) !== null) {
    const start = m.index;
    if (skip.some((s) => start < s.end && start + m![0].length > s.start)) continue;
    const before = text.slice(Math.max(0, start - 3), start);
    const initial = start === 0 || /(?:[.!?:;|([\n]|^)\s*["“'*_]*$/.test(before) || /^\s*["“'*_]*$/.test(text.slice(0, start));
    tokens.push({ tok: m[0], start, initial });
  }
  const capsElsewhere = new Set<string>();
  for (const t of tokens) if (!t.initial && /^[A-Z]/.test(t.tok)) capsElsewhere.add(t.tok.toLowerCase());
  for (const t of tokens) {
    const lower = t.tok.toLowerCase();
    if (STOPWORDS.has(lower) || lower.length < 2 || isMonthWord(t.tok) || /^(?:q[1-4]|h[12]|fy\d{2,4})$/.test(lower)) continue;
    const s = stem(t.tok);
    if (STOPWORDS.has(s)) continue;
    const shortAcronym = /^[A-Z]{1,4}$/.test(t.tok) || /^(?:[A-Za-z]\.)+[A-Za-z]?$/.test(t.tok + ".");
    const distinctive = /[a-z][A-Z]|[A-Za-z]\d|\d[A-Za-z]|\./.test(t.tok);
    let entity = false;
    let initialCap: string | undefined;
    if (/^[A-Z]/.test(t.tok) && !shortAcronym && !GENERIC_CAPS.has(lower)) {
      entity = !t.initial || distinctive || capsElsewhere.has(lower);
      if (!entity && !COMMON_STARTERS.has(lower) && !COMMON_STARTERS.has(s) && !/^[A-Z]+$/.test(t.tok)) initialCap = t.tok;
    } else if (distinctive && /[A-Z]/.test(t.tok) && !shortAcronym) {
      entity = true;
    }
    const prev = out.get(s);
    if (prev) {
      prev.entity = prev.entity || entity;
      if (!/^[A-Z]/.test(t.tok)) prev.initialCap = undefined; // also written in lower case in the claim
      continue;
    }
    const term: ClaimTerm = { stem: s, word: t.tok, entity, keyword: false };
    if (initialCap) term.initialCap = initialCap;
    out.set(s, term);
  }
  for (const kw of keywords) {
    TERM_RE.lastIndex = 0;
    let km: RegExpExecArray | null;
    while ((km = TERM_RE.exec(kw)) !== null) {
      const lower = km[0].toLowerCase();
      if (STOPWORDS.has(lower) || lower.length < 2) continue;
      const s = stem(km[0]);
      const entity = /^[A-Z]/.test(km[0]) && !/^[A-Z]{1,4}$/.test(km[0]) && !GENERIC_CAPS.has(lower);
      const prev = out.get(s);
      if (prev) { prev.keyword = true; prev.entity = prev.entity || entity; }
      else out.set(s, { stem: s, word: km[0], entity, keyword: true });
    }
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// Source index (cached per source text)

export interface SourceIndex {
  text: string;
  numbers: ParsedNumber[];
  dates: DateMention[];
  months: { month: number; start: number; end: number }[];
  sentences: Span[];
  positions: Map<string, number[]>;
  sentenceDf: Map<string, number>;
  sentenceProper: string[][]; // per sentence: stems of capitalized, non-initial words (possible names)
  sentenceNumbers: ParsedNumber[][]; // per sentence: the figures in it
  colYear: Map<number, number>; // figure start -> year heading its table column
  years: Set<number>;
  /** Stems in the page's title or heading (its first line, or first 160 characters). */
  headStems: Set<string>;
  headEnd: number;
}

const ABBREV = new Set(["e.g", "i.e", "vs", "mr", "mrs", "ms", "dr", "st", "inc", "ltd", "co", "corp", "no", "approx", "est", "etc", "fig", "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec", "u.s", "u.k", "jr", "sr", "al", "ca", "p", "pp"]);

const TABLE_LIKE = /\||\t|\S {3,}\S/;

/** A newline inside wrapped prose (PDF text) does not end a sentence; table rows and short lines do. */
function isSoftWrap(line: string, next: string): boolean {
  if (!next.trim() || !line.trim()) return false;
  if (TABLE_LIKE.test(line.trim()) || TABLE_LIKE.test(next.trim())) return false;
  if (line.trim().length < 40) return false;
  if (/^\s*(?:[-*•+]|\d{1,3}[.)])\s/.test(next) || /^\s*#/.test(next)) return false;
  if (/[:.!?]["'”’)]*\s*$/.test(line)) return false;
  return true;
}

/** Split text into sentence spans. Table rows and paragraph breaks end a sentence; wrapped prose lines do not. */
export function sentenceSpans(text: string): Span[] {
  const spans: Span[] = [];
  let start = 0;
  const push = (end: number): void => {
    let s = start, e = end;
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    if (e > s) spans.push({ start: s, end: e });
  };
  let lineStart = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") {
      const line = text.slice(lineStart, i);
      const nl = text.indexOf("\n", i + 1);
      const next = text.slice(i + 1, nl < 0 ? text.length : nl);
      lineStart = i + 1;
      if (isSoftWrap(line, next)) continue;
      push(i); start = i + 1; continue;
    }
    if (ch === "." || ch === "!" || ch === "?") {
      let j = i + 1;
      while (j < text.length && /["'”’)\]*_]/.test(text[j])) j++;
      if (j < text.length && !/\s/.test(text[j])) continue;
      let k = j;
      while (k < text.length && (text[k] === " " || text[k] === "\t" || text[k] === "\n")) k++;
      if (k < text.length && !/[A-Z0-9"“'(\[$€£*_~]/.test(text[k]) && text[k] !== "\n") continue;
      if (ch === ".") {
        const w = /(?:^|[^A-Za-z0-9.])([A-Za-z][A-Za-z.]*)$/.exec(text.slice(Math.max(0, i - 12), i))?.[1]?.toLowerCase() ?? "";
        if (ABBREV.has(w) || /^[a-z]$/.test(w)) continue;
      }
      push(j);
      start = j;
      i = j - 1;
    }
  }
  push(text.length);
  return spans;
}

/** Years that head the columns of a plain-text table, mapped onto the figures in its rows (by right edge). */
function columnYears(text: string, numbers: readonly ParsedNumber[]): Map<number, number> {
  const out = new Map<number, number>();
  const lines: { start: number; end: number }[] = [];
  let ls = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text[i] === "\n") { lines.push({ start: ls, end: i }); ls = i + 1; }
  }
  const headers = new Map<number, { year: number; endCol: number }[]>();
  lines.forEach((l, li) => {
    const t = text.slice(l.start, l.end);
    if (!/\S {2,}\S/.test(t)) return;
    const ys: { year: number; endCol: number }[] = [];
    const re = /(?<![\d,.])((?:19|20)\d{2})[ep]?(?![\d,.])/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(t)) !== null) ys.push({ year: +m[1], endCol: m.index + m[0].length });
    const other = t.replace(re, "").replace(/[A-Za-z]+/g, "").replace(/[\s\d–—\-|:()]+/g, "");
    if (ys.length >= 2 && other.length === 0) headers.set(li, ys);
  });
  if (headers.size === 0) return out;
  let li = 0;
  for (const n of numbers) {
    while (li < lines.length - 1 && lines[li].end < n.start) li++;
    const line = text.slice(lines[li].start, lines[li].end);
    if (!/\S {2,}\S/.test(line) || headers.has(li)) continue;
    for (let h = li - 1; h >= Math.max(0, li - 14); h--) {
      const hy = headers.get(h);
      if (!hy) continue;
      const endCol = n.end - lines[li].start;
      let best: { year: number; d: number } | undefined;
      for (const y of hy) {
        const d = Math.abs(y.endCol - endCol);
        if (!best || d < best.d) best = { year: y.year, d };
      }
      if (best && best.d <= 3) out.set(n.start, best.year);
      break;
    }
  }
  return out;
}

function sentenceAt(spans: Span[], pos: number): number {
  let lo = 0, hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].end <= pos) lo = mid + 1;
    else if (spans[mid].start > pos) hi = mid - 1;
    else return mid;
  }
  return Math.max(0, Math.min(spans.length - 1, lo));
}

const MONTH_NAME_RE = /\b(Jan(?:uary)?|Feb(?:ruary)?|March|Mar\.?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b/g;

function monthMentions(text: string): { month: number; start: number; end: number }[] {
  const out: { month: number; start: number; end: number }[] = [];
  MONTH_NAME_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MONTH_NAME_RE.exec(text)) !== null) {
    const word = m[1].replace(/\.$/, "");
    // "May" and "March" are often verbs: only count them next to a year or day
    if ((word === "May" || word === "March" || word === "Mar") && !/^\.?\s+(?:\d{1,2}\b|(?:19|20)\d{2})/.test(text.slice(m.index + m[0].length, m.index + m[0].length + 8))) continue;
    const month = MONTHS[word.toLowerCase()];
    if (month) out.push({ month, start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** Acronyms that also stand for their words: "MRR" is monthly revenue, "ARR" annual revenue. */
const TERM_EXPANSIONS: Readonly<Record<string, readonly string[]>> = {
  mrr: ["month", "revenu"], arr: ["year", "revenu"], gmv: ["sell"], mau: ["month", "user"], dau: ["day", "user"],
  cagr: ["increas"], yoy: ["year", "increas"], mo: ["month"], yr: ["year"],
};
const PHRASE_EXPANSIONS: ReadonlyArray<[RegExp, readonly string[]]> = [
  [/\bmonthly recurring revenue\b/gi, ["mrr"]],
  [/\b(?:annual|annualized|yearly) recurring revenue\b|\brun[- ]rate\b/gi, ["arr"]],
];

const indexCache = new Map<string, SourceIndex>();

/** Parse and index a source text once; results are cached for repeated claims against one source. */
export function buildSourceIndex(text: string): SourceIndex {
  const hit = indexCache.get(text);
  if (hit) return hit;
  const sentences = sentenceSpans(text);
  const positions = new Map<string, number[]>();
  const sentenceSets = new Map<string, Set<number>>();
  const sentenceProper: string[][] = sentences.map(() => []);
  TERM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  let si = 0;
  const add = (st: string, at: number): void => {
    let list = positions.get(st);
    if (!list) { list = []; positions.set(st, list); }
    if (list[list.length - 1] !== at) list.push(at);
    let set = sentenceSets.get(st);
    if (!set) { set = new Set(); sentenceSets.set(st, set); }
    set.add(si);
  };
  // phrases that name the same metric as an acronym: "monthly recurring revenue" is MRR
  const phraseAt = new Map<number, string[]>();
  for (const [re, stems] of PHRASE_EXPANSIONS) {
    re.lastIndex = 0;
    let pm: RegExpExecArray | null;
    while ((pm = re.exec(text)) !== null) phraseAt.set(pm.index, [...(phraseAt.get(pm.index) ?? []), ...stems]);
  }
  while ((m = TERM_RE.exec(text)) !== null) {
    const lower = m[0].toLowerCase();
    while (si < sentences.length - 1 && sentences[si].end <= m.index) si++;
    for (const extra of phraseAt.get(m.index) ?? []) add(extra, m.index);
    if (STOPWORDS.has(lower)) continue;
    const s = stem(m[0]);
    add(s, m.index);
    for (const extra of TERM_EXPANSIONS[lower] ?? []) add(extra, m.index);
    if (/^[A-Z]/.test(m[0]) && !/^[A-Z]{1,4}$/.test(m[0]) && !GENERIC_CAPS.has(lower) && !isMonthWord(m[0]) && m.index > sentences[si].start) {
      sentenceProper[si]?.push(s);
    }
  }
  const sentenceDf = new Map<string, number>();
  for (const [k, v] of sentenceSets) sentenceDf.set(k, v.size);
  const dates = parseDates(text);
  const numbers = parseNumbers(text, { words: true });
  const sentenceNumbers: ParsedNumber[][] = sentences.map(() => []);
  for (const n of numbers) sentenceNumbers[sentenceAt(sentences, n.start)]?.push(n);
  const years = new Set<number>();
  for (const d of dates) if (d.year) years.add(d.year);
  const nl = text.indexOf("\n");
  const headEnd = nl > 0 && nl <= 200 ? nl : Math.min(text.length, 160);
  const headStems = new Set<string>();
  for (const [st, list] of positions) if (list[0] !== undefined && list[0] < headEnd) headStems.add(st);
  const idx: SourceIndex = {
    headStems,
    headEnd,
    text,
    numbers,
    sentenceNumbers,
    colYear: columnYears(text, numbers),
    dates,
    months: monthMentions(text),
    sentences,
    positions,
    sentenceDf,
    sentenceProper,
    years,
  };
  if (indexCache.size >= 16) indexCache.delete(indexCache.keys().next().value as string);
  indexCache.set(text, idx);
  return idx;
}

function nearest(list: number[] | undefined, pos: number): number | undefined {
  if (!list || list.length === 0) return undefined;
  let lo = 0, hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid] < pos) lo = mid + 1;
    else hi = mid;
  }
  let best = list[lo];
  if (lo > 0 && Math.abs(list[lo - 1] - pos) < Math.abs(best - pos)) best = list[lo - 1];
  return best;
}

function anyIn(list: number[] | undefined, lo: number, hi: number): boolean {
  if (!list || list.length === 0) return false;
  let a = 0, b = list.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (list[mid] < lo) a = mid + 1;
    else b = mid;
  }
  return a < list.length && list[a] < hi;
}

export interface ContextScore {
  score: number;          // 0..1 weighted share of claim terms found near the figure
  matched: number;        // number of terms found within the window
  entityNear: boolean;    // a claim entity sits in the figure's sentence (or the one before, with no other name)
  entityInWindow: boolean;
  matchedTerms: string[];
  closeness: number;      // 0..1, how close the matched terms sit to the figure (tie-breaker)
}

/** Score how well the neighbourhood of a source position matches the claim's terms. */
export function scoreContext(idx: SourceIndex, terms: readonly ClaimTerm[], start: number, end: number): ContextScore {
  const n = Math.max(1, idx.sentences.length);
  const si = sentenceAt(idx.sentences, start);
  const sent = idx.sentences[si] ?? { start: 0, end: idx.text.length };
  const prev = si > 0 ? idx.sentences[si - 1] : undefined;
  let total = 0, got = 0, matched = 0, absent = 0, wsum = 0, wcount = 0;
  let entityNear = false, entityInWindow = false, closeSum = 0, closeW = 0;
  const matchedTerms: string[] = [];
  const termStems = new Set(terms.map((t) => t.stem));
  // other proper names in the figure's sentence (a different entity owning this figure)
  const foreignInSentence = (idx.sentenceProper[si] ?? []).some((p) => !termStems.has(p));
  for (const t of terms) {
    const df = idx.sentenceDf.get(t.stem) ?? 0;
    if (df === 0) { absent++; continue; }
    let w = Math.log(1 + n / df);
    if (t.entity) w *= 1.5;
    if (t.keyword) w *= 1.5;
    total += w; wsum += w; wcount++;
    const list = idx.positions.get(t.stem);
    const mid = (start + end) / 2;
    const p = nearest(list, mid);
    if (p === undefined) continue;
    // any occurrence inside the sentence counts fully
    let prox = 0;
    const inSentence = anyIn(list, sent.start, sent.end);
    if (inSentence) prox = 1;
    else if (Math.abs(p - mid) <= WINDOW) prox = 0.5;
    if (prox > 0) {
      matched++; matchedTerms.push(t.word ?? t.stem); got += w * prox;
      closeSum += w * Math.max(0, 1 - Math.abs(p - mid) / WINDOW); closeW += w;
    }
    if (t.entity) {
      if (inSentence) entityNear = true;
      else if (prev && !foreignInSentence && anyIn(list, prev.start, prev.end)) entityNear = true;
      if (prox > 0) entityInWindow = true;
    }
  }
  const mean = wcount ? wsum / wcount : 1;
  const denom = total + 0.25 * mean * absent;
  return { score: denom > 0 ? got / denom : 0, matched, entityNear, entityInWindow, matchedTerms, closeness: closeW ? closeSum / closeW : 0 };
}

// ---------------------------------------------------------------------------
// Evidence

/** A quote of at most `max` characters around [start, end), cut at word boundaries. */
export function evidenceQuote(text: string, start: number, end: number, max = 300): { quote: string; location: string } {
  const len = Math.max(0, end - start);
  const room = Math.max(0, max - 2 - len);
  let a = Math.max(0, start - Math.floor(room / 2));
  let b = Math.min(text.length, end + Math.ceil(room / 2));
  // give unused room on one side to the other
  if (a === 0) b = Math.min(text.length, a + max - 2);
  if (b === text.length) a = Math.max(0, b - (max - 2));
  if (a > 0 && !/\s/.test(text[a - 1])) {
    const sp = text.slice(a, start).search(/\s/);
    if (sp >= 0) a = a + sp + 1;
  }
  if (b < text.length && !/\s/.test(text[b])) {
    const seg = text.slice(end, b);
    const sp = Math.max(seg.lastIndexOf(" "), seg.lastIndexOf("\n"), seg.lastIndexOf("\t"));
    if (sp >= 0) b = end + sp;
  }
  let quote = text.slice(a, b).replace(/\s+/g, " ").trim();
  if (a > 0) quote = "…" + quote;
  if (b < text.length) quote = quote + "…";
  if (quote.length > max) quote = quote.slice(0, max - 1) + "…";
  return { quote, location: `char ${start}` };
}

// ---------------------------------------------------------------------------
// Dates attached to figures

export interface DateRef { year?: number; month?: number; day?: number; quarter?: number }

interface MonthLike { month?: number; year?: number; day?: number; quarter?: number; start: number; end: number }

function dateLikes(dates: readonly DateMention[], months: readonly { month: number; start: number; end: number }[]): MonthLike[] {
  const out: MonthLike[] = dates.map((d) => ({ year: d.year, month: d.month, day: d.day, quarter: d.quarter, start: d.start, end: d.end }));
  for (const m of months) if (!dates.some((d) => m.start < d.end && m.end > d.start)) out.push(m);
  return out.sort((a, b) => a.start - b.start);
}

/** The date written closest to a figure (just after or just before it), with no other figure in between. */
function attachedDate(text: string, fig: Span, likes: readonly MonthLike[], figures: readonly Span[]): DateRef | undefined {
  const between = (a: number, b: number): boolean => figures.some((f) => f.start >= a && f.start < b && f.start !== fig.start);
  let best: MonthLike | undefined;
  let bestD = Infinity;
  for (const d of likes) {
    if (d.start >= fig.end) {
      const dist = d.start - fig.end;
      if (dist <= 40 && dist < bestD && !between(fig.end, d.start) && !/[.;!?\n]/.test(text.slice(fig.end, d.start))) { best = d; bestD = dist; }
    } else if (d.end <= fig.start) {
      const dist = fig.start - d.end;
      if (dist <= 30 && dist < bestD && !between(d.end, fig.start) && !/[.;!?\n]/.test(text.slice(d.end, fig.start))) { best = d; bestD = dist; }
    }
  }
  if (!best || (!best.year && !best.month && !best.quarter)) return undefined;
  return { year: best.year, month: best.month, day: best.day, quarter: best.quarter };
}

/** True when two dates share at least one comparable field and agree on all shared fields. */
function datesAgree(a: DateRef, b: DateRef): boolean {
  let compared = 0;
  for (const k of ["year", "month", "quarter"] as const) {
    if (a[k] !== undefined && b[k] !== undefined) {
      if (a[k] !== b[k]) return false;
      compared++;
    }
  }
  return compared > 0;
}

function datesConflict(a: DateRef, b: DateRef): boolean {
  return (["year", "month", "quarter"] as const).some((k) => a[k] !== undefined && b[k] !== undefined && a[k] !== b[k]);
}

type DateStatus = "match" | "conflict" | "unknown" | "weak" | "absent";

function sourceAttached(idx: SourceIndex, likes: readonly MonthLike[], f: ParsedNumber): DateRef | undefined {
  const col = idx.colYear.get(f.start);
  if (col) return { year: col };
  return attachedDate(idx.text, f, likes, idx.numbers);
}

/**
 * Does the source tie this figure to the claim's date? `ref` is the date attached to the claimed figure,
 * `all` every date in the claim (so "10% below the October 2025 rate" can match either date).
 * Returns the status and a strength for ranking (0.15 attached, 0.1 same sentence, 0.05 nearby).
 */
function dateCheck(ref: DateRef | undefined, all: readonly DateRef[], idx: SourceIndex, likes: readonly MonthLike[], f: ParsedNumber): { status: DateStatus; strength: number } {
  if (!ref) return { status: "unknown", strength: 0 };
  const sa = sourceAttached(idx, likes, f);
  if (sa) {
    if (datesAgree(sa, ref)) return { status: "match", strength: 0.15 };
    if (all.some((d) => datesAgree(sa, d))) return { status: "match", strength: 0.1 };
    if (datesConflict(sa, ref)) return { status: "conflict", strength: 0 };
  }
  const si = sentenceAt(idx.sentences, f.start);
  const sent = idx.sentences[si];
  if (sent) {
    const inSent = likes.filter((d) => d.start >= sent.start && d.end <= sent.end);
    if (inSent.some((d) => datesAgree(d, ref) || all.some((c) => datesAgree(d, c)))) return { status: "match", strength: 0.1 };
    // a date that plainly belongs to another figure of the sentence ("... than $37,600 in 2012-13") is no conflict
    const peers = idx.sentenceNumbers[si] ?? [];
    const ownedByOther = (d: Span): boolean =>
      peers.some((g) => g.start > f.start && g.end <= d.start && d.start - g.end <= 12 &&
        !peers.some((h) => h.start > g.start && h.start < d.start));
    if (inSent.some((d) => datesConflict(d, ref) && !ownedByOther(d))) return { status: "conflict", strength: 0 };
  }
  const near = likes.filter((d) => d.start >= f.start - 150 && d.end <= f.end + 150);
  if (near.some((d) => datesAgree(d, ref))) return { status: "match", strength: 0.05 };
  if (ref.year) {
    if (idx.years.has(ref.year)) return { status: "weak", strength: 0 };
    return { status: idx.years.size === 0 ? "unknown" : "absent", strength: 0 };
  }
  return { status: "unknown", strength: 0 };
}

function describeDate(d: DateRef): string {
  const names = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return [d.day, d.month ? names[d.month] : undefined, d.quarter ? `Q${d.quarter}` : undefined, d.year].filter((x) => x !== undefined).join(" ");
}

// ---------------------------------------------------------------------------
// Ownership: when several figures share a sentence, each context word belongs to the nearest one.

function termWeight(idx: SourceIndex, t: ClaimTerm): number {
  const df = idx.sentenceDf.get(t.stem) ?? 0;
  if (df === 0) return 0;
  let w = Math.log(1 + Math.max(1, idx.sentences.length) / df);
  if (t.entity) w *= 1.5;
  if (t.keyword) w *= 1.5;
  return w;
}

const CLAUSE_BREAK = /,|\band\b|\bwhile\b|\bbut\b|\bwhereas\b|\bcompared\b|—| – /g;

/** Distance from a word to a figure; clause breaks add 60, a semicolon acts as a wall. */
function ownerDistance(text: string, p: number, g: Span): number {
  const [a, b] = p < g.start ? [p, g.start] : [g.end, p];
  const seg = text.slice(a, b);
  const breaks = seg.match(CLAUSE_BREAK)?.length ?? 0;
  const walls = seg.split(";").length - 1;
  return Math.max(0, b - a) + 60 * breaks + 1000 * walls;
}

/** Weighted mean distance from a figure to the nearest occurrence of each given term in its sentence. */
function meanTermDistance(idx: SourceIndex, f: Span, stems: Iterable<string>, weight: ReadonlyMap<string, number>): number {
  const si = sentenceAt(idx.sentences, f.start);
  const sent = idx.sentences[si];
  if (!sent) return Infinity;
  const lo = si > 0 && ANAPHORA.test(idx.text.slice(sent.start, sent.end)) ? idx.sentences[si - 1].start : sent.start;
  let sum = 0, wsum = 0;
  for (const st of stems) {
    const w = weight.get(st) ?? 0;
    let best = Infinity;
    for (const p of idx.positions.get(st) ?? []) if (p >= lo && p < sent.end) best = Math.min(best, ownerDistance(idx.text, p, f));
    if (best === Infinity || w === 0) continue;
    sum += w * best; wsum += w;
  }
  return wsum ? sum / wsum : Infinity;
}

/**
 * For one sentence and one unit: which same-unit figures each claim term belongs to. A term occurrence
 * belongs to the nearest figure (clause breaks count as distance); occurrences well before the first or
 * after the last figure are shared by all. Undefined when the sentence has fewer than two such figures.
 */
function sentenceOwnership(idx: SourceIndex, terms: readonly ClaimTerm[], si: number, unit: string, qualifier?: string): Map<string, Set<number>> | undefined {
  const sent = idx.sentences[si];
  // restatements in another measure ("1.53 billion metric tons—1.69 billion short tons") do not compete for words
  const peers = (idx.sentenceNumbers[si] ?? []).filter((n) => n.unit === unit && qualifiersCompatible(qualifier, n.qualifier));
  if (!sent || peers.length < 2) return undefined;
  if (/\brespectively\b/i.test(idx.text.slice(sent.start, sent.end))) return undefined;
  const first = peers[0].start, last = peers[peers.length - 1].end;
  const owners = new Map<string, Set<number>>();
  for (const t of terms) {
    const occ = (idx.positions.get(t.stem) ?? []).filter((p) => p >= sent.start && p < sent.end);
    if (occ.length === 0) continue;
    const set = new Set<number>();
    const own = occ.filter((p) => p >= first - 40 && p <= last + 40);
    if (own.length === 0) { for (const g of peers) set.add(g.start); owners.set(t.stem, set); continue; }
    for (const p of own) {
      // the subject of a single clause owns all its figures: "Modal raises $750M at $15.75B valuation"
      const run = p < first ? idx.text.slice(p, last).replace(/^\S+/, "") : "";
      if (p < first && /[A-Z0-9]/.test(idx.text[p] ?? "") && !/[,;:(|\n]|\b(?:and|while|whereas|but|versus|vs)\b/i.test(run) && !/(?<![.$\d])\b[A-Z][a-z]/.test(run)) {
        for (const g of peers) set.add(g.start);
        continue;
      }
      let best: ParsedNumber | undefined;
      let bd = Infinity;
      for (const g of peers) {
        const d = ownerDistance(idx.text, p, g);
        if (d < bd) { bd = d; best = g; }
      }
      if (best) set.add(best.start);
    }
    owners.set(t.stem, set);
  }
  return owners;
}

const ANAPHORA = /^\W*(?:this|that|it|these|those|they|its|their|the (?:[a-z]+ )?(?:figure|rate|number|total|increase|decrease|change|share))\b/i;

/** Claim terms present in the figure's sentence (and the previous one when this one starts with "This"/"It"...). */
function sentenceTerms(idx: SourceIndex, terms: readonly ClaimTerm[], si: number): Set<string> {
  const out = new Set<string>();
  const sent = idx.sentences[si];
  if (!sent) return out;
  const spans: Span[] = [sent];
  if (si > 0 && ANAPHORA.test(idx.text.slice(sent.start, sent.end))) spans.push(idx.sentences[si - 1]);
  for (const t of terms) {
    const list = idx.positions.get(t.stem);
    if (spans.some((sp) => anyIn(list, sp.start, sp.end))) out.add(t.stem);
  }
  return out;
}

const PERIOD_WORD = /\b(?:monthly|per month|a month|each month|every month|MRR|annual|annually|annualized|yearly|per year|a year|each year|ARR|weekly|per week|daily|per day|a day)\b|\/(?:mo|yr)\b/gi;

/** Period words in the figure's sentence that belong to it (nearest figure), as a single period, if any. */
function ownedPeriod(idx: SourceIndex, f: ParsedNumber): string | undefined {
  const si = sentenceAt(idx.sentences, f.start);
  const sent = idx.sentences[si];
  if (!sent) return undefined;
  const peers = idx.sentenceNumbers[si] ?? [f];
  const seg = idx.text.slice(sent.start, sent.end);
  const kinds = new Set<string>();
  PERIOD_WORD.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PERIOD_WORD.exec(seg)) !== null) {
    const p = sent.start + m.index;
    let best: ParsedNumber | undefined;
    let bd = Infinity;
    for (const g of peers) {
      const d = ownerDistance(idx.text, p, g);
      if (d < bd) { bd = d; best = g; }
    }
    if (!best || best.start !== f.start || bd > 120) continue;
    const w = m[0].toLowerCase();
    kinds.add(/month|mrr|\/mo/.test(w) ? "month" : /week/.test(w) ? "week" : /day|daily/.test(w) ? "day" : "year");
  }
  return kinds.size === 1 ? [...kinds][0] : undefined;
}

// ---------------------------------------------------------------------------
// Per-figure evaluation

interface Candidate {
  f: ParsedNumber;
  cmp: Comparison;
  scaled: boolean;
  ctx: ContextScore;
  ds: DateStatus;
  dstr: number;
  owned?: number;
  entityOK: boolean;
  /** Other figures of the claim that the source states in the same sentence. */
  cofig: number;
  /** Another claimed figure sits right next to this one, in the claim's order ("20 months to reach $1M"). */
  tight: boolean;
}

interface FigureOutcome {
  verdict: "supported" | "mismatch" | "needs_review" | "not_found";
  claimed: NormalizedNumber;
  found?: NormalizedNumber;
  method: NonNullable<ClaimResult["method"]>;
  confidence: number;
  reason: string;
  evidence?: { quote: string; location: string };
  /** The figure was written in words in the claim ("two weeks"): checked, but not required. */
  soft?: boolean;
}

function plain(n: NormalizedNumber): NormalizedNumber {
  const out: NormalizedNumber = {
    raw: n.raw, value: n.value, unit: n.unit, decimals: n.decimals, approx: n.approx, start: n.start, end: n.end,
  };
  if (n.currency) out.currency = n.currency;
  if (n.per) out.per = n.per;
  if (n.qualifier) out.qualifier = n.qualifier;
  if (n.bound) out.bound = n.bound;
  return out;
}

function inferPer(idx: SourceIndex, f: ParsedNumber): string | undefined {
  if (f.per) return f.per;
  const owned = ownedPeriod(idx, f);
  if (owned) return owned;
  const sent = idx.sentences[sentenceAt(idx.sentences, f.start)] ?? { start: 0, end: idx.text.length };
  const s = idx.text.slice(Math.max(sent.start, f.start - 60), Math.min(sent.end, f.end + 60));
  const mo = /\b(?:monthly|per month|a month|month|MRR)\b|\/mo\b/i.test(s);
  const yr = /\b(?:annual|annually|yearly|per year|a year|year|ARR|annualized)\b|\/yr\b/i.test(s);
  if (mo && !yr) return "month";
  if (yr && !mo) return "year";
  return undefined;
}

function digitsOf(n: NormalizedNumber): string {
  return (/[\d.,]+/.exec(n.raw)?.[0] ?? String(Math.abs(n.value))).replace(/\D/g, "").replace(/^0+/, "").replace(/0+$/, "");
}

/** True when two figures look like the same number with one slip: a digit, a decimal place or a scale word. */
export function looksLikeSlip(a: NormalizedNumber, b: NormalizedNumber): boolean {
  if (a.value !== 0 && b.value !== 0) {
    const ratio = Math.abs(a.value / b.value);
    const k = Math.round(Math.log10(ratio));
    if (k !== 0 && Math.abs(ratio / Math.pow(10, k) - 1) <= 0.02) return true;
  }
  const x = digitsOf(a), y = digitsOf(b);
  if (x === y) return true;
  // digit slips keep the order of magnitude
  if (a.value === 0 || b.value === 0 || Math.abs(Math.log10(Math.abs(a.value / b.value))) >= 1) return false;
  if (x.length === y.length) {
    let d = 0;
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) d++;
    return d === 1;
  }
  const [s, l] = x.length < y.length ? [x, y] : [y, x];
  if (l.length - s.length !== 1) return false;
  for (let i = 0; i < l.length; i++) if (l.slice(0, i) + l.slice(i + 1) === s) return true;
  return false;
}

const QUAL_WORD: Readonly<Record<string, RegExp>> = {
  MRR: /\bMRR\b|monthly recurring/i, ARR: /\bARR\b|annual(?:ized)? recurring|run[- ]rate/i,
  revenue: /revenue|sales|MRR|ARR|earn|gross/i, users: /\busers?\b/i, downloads: /download|install/i,
  subscribers: /subscri/i, followers: /follower/i, copies: /cop(?:y|ies)|units|sold/i, players: /player/i,
};

function qualifierAligned(c: NormalizedNumber, f: NormalizedNumber, sentence: string): boolean {
  if (!c.qualifier) return true;
  if (f.qualifier === c.qualifier) return true;
  const re = QUAL_WORD[c.qualifier];
  if (re) return re.test(sentence);
  return sentence.toLowerCase().includes(c.qualifier.toLowerCase());
}

/** Word groups whose members name different quantities (retail vs farm-level prices, imports vs exports...). */
export const CONTRAST_GROUPS: readonly (readonly RegExp[])[] = [
  [/\bretail\b/i, /\bwholesale\b/i, /\bfarm[- ]level\b/i, /\bproducer prices?\b/i],
  [/\bimport(?:s|ed)?\b/i, /\bexport(?:s|ed)?\b/i],
  [/\b(?:male|men|boys?)\b/i, /\b(?:female|women|girls?)\b/i],
  [/\bgross\b/i, /\bnet\b/i],
  [/\bnominal\b/i, /\b(?:real|inflation[- ]adjusted)\b/i],
  [/\bpublic\b/i, /\bprivate\b/i],
  [/\burban\b/i, /\brural\b/i],
  [/\bmedian\b/i, /\b(?:mean|average)\b/i],
  [/\bminimum\b/i, /\bmaximum\b/i],
  [/\bproduc(?:tion|ed|es|e|ing)\b/i, /\bconsum(?:ption|ed|es|e|ing)\b/i],
];

/** True when the sentence names a contrasting member of a group the claim uses, and not the claim's own. */
export function contrastsWith(claim: string, sentence: string): boolean {
  for (const g of CONTRAST_GROUPS) {
    const inClaim = g.filter((re) => re.test(claim));
    if (inClaim.length === 0 || inClaim.length === g.length) continue;
    if (inClaim.some((re) => re.test(sentence))) continue;
    if (g.some((re) => !inClaim.includes(re) && re.test(sentence))) return true;
  }
  return false;
}

interface ClaimContext {
  text: string;
  /** The claim text with table header labels blanked out. */
  bare: string;
  terms: ClaimTerm[];
  figures: ParsedNumber[];
  likes: MonthLike[];
  allDates: DateRef[];
  singleYear?: number;
}

const isEqCmp = (c: Comparison): boolean => c === "equal" || c === "rounded_equal";

/** "the range ~1–2 weeks (lower end)" for one end of a claimed range, else the usual description. */
function describeClaimed(c: ParsedNumber, cc: ClaimContext): string {
  if (!c.rangeRole) return describeNumber(c);
  const partner = c.rangeRole === "from"
    ? cc.figures.find((g) => g.rangeRole === "to" && g.start >= c.end && g.start - c.end <= 6)
    : [...cc.figures].reverse().find((g) => g.rangeRole === "from" && g.end <= c.start && c.start - g.end <= 6);
  if (!partner) return describeNumber(c);
  const a = Math.min(c.start, partner.start), b = Math.max(c.end, partner.end);
  return `${cc.text.slice(a, b).trim()} (${c.rangeRole === "from" ? "lower" : "upper"} end)`;
}

/** Claim terms in the figure's own clause of the claim: the metric the figure measures. */
function metricStems(cc: ClaimContext, c: ParsedNumber, present: readonly ClaimTerm[]): Set<string> {
  return clauseTerms(cc, c, present.filter((p) => !p.entity && !p.keyword));
}

/** Clause terms of the figure, from the given candidates (by stem). */
function clauseTerms(cc: ClaimContext, c: ParsedNumber, pool: readonly ClaimTerm[]): Set<string> {
  const t = cc.bare;
  let lo = c.start, hi = c.end;
  while (lo > 0 && !/[;()|]/.test(t[lo - 1]) && c.start - lo < 70) lo--;
  while (hi < t.length && !/[;()|]/.test(t[hi]) && hi - c.end < 70) hi++;
  const want = new Map<string, ClaimTerm>();
  for (const p of pool) want.set(p.stem, p);
  const out = new Set<string>();
  TERM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  const clause = t.slice(lo, hi);
  while ((m = TERM_RE.exec(clause)) !== null) {
    const st = stem(m[0]);
    if (want.has(st)) out.add(st);
    for (const extra of TERM_EXPANSIONS[m[0].toLowerCase()] ?? []) if (want.has(extra)) out.add(extra);
  }
  return out;
}

const SPEAKER_RE = /\b(?:said|says|told|according to|writes|wrote|explained|noted|added|tweeted|posted)\b/i;

/** Proper names in a sentence that are neither claim terms nor named in the page title, nor speakers. */
function foreignSubjects(idx: SourceIndex, si: number, termStems: ReadonlySet<string>): string[] {
  const sp = idx.sentences[si];
  if (!sp) return [];
  const text = idx.text.slice(sp.start, sp.end);
  const out: string[] = [];
  const re = /(?<![\w.])([A-Z][A-Za-z0-9]+(?:\.[A-Za-z]{2,})?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index === 0 || /^\W*$/.test(text.slice(0, m.index))) continue; // sentence start
    const w = m[1];
    const lower = w.toLowerCase();
    if (/^[A-Z]{1,4}$/.test(w) || GENERIC_CAPS.has(lower) || STOPWORDS.has(lower) || isMonthWord(w)) continue;
    const st = stem(w);
    if (termStems.has(st) || idx.headStems.has(st)) continue;
    const around = text.slice(Math.max(0, m.index - 25), m.index + w.length + 25);
    if (SPEAKER_RE.test(around)) continue;
    out.push(w);
  }
  return out;
}

function evaluateFigure(c: ParsedNumber, cc: ClaimContext, idx: SourceIndex, srcLikes: MonthLike[]): FigureOutcome {
  const local = attachedDate(cc.text, c, cc.likes, cc.figures);
  const ref: DateRef | undefined = local ?? (cc.singleYear ? { year: cc.singleYear } : undefined);
  const entities = cc.terms.filter((t) => t.entity);
  const entitiesPresent = entities.filter((t) => idx.sentenceDf.has(t.stem));
  const present = cc.terms.filter((t) => idx.sentenceDf.has(t.stem));
  const minMatched = Math.min(2, Math.max(1, present.length));
  const weight = new Map(present.map((t) => [t.stem, termWeight(idx, t)] as const));
  const presentW = [...weight.values()].reduce((x, y) => x + y, 0) || 1;
  const what = describeClaimed(c, cc);
  const soft = c.word === true;
  const termStems = new Set(cc.terms.map((t) => t.stem));
  // the metric this figure measures (words in its own clause of the claim)
  const metric = metricStems(cc, c, present);
  const metricW = [...metric].reduce((x, st) => x + (weight.get(st) ?? 0), 0);
  // metric words of the claim the page never uses ("first week"): the page may not state this metric at all
  const metricMissing = clauseTerms(cc, c, cc.terms.filter((t) => !t.entity && !t.keyword && !idx.sentenceDf.has(t.stem))).size;
  const avgW = present.length ? presentW / present.length : 0;
  // the claim's subject (row key, else its names) named in the page title
  const keyTerms = cc.terms.filter((t) => t.keyword && idx.sentenceDf.has(t.stem));
  const subjectTerms = keyTerms.length ? keyTerms : entitiesPresent;
  const subjectInHead = subjectTerms.some((t) => idx.headStems.has(t.stem));
  // other figures of this claim: a source figure equal to one of them is not a rival
  const otherClaimed = cc.figures.filter((g) => g.start !== c.start);
  const ownCache = new Map<number, Map<string, Set<number>> | undefined>();
  const ownership = (f: ParsedNumber): Map<string, Set<number>> | undefined => {
    const si = sentenceAt(idx.sentences, f.start);
    if (!ownCache.has(si)) ownCache.set(si, sentenceOwnership(idx, cc.terms, si, f.unit, c.qualifier));
    return ownCache.get(si);
  };
  const exclusiveW = (f: ParsedNumber): number => {
    const own = ownership(f);
    if (!own) return 0;
    let w = 0;
    for (const [stem, set] of own) if (set.size === 1 && set.has(f.start)) w += weight.get(stem) ?? 0;
    return w;
  };
  // co-figures: other claimed figures the source states in the same sentence as this candidate
  const cofigOf = (f: ParsedNumber): { n: number; tight: boolean } => {
    const si = sentenceAt(idx.sentences, f.start);
    const peers = idx.sentenceNumbers[si] ?? [];
    let n = 0, tight = false;
    for (const g of otherClaimed) {
      if (g.unit === c.unit && Math.abs(g.value - c.value) <= 1e-9 * Math.max(1, Math.abs(c.value))) continue;
      const hits = peers.filter((h) => h.start !== f.start && isEqCmp(compareValues(g, h)));
      if (!hits.length) continue;
      n++;
      const claimAfter = g.start >= c.end;
      const gapClaim = claimAfter ? g.start - c.end : c.start - g.end;
      const between = cc.text.slice(Math.min(c.end, g.end), Math.max(c.start, g.start));
      if (gapClaim > 25 || /[;|]/.test(between)) continue;
      for (const h of hits) {
        const after = h.start >= f.end;
        const gap = after ? h.start - f.end : f.start - h.end;
        if (after === claimAfter && gap <= 30) tight = true;
      }
    }
    return { n, tight };
  };
  // a claimed range ("~4–6 months") is consistent with any single source value inside it
  const partner = c.rangeRole === "from"
    ? cc.figures.find((g) => g.rangeRole === "to" && g.start >= c.end && g.start - c.end <= 6)
    : c.rangeRole === "to" ? [...cc.figures].reverse().find((g) => g.rangeRole === "from" && g.end <= c.start && c.start - g.end <= 6) : undefined;
  const range = partner ? { lo: Math.min(c.value, partner.value), hi: Math.max(c.value, partner.value) } : undefined;
  const cands: Candidate[] = [];
  const nears: Candidate[] = []; // same figure at another precision ("$249k" for $249,922): review only
  for (const f of idx.numbers) {
    if (f.unit !== c.unit) continue;
    let fe: ParsedNumber = f;
    if (c.per && !f.per) {
      const p = inferPer(idx, f);
      if (p) fe = { ...f, per: p };
    }
    let cmp = compareValues(c, fe);
    if (cmp === "different" && range && !fe.rangeRole) {
      const tol = roundingTolerance(c);
      if (fe.value >= range.lo - tol && fe.value <= range.hi + tol) cmp = "rounded_equal";
    }
    if (cmp === "incomparable") {
      const loose = compareValues({ ...c, approx: true, bound: undefined }, fe);
      const close = isEqCmp(loose) || (loose === "different" && Math.abs(fe.value - c.value) <= 0.01 * Math.abs(c.value));
      if (close && !c.bound) {
        const ctx = scoreContext(idx, cc.terms, f.start, f.end);
        const dc = dateCheck(ref, cc.allDates, idx, srcLikes, f);
        nears.push({ f: fe, cmp, scaled: false, ctx, ds: dc.status, dstr: dc.strength, owned: 0, entityOK: entities.length === 0 || ctx.entityNear, cofig: 0, tight: false });
      }
      continue;
    }
    let scaled = false;
    if (cmp === "different" && c.per && fe.per && c.per !== fe.per && c.perExplicit && f.perExplicit && periodFactor(fe.per, c.per)) {
      const sc = scaleToPeriod(fe, c.per);
      const cmp2 = sc ? compareValues(c, sc) : "incomparable";
      if (cmp2 === "equal" || cmp2 === "rounded_equal") { cmp = cmp2; scaled = true; }
    }
    if (cmp === "different" && otherClaimed.some((g) => isEqCmp(compareValues(g, f)))) continue;
    const ctx = scoreContext(idx, cc.terms, f.start, f.end);
    const dc = dateCheck(ref, cc.allDates, idx, srcLikes, f);
    let entityOK = entities.length === 0 || (entitiesPresent.length > 0 && ctx.entityNear);
    if (entityOK && entitiesPresent.length > 0) {
      // an entity named in this sentence must belong to this figure, not to a neighbouring one
      const own = ownership(f);
      if (own) {
        const inSentence = entitiesPresent.filter((t) => own.has(t.stem));
        if (inSentence.length > 0 && !inSentence.some((t) => own.get(t.stem)!.has(f.start))) entityOK = false;
      }
    }
    const ex = exclusiveW(f);
    const co = isEqCmp(cmp) || cmp === "different" ? cofigOf(f) : { n: 0, tight: false };
    cands.push({ f: fe, cmp, scaled, ctx, ds: dc.status, dstr: dc.strength, owned: ex / presentW, entityOK, cofig: co.n, tight: co.tight });
  }
  const isEq = (x: Candidate): boolean => isEqCmp(x.cmp);
  const dateOK = (x: Candidate): boolean => x.ds !== "conflict" && x.ds !== "absent";
  const rank = (x: Candidate): number => {
    let r = x.ctx.score + x.dstr + 0.05 * x.ctx.closeness + (x.cmp === "equal" ? 0.01 : 0) + 0.3 * (x.owned ?? 0) +
      0.1 * Math.min(2, x.cofig) + (x.tight ? 0.1 : 0);
    if (x.cmp === "different") {
      // among equally good contexts, the figure closest to the claimed one is the likeliest referent
      if (looksLikeSlip(c, x.f)) r += 0.06;
      const ratio = Math.abs(x.f.value) > 0 && Math.abs(c.value) > 0 ? Math.abs(Math.log10(Math.abs(x.f.value) / Math.abs(c.value))) : 3;
      r -= 0.02 * Math.min(3, ratio);
    }
    return r;
  };
  const sentenceOf = (f: Span): string => {
    const sp = idx.sentences[sentenceAt(idx.sentences, f.start)];
    return sp ? idx.text.slice(sp.start, sp.end) : "";
  };
  // the claim's subject: its first (up to two) source-present terms written before the figure
  const lowerClaim = cc.bare.toLowerCase();
  const subject: string[] = present
    .map((t) => ({ t, at: lowerClaim.indexOf((t.word ?? t.stem).toLowerCase()) }))
    .filter((x) => x.at >= 0 && x.at < c.start)
    .sort((a, b) => a.at - b.at)
    .slice(0, 2)
    .map((x) => x.t.stem);
  const termsCache = new Map<number, Set<string>>();
  const sTerms = (f: Span): Set<string> => {
    const si = sentenceAt(idx.sentences, f.start);
    if (!termsCache.has(si)) termsCache.set(si, sentenceTerms(idx, cc.terms, si));
    return termsCache.get(si)!;
  };
  const sentScore = (f: Span): number => {
    let w = 0;
    for (const st of sTerms(f)) w += weight.get(st) ?? 0;
    return w / presentW;
  };
  /** Share of the figure's metric words (weighted) in the candidate's sentence. */
  const metricShare = (f: Span): number => {
    if (metricW <= 0) return 0;
    let w = 0;
    for (const st of sTerms(f)) if (metric.has(st)) w += weight.get(st) ?? 0;
    return w / metricW;
  };
  /** Does a different-valued figure have distinguishing evidence that it, not `sup`, is what the claim describes? */
  const blocks = (rival: Candidate, sup: Candidate): boolean => {
    if (!rival.entityOK || !dateOK(rival)) return false;
    // a stated rate ("20.6 million barrels per day") is a different measure from a total the claim and supporter share
    if (!c.per && !sup.f.per && rival.f.per && (rival.f as ParsedNumber).perExplicit) return false;
    const rs = sentenceAt(idx.sentences, rival.f.start), ss = sentenceAt(idx.sentences, sup.f.start);
    if (rs === ss) {
      if (!ownership(sup.f)) return false;
      return (rival.owned ?? 0) > (sup.owned ?? 0) + 0.05;
    }
    // the claimed phrase itself ("20 months to reach $1M") beats a different figure elsewhere
    if (sup.tight && !rival.tight) return false;
    const A = sTerms(sup.f), B = sTerms(rival.f);
    // the supporter carries the claim's date and the rival does not, and the rival's only extra words are the
    // page's own subject (named in its title): a page reporting the figure over time
    if (sup.ds === "match" && sup.dstr >= 0.1 && rival.dstr < 0.1 && [...B].every((t) => A.has(t) || idx.headStems.has(t))) return false;
    let extraB = 0, extraA = 0;
    const shared: string[] = [];
    for (const t of B) if (!A.has(t)) extraB += weight.get(t) ?? 0; else shared.push(t);
    for (const t of A) if (!B.has(t)) extraA += weight.get(t) ?? 0;
    if (extraA > 0.2 * extraB || extraB < 0.3 * presentW) return false;
    // the supporter is much closer to the words both sentences share: the rival only mentions them in passing
    const sharedW = shared.reduce((x, t) => x + (weight.get(t) ?? 0), 0);
    if (sharedW >= extraB && meanTermDistance(idx, rival.f, shared, weight) > 1.5 * meanTermDistance(idx, sup.f, shared, weight) + 20) return false;
    // the claim's subject sits right by the supporter but only in passing near the rival (e.g. a list item)
    if (subject.length > 0 && subject.every((t) => A.has(t) && B.has(t)) &&
      meanTermDistance(idx, rival.f, subject, weight) > 1.5 * meanTermDistance(idx, sup.f, subject, weight) + 20) return false;
    return true;
  };
  const supportable = (x: Candidate): boolean => isEq(x) && dateOK(x) && !contrastsWith(cc.bare, sentenceOf(x.f));
  type Tier = "context" | "cofigure" | "title";
  const tierOf = (x: Candidate): Tier | undefined => {
    if (!supportable(x)) return undefined;
    if (x.ctx.score >= SUPPORT_THRESHOLD && x.ctx.matched >= minMatched && x.entityOK) return "context";
    // another claimed figure stated alongside it, about the claim's subject
    if (x.cofig >= 1 && x.ctx.score >= 0.2 && (x.entityOK || subjectInHead)) return "cofigure";
    // the page is about the claim's subject (named in its title) and the figure's sentence states the claim's metric
    if (!x.entityOK && subjectInHead && x.cmp === "equal" && metric.size > 0 && metricShare(x.f) >= 0.6 && x.ctx.matched >= 2 &&
      entitiesPresent.every((t) => idx.headStems.has(t.stem) || sTerms(x.f).has(t.stem)) &&
      (precisionOf(c).sigDigits >= 2 || x.cofig >= 1 || x.f.start < idx.headEnd) &&
      foreignSubjects(idx, sentenceAt(idx.sentences, x.f.start), termStems).length === 0) return "title";
    return undefined;
  };
  // different-valued figures that may block a supporter; a mismatch also needs the claim's qualifier near the rival
  const blockers = cands
    .filter((x) => x.cmp === "different" && x.entityOK && dateOK(x) && x.ctx.matched >= minMatched)
    .sort((a, b) => rank(b) - rank(a));
  const diffs = blockers.filter((x) => qualifierAligned(c, x.f, sentenceOf(x.f)));
  const tiers = new Map<Candidate, Tier>();
  for (const x of cands) { const t = tierOf(x); if (t) tiers.set(x, t); }
  const supports = [...tiers.keys()].sort((a, b) => rank(b) - rank(a));
  const bestSup = supports.find((sup) => !blockers.some((d) => blocks(d, sup)));
  if (bestSup) {
    const f = bestSup.f;
    const tier = tiers.get(bestSup)!;
    const method: FigureOutcome["method"] = bestSup.scaled ? "scaled" : bestSup.cmp === "equal" ? "exact" : "rounded";
    let confidence = 0.55 + 0.4 * Math.min(1, bestSup.ctx.score);
    if (method === "rounded") confidence -= 0.05;
    if (bestSup.ds === "weak" || (ref?.year && bestSup.ds === "unknown")) confidence -= 0.15;
    if (method === "scaled") confidence = Math.min(confidence, 0.6);
    if (tier === "cofigure") confidence = Math.max(confidence, bestSup.tight ? 0.75 : 0.65);
    if (tier === "title") confidence = Math.min(confidence, 0.7);
    const how = method === "exact" ? "states" : method === "rounded" ? `states ${f.raw.trim()}, which rounds to` : `states ${describeNumber(f)}, which scales to`;
    const near = bestSup.ctx.matchedTerms.slice(0, 4).join(", ") || "the claim's context";
    const extra = tier === "cofigure" ? ", together with another figure from the claim"
      : tier === "title" ? `; the page is about ${subjectTerms.map((t) => t.word ?? t.stem).slice(0, 2).join(" ")} (named in its title)` : "";
    return {
      verdict: "supported", claimed: plain(c), found: plain(f), method, confidence: round2(confidence),
      evidence: evidenceQuote(idx.text, f.start, f.end), soft,
      reason: `The source ${how} ${what} near ${near}${bestSup.ds === "match" && ref ? ` (${describeDate(ref)})` : ""}${extra}.`,
    };
  }
  // the claimed value stated for the claim's subject anywhere on the page rules out a mismatch
  const equalTied = cands.some((x) => isEq(x) && (x.cofig >= 1 || (entities.length > 0 ? x.entityOK : x.ctx.score >= 0.25) ||
    (metric.size > 0 && metricShare(x.f) >= 0.5 && (subjectInHead || x.ctx.score >= 0.25)) ||
    (!!ref && x.ds === "match" && x.ctx.score >= 0.25)));
  const bestDiff = diffs[0];
  if (bestDiff && !soft) {
    const threshold = looksLikeSlip(c, bestDiff.f) ? MISMATCH_THRESHOLD : MISMATCH_THRESHOLD_LOOSE;
    const second = diffs.find((x) => x !== bestDiff && Math.abs(x.f.value - bestDiff.f.value) > 1e-9 * Math.max(1, Math.abs(x.f.value)));
    const ambiguous = !!second && rank(bestDiff) - rank(second) < 0.05;
    // the same subject: a claim name in the rival's own sentence (or table row)
    const sp = idx.sentences[sentenceAt(idx.sentences, bestDiff.f.start)];
    const subjectHere = entitiesPresent.length === 0 || (!!sp && entitiesPresent.some((t) => anyIn(idx.positions.get(t.stem), sp.start, sp.end)));
    // the same metric: most of the figure's own words in the rival's sentence
    const sameMetric = metric.size > 0 && metricShare(bestDiff.f) >= 0.5 && metricW >= metricMissing * avgW;
    // the claim's most specific word must be in the rival's sentence
    const topTerm = [...weight.entries()].sort((x, y) => y[1] - x[1])[0]?.[0];
    const hasTop = !topTerm || sTerms(bestDiff.f).has(topTerm);
    // a figure of another kind ("1224 passed" for "500k copies") is not the same metric
    const sameKind = !c.qualifier || !bestDiff.f.qualifier || bestDiff.f.qualifier === c.qualifier;
    if (bestDiff.ctx.score >= threshold && sentScore(bestDiff.f) >= threshold && hasTop && sameMetric && subjectHere && sameKind &&
      !equalTied && !ambiguous && (entitiesPresent.length === 0 || bestDiff.ctx.entityNear)) {
      const f = bestDiff.f;
      return {
        verdict: "mismatch", claimed: plain(c), found: plain(f), method: "context",
        confidence: round2(Math.min(0.85, 0.45 + 0.4 * bestDiff.ctx.score)),
        evidence: evidenceQuote(idx.text, f.start, f.end), soft,
        reason: `The claim says ${what}; for the same subject and metric the source says ${describeNumber(f)}.`,
      };
    }
  }
  // needs review: a compatible figure is on the page, but its link to the claim is uncertain
  const eqs = cands.filter(isEq).sort((a, b) =>
    Number(dateOK(b)) - Number(dateOK(a)) || Number(b.entityOK) - Number(a.entityOK) || rank(b) - rank(a));
  const near = eqs[0];
  if (near) {
    let why: string;
    const names = (entitiesPresent.length ? entitiesPresent : entities).map((e) => e.word ?? e.stem).slice(0, 3).join(", ");
    if (near.ds === "conflict") why = `but for a different date than ${ref ? describeDate(ref) : "the claim's"}`;
    else if (near.ds === "absent") why = `but the source never mentions ${ref ? describeDate(ref) : "the claim's date"}`;
    else if (entities.length > 0 && entitiesPresent.length === 0) why = `but the source never mentions ${names}`;
    else if (!near.entityOK) why = `but not next to ${names}${subjectInHead ? ` (the page title does name it)` : ""}`;
    else if (contrastsWith(cc.bare, sentenceOf(near.f))) why = "but for a contrasting quantity (see the quote)";
    else if (bestDiff && blocks(bestDiff, near)) why = `but a different figure (${describeNumber(bestDiff.f)}) matches the claim's wording more closely`;
    else why = "but not with the claim's wording";
    return {
      verdict: "needs_review", claimed: plain(c), found: plain(near.f), method: "none",
      confidence: round2(0.4 + 0.2 * Math.min(1, near.ctx.score)),
      evidence: evidenceQuote(idx.text, near.f.start, near.f.end), soft,
      reason: `The source states ${near.f.raw.trim()} ${why}; check whether it refers to the claim's subject and metric.`,
    };
  }
  const nearBest = nears.sort((a, b) => rank(b) - rank(a))[0];
  if (nearBest) {
    return {
      verdict: "needs_review", claimed: plain(c), found: plain(nearBest.f), method: "none",
      confidence: round2(0.35 + 0.2 * Math.min(1, nearBest.ctx.score)),
      evidence: evidenceQuote(idx.text, nearBest.f.start, nearBest.f.end), soft,
      reason: `The source states ${nearBest.f.raw.trim()}, close to ${what} but not the same value at the claim's precision; check whether the claim truncates or rounds it.`,
    };
  }
  const closest = cands.filter((x) => x.cmp === "different").sort((a, b) => rank(b) - rank(a))[0];
  return {
    verdict: "not_found", claimed: plain(c), method: "none", confidence: cands.length ? 0.6 : 0.7, soft,
    reason: cands.length
      ? `No figure compatible with ${what} appears anywhere in the source${closest && closest.ctx.score >= 0.3 ? ` (in similar context it gives ${describeNumber(closest.f)})` : ""}.`
      : `The source has no ${c.unit} figure at all that could match ${what}.`,
  };
}

function round2(x: number): number {
  return Math.round(Math.max(0, Math.min(1, x)) * 100) / 100;
}

// ---------------------------------------------------------------------------
// Date-only claims ("launched in March 2025")

function evaluateDateClaim(claim: Claim, cc: ClaimContext, idx: SourceIndex, srcLikes: MonthLike[]): MatchResult {
  const dates = cc.likes.filter((d) => d.year);
  const ref = [...dates].sort((a, b) => (b.month ? 1 : 0) + (b.day ? 1 : 0) - ((a.month ? 1 : 0) + (a.day ? 1 : 0)))[0];
  const want: DateRef = { year: ref.year, month: ref.month, day: ref.day };
  const entities = cc.terms.filter((t) => t.entity);
  const entitiesPresent = entities.filter((t) => idx.sentenceDf.has(t.stem));
  if (entities.length > 0 && entitiesPresent.length === 0) {
    const at = srcLikes.find((d) => d.year === want.year && (!want.month || d.month === want.month) && (!want.day || !d.day || d.day === want.day));
    const names = entities.map((e) => e.word ?? e.stem).slice(0, 3).join(", ");
    if (at) {
      return {
        claim, verdict: "needs_review", method: "none", confidence: 0.4, evidence: evidenceQuote(idx.text, at.start, at.end),
        reason: `The source mentions ${describeDate(want)} but never mentions ${names}; check the quote.`,
      };
    }
    return { claim, verdict: "not_found", method: "none", confidence: 0.5, reason: `The source never mentions ${describeDate(want)} (nor ${names}).` };
  }
  // the event word ("launched", "founded") should sit right next to the date
  const eventTerms = cc.terms.filter((t) => !t.entity && idx.sentenceDf.has(t.stem));
  const eventDist = (pos: number): number => {
    const sent = idx.sentences[sentenceAt(idx.sentences, pos)] ?? { start: 0, end: idx.text.length };
    let best = Infinity;
    for (const t of eventTerms.length ? eventTerms : entitiesPresent) {
      for (const p of idx.positions.get(t.stem) ?? []) {
        if (p >= sent.start && p < sent.end) best = Math.min(best, Math.abs(p - pos));
      }
    }
    return best;
  };
  interface DateCand { d: MonthLike; equal: boolean; ctx: ContextScore; dist: number; rank: number }
  const cands: DateCand[] = [];
  for (const d of srcLikes) {
    if (!d.year) continue;
    if (want.month && !d.month) continue;
    const ctx = scoreContext(idx, cc.terms, d.start, d.end);
    if (entitiesPresent.length > 0 && !ctx.entityNear) continue;
    const equal = d.year === want.year && (!want.month || d.month === want.month) && (!want.day || !d.day || d.day === want.day);
    const dist = eventDist(d.start);
    cands.push({ d, equal, ctx, dist, rank: 0.5 * ctx.score - Math.min(1, dist / 100) });
  }
  cands.sort((x, y) => y.rank - x.rank);
  const label = describeDate(want);
  const best = cands.find((x) => x.equal && x.ctx.score >= SUPPORT_THRESHOLD && x.dist <= 80);
  const top = cands[0];
  if (best && (top === best || best.rank >= top.rank - 0.1)) {
    return {
      claim, verdict: "supported", method: "exact", confidence: round2(0.5 + 0.4 * best.ctx.score),
      evidence: evidenceQuote(idx.text, best.d.start, best.d.end),
      reason: `The source gives ${label} near ${best.ctx.matchedTerms.slice(0, 4).join(", ")}.`,
    };
  }
  const anyEqual = cands.some((x) => x.equal && x.dist <= 80);
  if (top && !top.equal && !anyEqual && top.dist <= 40 && top.ctx.score >= MISMATCH_THRESHOLD) {
    return {
      claim, verdict: "mismatch", method: "context", confidence: round2(Math.min(0.8, 0.4 + 0.4 * top.ctx.score)),
      evidence: evidenceQuote(idx.text, top.d.start, top.d.end),
      reason: `The claim says ${label}; in the same context the source says ${describeDate(top.d)}.`,
    };
  }
  // the date is on the page, but not clearly for this event
  const sameDate = srcLikes.filter((d) => d.year === want.year && (!want.month || d.month === want.month) && (!want.day || !d.day || d.day === want.day))
    .map((d) => ({ d, ctx: scoreContext(idx, cc.terms, d.start, d.end) }))
    .sort((x, y) => y.ctx.score - x.ctx.score)[0];
  if (sameDate) {
    return {
      claim, verdict: "needs_review", method: "none", confidence: round2(0.4 + 0.2 * sameDate.ctx.score),
      evidence: evidenceQuote(idx.text, sameDate.d.start, sameDate.d.end),
      reason: `The source mentions ${label}, but not clearly for the claim's event; check the quote.`,
    };
  }
  return { claim, verdict: "not_found", method: "none", confidence: 0.5, reason: `The source never mentions ${label}.` };
}

// ---------------------------------------------------------------------------
// Public entry point

/**
 * Check one claim against source text. Every material figure in the claim must be supported for a
 * `supported` verdict; any figure contradicted in matching context gives `mismatch`.
 */
export function matchClaim(claim: Claim, sourceText: string): MatchResult {
  const text = claim.text ?? "";
  if (!sourceText || !sourceText.trim()) {
    return { claim, verdict: "not_found", method: "none", confidence: 0.2, reason: "The source text is empty." };
  }
  const idx = buildSourceIndex(sourceText);
  const srcLikes = dateLikes(idx.dates, idx.months);
  const labels = tableLabelSpans(text, claim.keywords ?? []);
  let bare = text;
  for (const l of labels) bare = bare.slice(0, l.start) + " ".repeat(l.end - l.start) + bare.slice(l.end);
  const figuresAll = parseNumbers(bare, { words: true });
  const claimDates = parseDates(bare);
  const likes = dateLikes(claimDates, monthMentions(bare));
  const skip: Span[] = [...figuresAll, ...claimDates, ...labels];
  const terms = claimTerms(text, claim.keywords ?? [], skip);
  // A sentence-initial capitalized word is a name unless the source writes it in lower case.
  for (const t of terms) {
    if (!t.initialCap || t.entity) continue;
    const lower = t.initialCap.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`(?<![A-Za-z])${lower}`).test(idx.text)) t.entity = true;
  }
  const years = [...new Set(claimDates.filter((d) => d.year).map((d) => d.year as number))];
  const allDates: DateRef[] = likes.map((d) => ({ year: d.year, month: d.month, quarter: d.quarter }));
  const cc: ClaimContext = { text, bare, terms, figures: figuresAll, likes, allDates, singleYear: years.length === 1 ? years[0] : undefined };

  let figures: ParsedNumber[] = figuresAll;
  if (claim.value !== undefined && Number.isFinite(claim.value)) {
    const pick = figuresAll.find((f) => Math.abs(f.value - claim.value!) <= 1e-9 * Math.max(1, Math.abs(claim.value!)) && (!claim.unit || f.unit === claim.unit));
    figures = [pick ?? numberFromValue(claim.value, claim.unit ?? "count")];
  } else {
    // small bare integers ("2 founders", "(3)") are context when the claim has a real figure
    const material = figures.filter(isMaterialFigure);
    if (material.length > 0) figures = material;
  }
  // one check per distinct figure
  const seen = new Set<string>();
  figures = figures.filter((f) => {
    const k = `${f.unit}|${f.value}|${f.currency ?? ""}|${f.per ?? ""}|${f.bound ?? ""}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  if (figures.length === 0) {
    if (likes.some((d) => d.year)) return evaluateDateClaim(claim, cc, idx, srcLikes);
    return { claim, verdict: "not_found", method: "none", confidence: 0.2, reason: "The claim contains no figure or date to check." };
  }

  const all = figures.map((f) => evaluateFigure(f, cc, idx, srcLikes));
  // figures written in words ("two weeks") count only when they are all the claim has
  const hard = all.filter((o) => !o.soft);
  const outcomes = hard.length ? hard : all.map((o) => ({ ...o, soft: false }));
  const pack = (o: FigureOutcome, verdict: MatchResult["verdict"], reason: string, confidence: number, method = o.method): MatchResult => {
    const r: MatchResult = { claim, verdict, claimed: o.claimed, method, confidence, reason };
    if (o.found) r.found = o.found;
    if (o.evidence) r.evidence = o.evidence;
    return r;
  };
  const n = outcomes.length;
  const supportedCount = outcomes.filter((o) => o.verdict === "supported").length;
  const mismatch = outcomes.find((o) => o.verdict === "mismatch");
  if (mismatch) {
    const others = n > 1 ? ` (${supportedCount} of ${n} figures in the claim were found as stated.)` : "";
    return pack(mismatch, "mismatch", mismatch.reason + others, mismatch.confidence);
  }
  if (supportedCount === n) {
    const order = ["exact", "rounded", "scaled"];
    const method = outcomes.reduce<FigureOutcome["method"]>((acc, o) => (order.indexOf(o.method) > order.indexOf(acc) ? o.method : acc), "exact");
    const confidence = Math.min(...outcomes.map((o) => o.confidence));
    const reason = n === 1 ? outcomes[0].reason : `All ${n} figures were found. ` + outcomes.map((o) => o.reason).join(" ");
    return pack(outcomes[0], "supported", reason.slice(0, 1000), confidence, method);
  }
  if (outcomes.every((o) => o.verdict === "not_found")) {
    const o = outcomes[0];
    const prefix = n > 1 ? `None of the ${n} figures appears in the source. ` : "";
    return pack(o, "not_found", (prefix + o.reason).slice(0, 1000), Math.min(...outcomes.map((x) => x.confidence)));
  }
  // some figure is on the page but not clearly tied to the claim, or only part of the claim is there
  const review = outcomes.find((o) => o.verdict === "needs_review") ?? outcomes.find((o) => o.verdict !== "supported")!;
  const shown = outcomes.find((o) => o.verdict === "needs_review") ?? outcomes.find((o) => o.verdict === "supported") ?? review;
  const parts: string[] = [];
  if (n > 1) parts.push(`${supportedCount} of ${n} figures are tied to the claim.`);
  for (const o of outcomes) {
    if (o.verdict === "supported") continue;
    parts.push(o.verdict === "not_found" ? `${describeNumber(o.claimed)} does not appear in the source.` : o.reason);
  }
  const conf = review.verdict === "needs_review" ? review.confidence : 0.5;
  return pack(shown, "needs_review", parts.join(" ").slice(0, 1000), conf, shown.verdict === "supported" ? shown.method : "none");
}
