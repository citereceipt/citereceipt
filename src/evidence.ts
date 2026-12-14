// Evidence finder: locate every passage in a source where a claim's figures appear,
// ignoring units and decimal scale (tables often put "Millions of dollars" or "(%)" only in a header).
// It never decides whether the claim is right; it decides only whether the figure is on the page
// and returns the passages, with table headers, for a reader (usually the calling agent) to judge.
import { MONTHS, parseDates, parseNumbers } from "./normalize.js";
import type { Claim } from "./types.js";

export interface Passage { text: string; location: string; matched: string; overlap: number; start: number; end: number }
export interface Evidence {
  figures: { raw: string; value: number; found: boolean }[];
  /** True when every material figure in the claim appears somewhere on the page (at some scale). */
  allFiguresOnPage: boolean;
  /** True when at least one figure appears. */
  anyFigureOnPage: boolean;
  /** At most `maxPassages` (default 3), each at most MAX_PASSAGE_CHARS long. */
  passages: Passage[];
}

export const MAX_PASSAGES = 3;
export const MAX_PASSAGE_CHARS = 700;

const STOP = new Set("the a an of in on at to for from by and or with was were is are be been as that this its it than about roughly around nearly almost some per each into over under between during year years percent".split(" "));

function words(s: string): Set<string> {
  return new Set((s.toLowerCase().match(/[a-z][a-z0-9]+/g) ?? []).map((w) => w.replace(/'s$/, "")).filter((w) => w.length > 2 && !STOP.has(w)));
}

interface RawNum { value: number; start: number; end: number; raw: string; duration?: boolean }

const SCI = /(\d+(?:\.\d+)?)\s*(?:x|×|\*)\s*10\s*\^\s*(-?\d+)/gi;
const RAW = /(?<![\w.])-?\d{1,3}(?:([.,])\d{3})(?:\1\d{3})*(?:[.,]\d+)?(?![\w])|(?<![\w.])-?\.?\d+(?:\.\d+)?(?![\w])/g;

const DAYS: Record<string, number> = { day: 1, week: 7, month: 30.4375, quarter: 91.3125, year: 365.25 };
const ORDINALS: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12,
};

function unitKey(w: string): keyof typeof DAYS | undefined {
  const t = w.toLowerCase();
  if (t.startsWith("day")) return "day";
  if (t.startsWith("week") || t.startsWith("wk")) return "week";
  if (t.startsWith("month") || t === "mo" || t === "mos") return "month";
  if (t.startsWith("quarter")) return "quarter";
  if (t.startsWith("year") || t.startsWith("yr")) return "year";
  return undefined;
}

/** Durations on the page in days, including words ("eight months", "one year"), ordinals ("eighth month") and sums ("three years and nine months"). */
function pageDurations(text: string): RawNum[] {
  const out: RawNum[] = [];
  const singles = parseNumbers(text, { words: true })
    .filter((n) => n.unit === "duration")
    .map((n) => ({ value: n.value, start: n.start, end: n.end, raw: n.raw, duration: true }))
    .sort((a, b) => a.start - b.start);
  out.push(...singles);
  // Compound durations: "three years and nine months", "2 years, 3 months".
  for (let i = 0; i < singles.length; i++) {
    let cur = singles[i];
    for (let j = i + 1; j < singles.length; j++) {
      const gap = text.slice(cur.end, singles[j].start);
      if (!/^\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)$/i.test(gap)) break;
      cur = { value: cur.value + singles[j].value, start: singles[i].start, end: singles[j].end, raw: text.slice(singles[i].start, singles[j].end), duration: true };
      out.push(cur);
    }
  }
  const ORD = new RegExp(`\\b(${Object.keys(ORDINALS).join("|")}|\\d{1,3}(?:st|nd|rd|th))\\s+(day|week|month|quarter|year)\\b`, "gi");
  for (const m of text.matchAll(ORD)) {
    const n = ORDINALS[m[1].toLowerCase()] ?? parseInt(m[1], 10);
    out.push({ value: n * DAYS[unitKey(m[2])!], start: m.index!, end: m.index! + m[0].length, raw: m[0], duration: true });
  }
  return out;
}

/** Every plain number on the page, read in both separator conventions, plus scientific notation and number words. */
function rawNumbers(text: string): RawNum[] {
  const out: RawNum[] = [];
  for (const m of text.matchAll(SCI)) {
    out.push({ value: parseFloat(m[1]) * Math.pow(10, parseInt(m[2], 10)), start: m.index!, end: m.index! + m[0].length, raw: m[0] });
  }
  for (const m of text.matchAll(RAW)) {
    const s = m[0];
    const start = m.index!, end = start + s.length;
    const cands = new Set<number>();
    const plain = s.replace(/,/g, "");
    if (!isNaN(parseFloat(plain))) cands.add(parseFloat(plain));
    if (/^\-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) cands.add(parseFloat(s.replace(/\./g, "").replace(",", ".")));
    for (const v of cands) out.push({ value: v, start, end, raw: s });
  }
  for (const n of parseNumbers(text)) out.push({ value: n.value, start: n.start, end: n.end, raw: n.raw });
  out.push(...wordNumbers(text));
  out.push(...pageDurations(text));
  return out;
}

type CalendarDate = { month: number; day: number; year?: number };
type Fig = { raw: string; value: number; decimals: number; approx: boolean; percent?: boolean; durationTol?: number; date?: CalendarDate };

// ---------------------------------------------------------------------------
// Calendar dates ("August 11", "Dec 9, 2026") are figures when a claim has no other figure: a claim whose only
// figure is a date that is not on the page is flagged like any other. Years alone and month-year mentions are not.

const MONTH_RE = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const monthOf = (s: string): number => MONTHS[s.toLowerCase().replace(/\.$/, "")] ?? 0;
const validDay = (month: number, day: number): boolean => month >= 1 && month <= 12 && day >= 1 && day <= 31;
const fullYear = (y: string): number => (y.length === 2 ? 2000 + +y : +y);

interface PageDate extends CalendarDate { start: number; end: number; raw: string }

/** Dates with a day in a claim. */
function claimDates(text: string): Fig[] {
  return parseDates(text)
    .filter((d) => d.month && d.day)
    .map((d) => ({
      raw: d.raw, value: (d.year ?? 0) * 10000 + d.month! * 100 + d.day!, decimals: 0, approx: false,
      date: { month: d.month!, day: d.day!, year: d.year },
    }));
}

/**
 * Dates with a day on the page: every format parseDates reads, plus numeric dates in either day-month order
 * ("8/11/2026", "11.08.2026", "2026/08/11"), "11-Aug" and "Aug-11", and the second day of a range ("Aug 11–15").
 * Reading generously here keeps the not-on-page flag from firing on a date the page does state.
 */
function pageDates(text: string): PageDate[] {
  const out: PageDate[] = [];
  const push = (month: number, day: number, year: number | undefined, start: number, raw: string) => {
    if (validDay(month, day)) out.push({ month, day, year, start, end: start + raw.length, raw });
  };
  for (const d of parseDates(text)) if (d.month && d.day) push(d.month, d.day, d.year, d.start, d.raw);
  for (const m of text.matchAll(/(?<![\d/.])(\d{1,2})([/.])(\d{1,2})\2((?:19|20)?\d{2})(?![\d/.])/g)) {
    const a = +m[1], b = +m[3], y = fullYear(m[4]);
    push(a, b, y, m.index!, m[0]);
    if (a !== b) push(b, a, y, m.index!, m[0]);
  }
  for (const m of text.matchAll(/(?<![\d/])((?:19|20)\d{2})\/(\d{1,2})\/(\d{1,2})(?![\d/])/g)) push(+m[2], +m[3], +m[1], m.index!, m[0]);
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})-(${MONTH_RE})\\.?(?:-((?:19|20)?\\d{2}))?\\b`, "gi"))) {
    push(monthOf(m[2]), +m[1], m[3] ? fullYear(m[3]) : undefined, m.index!, m[0]);
  }
  for (const m of text.matchAll(new RegExp(`\\b(${MONTH_RE})-(\\d{1,2})\\b`, "gi"))) push(monthOf(m[1]), +m[2], undefined, m.index!, m[0]);
  for (const m of text.matchAll(new RegExp(`\\b(${MONTH_RE})\\.?\\s+(\\d{1,2})\\s?[–—-]\\s?(\\d{1,2})\\b(?:,?\\s+((?:19|20)\\d{2}))?`, "gi"))) {
    push(monthOf(m[1]), +m[3], m[4] ? +m[4] : undefined, m.index!, m[0]);
  }
  return out;
}

function sameDate(a: CalendarDate, b: CalendarDate): boolean {
  return a.month === b.month && a.day === b.day && (a.year === undefined || b.year === undefined || a.year === b.year);
}

/** Precision implied by trailing zeros: "384,000" is stated to the thousand. */
function trailingZeroDecimals(value: number, decimals: number): number {
  if (decimals > 0 || !Number.isInteger(value) || value === 0) return decimals;
  let z = 0, v = Math.abs(value);
  while (v % 10 === 0 && z < 12) { v /= 10; z++; }
  return Math.min(decimals, -z);
}

const ONES: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const TEENS: Record<string, number> = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const WORDNUM = new RegExp(`\\b(?:(${Object.keys(TENS).join("|")})(?:[- ](${Object.keys(ONES).join("|")}))?|(${Object.keys(TEENS).join("|")}))\\b`, "gi");
// Single-digit words count only before a unit or scale word ("eight months", "three billion", "five percent").
const SMALLWORD = new RegExp(`\\b(${Object.keys(ONES).join("|")})[- ](?=(?:days?|weeks?|months?|quarters?|years?|hundred|thousand|million|billion|trillion|percent|per cent|times|fold)\\b)`, "gi");

function wordNumbers(text: string): RawNum[] {
  const out: RawNum[] = [];
  for (const m of text.matchAll(WORDNUM)) {
    const v = m[3] ? TEENS[m[3].toLowerCase()] : TENS[m[1].toLowerCase()] + (m[2] ? ONES[m[2].toLowerCase()] : 0);
    out.push({ value: v, start: m.index!, end: m.index! + m[0].length, raw: m[0] });
  }
  for (const m of text.matchAll(SMALLWORD)) {
    const w = m[1];
    out.push({ value: ONES[w.toLowerCase()], start: m.index!, end: m.index! + w.length, raw: w });
  }
  return out;
}

const YEARISH = (n: { unit: string; value: number }) =>
  n.unit !== "currency" && n.unit !== "percent" && Math.abs(n.value) >= 1900 && Math.abs(n.value) <= 2100 && Number.isInteger(n.value);

/** Tolerance in days for a duration stated as `mantissa` units of `unitDays` with `decimals` decimals. */
function durationTolerance(unitDays: number, decimals: number, approx: boolean): number {
  return (approx ? 1 : 0.5) * unitDays * Math.pow(10, -Math.max(0, decimals));
}

function claimFigures(text: string): Fig[] {
  const figs: Fig[] = [];
  for (const m of text.matchAll(SCI)) {
    const dec = (m[1].split(".")[1] ?? "").length;
    figs.push({ raw: m[0], value: parseFloat(m[1]) * Math.pow(10, parseInt(m[2], 10)), decimals: dec - parseInt(m[2], 10), approx: false });
  }
  const sciSpans = [...text.matchAll(SCI)].map((m) => [m.index!, m.index! + m[0].length]);
  const taken: Array<[number, number]> = [];
  for (const n of parseNumbers(text)) {
    if (sciSpans.some(([a, b]) => n.start < b && n.end > a)) continue;
    if (YEARISH(n)) continue; // years
    // Effective decimals in absolute terms: "4.6 million" has 1 decimal at 1e6 scale.
    const mant = Math.abs(parseFloat(n.raw.replace(/[^0-9.\-]/g, "")) || 1);
    const scale = n.value !== 0 ? Math.round(Math.log10(Math.abs(n.value) / Math.max(mant, 1e-12))) : 0;
    const dec = n.decimals - (Number.isFinite(scale) ? scale : 0);
    const fig: Fig = { raw: n.raw, value: n.value, decimals: trailingZeroDecimals(n.value, dec), approx: n.approx, percent: n.unit === "percent" };
    if (n.unit === "duration" && mant > 0) fig.durationTol = durationTolerance(Math.abs(n.value) / mant, n.decimals, n.approx);
    figs.push(fig);
    taken.push([n.start, n.end]);
  }
  // "month 8" / "year 3" milestones count as durations (the page may say "eight months" or "eighth month").
  for (const m of text.matchAll(/\b(day|week|month|quarter|year)\s+(\d{1,3})\b(?![.,]?\d)/gi)) {
    if (taken.some(([a, b]) => m.index! < b && m.index! + m[0].length > a)) continue;
    const unitDays = DAYS[unitKey(m[1])!];
    if (parseInt(m[2], 10) < 2) continue; // "day 1", "year 1" are idioms more often than figures
    figs.push({ raw: m[0], value: parseInt(m[2], 10) * unitDays, decimals: 0, approx: false, durationTol: durationTolerance(unitDays, 0, false) });
  }
  return figs;
}

function matchesAtSomeScale(claimed: Fig, found: RawNum): boolean {
  const v = Math.abs(claimed.value), f = Math.abs(found.value);
  if (found.duration) {
    // Durations compare in days, in any unit (months vs years vs weeks).
    return claimed.durationTol !== undefined && Math.abs(f - v) <= claimed.durationTol + 1e-9;
  }
  if (v === 0) return f === 0;
  const ulp = Math.pow(10, -claimed.decimals);
  const tol = (claimed.approx ? 1.0 : 0.5) * ulp + 1e-9 * v;
  for (let k = -12; k <= 12; k += 3) {
    const scaled = f * Math.pow(10, k);
    if (Math.abs(scaled - v) <= tol) return true;
  }
  // A percent may appear as a ratio (16.5% vs 0.165).
  if (claimed.percent && Math.abs(f * 100 - v) <= tol) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Passages

function lineBounds(text: string, pos: number): [number, number] {
  const a = text.lastIndexOf("\n", pos - 1) + 1;
  let b = text.indexOf("\n", pos);
  if (b < 0) b = text.length;
  return [a, b];
}

function isTableLine(line: string): boolean {
  return /\|/.test(line) || (line.length < 200 && (line.match(/\d[\d.,]*/g) ?? []).length >= 3);
}

/** A cell that holds a plain value ("1,869,590", "- 184,075", "27.3*", "4.5%"), not a label, a date or a year. */
const VALUE_CELL = /^[-+–−]?\s*[$€£¥]?\s*(?:\d[\d,]*(?:\.\d+)?|\.\d+)\s*%?\*?$/;
const YEAR_CELL = /^(?:19|20)\d{2}$/;

/** A pipe-table row with at least one value cell. Rows above the first such row are header rows. */
function isDataRow(line: string): boolean {
  if (!line.includes("|")) return true;
  return line.split("|").some((c) => {
    const t = c.trim();
    return VALUE_CELL.test(t) && !YEAR_CELL.test(t);
  });
}

/** Index of the "|" cell of `line` that contains character offset `at`. */
function cellIndexAt(line: string, at: number): number {
  let idx = 0;
  for (let i = 0; i < Math.min(at, line.length); i++) if (line[i] === "|") idx++;
  return idx;
}

/**
 * "Cell 30,589: row "Orbital Period (days)", column "URANUS"": where a matched value sits in a pipe table.
 * The column is named only from header rows with exactly as many cells as the matched row, so it is never a guess.
 */
function cellLabel(row: string, at: number, raw: string, headers: string[]): string {
  if (!row.includes("|") || !raw.trim()) return "";
  const cells = row.split("|").map((c) => c.trim());
  const idx = cellIndexAt(row, at);
  const rowName = idx > 0 && cells[0] && !VALUE_CELL.test(cells[0]) ? cells[0] : "";
  const colNames = headers
    .map((h) => h.split("|").map((c) => c.trim()))
    .filter((hc) => hc.length === cells.length && hc[idx])
    .map((hc) => hc[idx]);
  const parts: string[] = [];
  if (rowName) parts.push(`row "${rowName.slice(0, 80)}"`);
  if (colNames.length) parts.push(`column "${colNames.join(" / ").slice(0, 80)}"`);
  return parts.length ? `Cell ${raw.trim().slice(0, 40)}: ${parts.join(", ")}` : "";
}

function clipAround(s: string, at: number, max: number): string {
  if (s.length <= max) return s;
  const a = Math.max(0, Math.min(at - Math.floor(max / 2), s.length - max));
  const b = a + max;
  return (a > 0 ? "…" : "") + s.slice(a + (a > 0 ? 1 : 0), b - (b < s.length ? 1 : 0)) + (b < s.length ? "…" : "");
}

interface RawPassage { text: string; location: string; start: number; end: number }

/** A passage of at most MAX_PASSAGE_CHARS around [start, end): a table row with its header and caption lines, or a text window. */
function passageAround(text: string, start: number, end: number): RawPassage {
  const [ls, le] = lineBounds(text, start);
  const line = text.slice(ls, le);
  if (isTableLine(line)) {
    let budget = MAX_PASSAGE_CHARS;
    const row = clipAround(line.trim(), start - ls, budget);
    budget -= row.length;
    // Walk up through the table block (blank lines allowed) to its first line, the header,
    // then take up to two caption lines above the block (titles and units such as "Millions of dollars").
    const above: Array<{ text: string; start: number }> = []; // nearest first
    const captions: string[] = [];                            // top-down
    let pos = ls;
    let inTable = true;
    while (pos > 0 && above.length < 400) {
      const [a, b] = lineBounds(text, pos - 1);
      pos = a;
      const l = text.slice(a, b).trim();
      if (!l) continue;
      if (inTable && isTableLine(l)) { above.push({ text: l, start: a }); continue; }
      inTable = false;
      captions.unshift(l);
      if (captions.length >= 2) break;
    }
    // Header rows run from the top of the block down to the first data row (at most 4), so a multi-row header
    // such as "Week ended Dec 9, 2026 | Change from week ended" / "Dec 2, 2026 | Dec 10, 2025" stays whole.
    // A block with no such rows keeps its first line as the header.
    const topDown = [...above].reverse();
    let headerRows: Array<{ text: string; start: number }> = [];
    if (line.includes("|")) {
      for (const r of topDown) {
        if (headerRows.length >= 4 || isDataRow(r.text)) break;
        headerRows.push(r);
      }
    }
    if (!headerRows.length && topDown.length) headerRows = [topDown[0]];
    const label = end > start ? cellLabel(line, start - ls, text.slice(start, end), headerRows.map((h) => h.text)) : "";
    if (label) budget -= label.length + 1;
    const headerTexts: string[] = [];
    for (const h of headerRows) {
      if (budget <= 20) break;
      const t = clipAround(h.text, 0, Math.min(budget - 1, 300));
      headerTexts.push(t);
      budget -= t.length + 1;
    }
    const caps = captions.filter((c) => {
      if (c.length > 200 || c.length + 1 > budget) return false;
      budget -= c.length + 1;
      return true;
    });
    const headerStarts = new Set(headerRows.map((h) => h.start));
    const between = above.filter((r) => !headerStarts.has(r.start)); // nearest first
    const near: string[] = [];
    for (const r of between) {
      if (r.text.length + 1 > budget - 2) break;
      near.unshift(r.text);
      budget -= r.text.length + 1;
    }
    const gap = between.length > near.length;
    const parts = [...caps, ...headerTexts, ...(gap && headerTexts.length ? ["…"] : []), ...near, row, ...(label ? [label] : [])];
    return { text: parts.join("\n"), location: `chars ${ls}-${le}`, start: ls, end: le };
  }
  const half = Math.floor((MAX_PASSAGE_CHARS - 2) / 2);
  const a = Math.max(0, start - half), b = Math.min(text.length, Math.max(end, start) + half);
  const body = text.slice(a, b).trim().slice(0, MAX_PASSAGE_CHARS - 2);
  return { text: (a > 0 ? "…" : "") + body + (b < text.length ? "…" : ""), location: `chars ${a}-${b}`, start: a, end: b };
}

function overlapRatio(a: { start: number; end: number }, b: { start: number; end: number }): number {
  const inter = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  if (inter <= 0) return 0;
  return inter / Math.min(a.end - a.start || 1, b.end - b.start || 1);
}

function pickPassages(cands: Passage[], max: number): Passage[] {
  cands.sort((x, y) => y.overlap - x.overlap || x.start - y.start);
  const picked: Passage[] = [];
  for (const c of cands) {
    if (picked.length >= max) break;
    if (picked.some((p) => p.text === c.text || overlapRatio(p, c) > 0.5)) continue;
    picked.push(c);
  }
  return picked;
}

/** Best passages by shared words, for claims with no figure to look for (e.g. dates or quotes only). */
function keywordPassages(claimText: string, sourceText: string, max: number): Passage[] {
  const cw = words(claimText);
  if (!cw.size) return [];
  const need = cw.size <= 2 ? 1 : 2;
  const cands: Passage[] = [];
  let pos = 0;
  for (const line of sourceText.split("\n")) {
    const lineStart = pos;
    pos += line.length + 1;
    if (!line.trim()) continue;
    const lw = words(line);
    let overlap = 0;
    for (const w of cw) if (lw.has(w)) overlap++;
    if (overlap < need) continue;
    const lower = line.toLowerCase();
    let at = lineStart;
    for (const w of cw) { const i = lower.indexOf(w); if (i >= 0) { at = lineStart + i; break; } }
    const p = passageAround(sourceText, at, at);
    cands.push({ ...p, matched: "", overlap });
  }
  return pickPassages(cands, max);
}

export function findEvidence(claim: Claim, sourceText: string, maxPassages = MAX_PASSAGES): Evidence {
  // A date counts only when it is the claim's only figure ("forms by August 11"). Beside an amount it is usually an
  // as-of date, and finding it on the page must not stop the not-on-page flag for an amount that is missing.
  const amounts = claimFigures(claim.text ?? "");
  const figs = amounts.length ? amounts : claimDates(claim.text ?? "");
  if (!figs.length) {
    return { figures: [], allFiguresOnPage: false, anyFigureOnPage: false, passages: keywordPassages(claim.text ?? "", sourceText, maxPassages) };
  }
  const nums = figs.some((f) => !f.date) ? rawNumbers(sourceText) : [];
  const dates = figs.some((f) => f.date) ? pageDates(sourceText) : [];
  const cw = words(claim.text ?? "");
  const hits: { start: number; end: number; raw: string }[] = [];
  const matchedByFig: RawNum[][] = figs.map((f) =>
    f.date
      ? dates.filter((d) => sameDate(f.date!, d)).map((d) => ({ value: 0, start: d.start, end: d.end, raw: d.raw }))
      : nums.filter((n) => matchesAtSomeScale(f, n)),
  );
  const figures = figs.map((f, i) => {
    for (const n of matchedByFig[i]) hits.push({ start: n.start, end: n.end, raw: n.raw });
    return { raw: f.raw, value: f.value, found: matchedByFig[i].length > 0 };
  });
  const seen = new Set<string>();
  const cands: Passage[] = [];
  for (const h of hits) {
    const p = passageAround(sourceText, h.start, h.end);
    if (seen.has(p.location)) continue;
    seen.add(p.location);
    const pw = words(p.text);
    let overlap = 0;
    for (const w of cw) if (pw.has(w)) overlap++;
    // Passages holding several of the claim's figures rank higher.
    const figsHere = matchedByFig.filter((ms) => ms.some((n) => n.start >= p.start && n.end <= p.end)).length;
    cands.push({ ...p, matched: h.raw, overlap: overlap + 2 * (figsHere - 1) });
  }
  return {
    figures,
    allFiguresOnPage: figures.length > 0 && figures.every((f) => f.found),
    anyFigureOnPage: figures.some((f) => f.found),
    passages: pickPassages(cands, maxPassages),
  };
}
