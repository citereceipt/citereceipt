// Extract checkable claims (figures plus their citation links) from a Markdown draft.
import type { Claim } from "./types.js";
import { isMaterialFigure, parseNumbers, type ParsedNumber } from "./normalize.js";
import { sentenceSpans } from "./match.js";

/** A link found in Markdown text, with its offsets in that text. */
export interface LinkRef {
  url: string;
  text?: string; // anchor text for [text](url) links
  start: number;
  end: number;
}

// [text](url "title"), allowing one level of parentheses inside the URL (Wikipedia style)
const INLINE_LINK = /(!?)\[((?:[^\[\]\n]|\[[^\]\n]*\])*)\]\(\s*<?((?:[^()\s<>]|\([^()\s]*\))+)>?(?:\s+"[^"]*")?\s*\)/g;
const REF_LINK = /\[((?:[^\[\]\n]|\[[^\]\n]*\])*)\]\[([^\]\n]*)\]/g;
const FOOTNOTE = /\[\^([^\]\s]+)\](?!:)/g;
const AUTOLINK = /<((?:https?|ftp):\/\/[^>\s]+)>/g;
const BARE_URL = /\b(?:https?:\/\/|www\.)[^\s<>"'\]]+/g;

function trimUrl(u: string): string {
  let url = u;
  // drop trailing punctuation, and an unbalanced closing parenthesis
  for (;;) {
    const before = url;
    url = url.replace(/[.,;:!?'"*_]+$/, "");
    if (url.endsWith(")") && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) url = url.slice(0, -1);
    if (url === before) break;
  }
  return url;
}

/** Reference-style link and footnote definitions: `[ref]: url` and `[^1]: text with a url`. */
export function linkDefinitions(markdown: string): Map<string, string> {
  const refs = new Map<string, string>();
  const def = /^\s{0,3}\[(\^?[^\]\n]+)\]:\s*(.*)$/gm;
  let m: RegExpExecArray | null;
  while ((m = def.exec(markdown)) !== null) {
    const key = m[1].toLowerCase();
    const body = m[2].trim();
    let url: string | undefined;
    if (!key.startsWith("^")) url = /^<?(\S+?)>?(?:\s|$)/.exec(body)?.[1];
    else {
      INLINE_LINK.lastIndex = 0;
      url = INLINE_LINK.exec(body)?.[3] ?? /(?:https?:\/\/|www\.)[^\s<>"')\]]+/.exec(body)?.[0];
    }
    if (url && !refs.has(key)) refs.set(key, trimUrl(url));
  }
  return refs;
}

/** All links in a piece of Markdown, in order: inline, reference-style, footnotes, autolinks and bare URLs. */
export function findLinks(text: string, refs: ReadonlyMap<string, string> = new Map()): LinkRef[] {
  const out: LinkRef[] = [];
  const images: { start: number; end: number }[] = [];
  const overlaps = (s: number, e: number): boolean =>
    out.some((l) => s < l.end && e > l.start) || images.some((l) => s < l.end && e > l.start);
  let m: RegExpExecArray | null;
  INLINE_LINK.lastIndex = 0;
  while ((m = INLINE_LINK.exec(text)) !== null) {
    if (m[1] === "!") { images.push({ start: m.index, end: m.index + m[0].length }); continue; }
    out.push({ url: trimUrl(m[3]), text: m[2], start: m.index, end: m.index + m[0].length });
  }
  REF_LINK.lastIndex = 0;
  while ((m = REF_LINK.exec(text)) !== null) {
    const key = (m[2] || m[1]).toLowerCase();
    const url = refs.get(key);
    if (url && !overlaps(m.index, m.index + m[0].length)) out.push({ url, text: m[1], start: m.index, end: m.index + m[0].length });
  }
  FOOTNOTE.lastIndex = 0;
  while ((m = FOOTNOTE.exec(text)) !== null) {
    const url = refs.get("^" + m[1].toLowerCase());
    if (url && !overlaps(m.index, m.index + m[0].length)) out.push({ url, start: m.index, end: m.index + m[0].length });
  }
  AUTOLINK.lastIndex = 0;
  while ((m = AUTOLINK.exec(text)) !== null) {
    if (!overlaps(m.index, m.index + m[0].length)) out.push({ url: m[1], start: m.index, end: m.index + m[0].length });
  }
  BARE_URL.lastIndex = 0;
  while ((m = BARE_URL.exec(text)) !== null) {
    const url = trimUrl(m[0]);
    if (!overlaps(m.index, m.index + url.length)) out.push({ url, start: m.index, end: m.index + url.length });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Replace links with their anchor text, drop citation-only parentheses, emphasis and HTML. */
export function cleanMarkdown(raw: string, refs: ReadonlyMap<string, string> = new Map()): string {
  const links = findLinks(raw, refs);
  let s = "";
  let pos = 0;
  links.forEach((l, i) => {
    s += raw.slice(pos, l.start) + `\u0001${i}\u0002`;
    pos = l.end;
  });
  s += raw.slice(pos);
  // parentheses that hold only citations: "([TrustMRR](url); [X](url))"
  s = s.replace(/\s*\(\s*(?:\u0001\d+\u0002\s*(?:[;,]|and)?\s*)+\)/g, "");
  s = s.replace(/\u0001(\d+)\u0002/g, (_m, i: string) => {
    const l = links[Number(i)];
    return l.text !== undefined ? l.text : "";
  });
  s = s
    .replace(/\[\^[^\]]+\]/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/`+/g, "")
    .replace(/\*\*|__/g, "")
    .replace(/(^|[\s(])[*_](?=\S)/g, "$1")
    .replace(/(\S)[*_](?=[\s).,;:!?]|$)/g, "$1")
    .replace(/\\([|*_[\]()#])/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
  return s;
}

// ---------------------------------------------------------------------------
// Units: sentences, bullets and table rows

interface Segment { raw: string; url?: string }

/**
 * Split one unit at its citations. Each figure belongs to the first link after it; figures after the
 * last link fall back to that last link. Adjacent links ("[A](a); [B](b)") count as one citation.
 */
function segmentsByLink(raw: string, refs: ReadonlyMap<string, string>, fallbackUrl?: string): Segment[] {
  const links = findLinks(raw, refs);
  if (links.length === 0) return [{ raw, url: fallbackUrl }];
  const clusters: { url: string; end: number }[] = [];
  let cur: { url: string; end: number } | undefined;
  for (const l of links) {
    if (cur && /^[\s;,()&]*(?:and\s*)?[\s;,()&]*$/.test(raw.slice(cur.end, l.start))) { cur.end = l.end; continue; }
    cur = { url: l.url, end: l.end };
    clusters.push(cur);
  }
  const segs: Segment[] = [];
  let start = 0;
  for (const c of clusters) {
    // swallow the closing parenthesis of "(... [link](url))"
    let end = c.end;
    while (end < raw.length && /[)\]]/.test(raw[end])) end++;
    segs.push({ raw: raw.slice(start, end), url: c.url });
    start = end;
  }
  if (start < raw.length) segs[segs.length - 1].raw += raw.slice(start);
  return segs;
}

/** Figures worth a claim: small bare integers ("2 founders", "(3)"), section numbers and ordinals are not. */
export function materialFigures(text: string): ParsedNumber[] {
  return parseNumbers(text).filter(isMaterialFigure);
}

function hasFigure(text: string): boolean {
  return materialFigures(text).length > 0;
}

/** Table columns that hold the row's citations ("Source", "Sources", "Citation", "Evidence", "Reference", "Link"). */
const SOURCE_HEADER = /^(?:key\s+|primary\s+|main\s+)?(?:sources?|citations?|evidence|references?|refs?|links?)(?:\s*\([^)]*\))?$/i;

/** Table columns that hold ranks or row numbers, not claims. */
const INDEX_HEADER = /^(?:#|no\.?|nr\.?|n°|rank(?:ing)?|index|idx|position|pos\.?|place|row|order|seq(?:uence)?)$/i;

/** Remove figures from a header label so that context never adds a figure to check. */
function stripFigures(label: string): string {
  const nums = parseNumbers(label);
  let s = label;
  for (let i = nums.length - 1; i >= 0; i--) s = s.slice(0, nums[i].start) + s.slice(nums[i].end);
  return s.replace(/\s+/g, " ").replace(/\s+([,.;:)])/g, "$1").replace(/\(\s*\)/g, "").trim();
}

function splitRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.trim());
}

const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** The entity a table row is about: bold text in the first cell, else the text before "(". */
function rowEntity(cell: string, refs: ReadonlyMap<string, string>): string {
  const bold = /\*\*([^*]+)\*\*|__([^_]+)__/.exec(cell);
  const base = cleanMarkdown(bold ? (bold[1] ?? bold[2]) : cell.split(/\s\(/)[0], refs);
  const e = stripFigures(base).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}.)]+$/gu, "");
  return /\p{L}/u.test(e) ? e : "";
}

const LEADING_CITATION = /^\s*\(?\s*(?:(?:\[[^\]\n]*\]\((?:[^()\s]|\([^()\s]*\))+\)|<https?:[^>\s]+>)\s*[;,]?\s*)+\)?[.,;]?/;

/** Sentences of a paragraph; a citation placed after a sentence's full stop goes back to that sentence. */
function sentencesOf(text: string): string[] {
  const spans = sentenceSpans(text);
  const out: string[] = [];
  for (const sp of spans) {
    let s = text.slice(sp.start, sp.end);
    const lead = LEADING_CITATION.exec(s);
    if (lead && out.length > 0 && lead[0].trim().length > 0) {
      out[out.length - 1] += " " + lead[0].trim();
      s = s.slice(lead[0].length);
    }
    if (s.trim()) out.push(s.trim());
  }
  return out;
}

/**
 * Find every sentence, bullet and table row in a Markdown draft that states a figure, and tie it to
 * its citation link. Figures with no link in the same unit get no sourceUrl. Code blocks and
 * headings are skipped. Claims get stable ids c1, c2, ... in document order.
 */
export function extractClaims(markdown: string): Claim[] {
  const md = markdown.replace(/\r\n?/g, "\n");
  const refs = linkDefinitions(md);
  const claims: Claim[] = [];
  const emit = (text: string, url: string | undefined, keywords?: string[]): void => {
    if (!text || !hasFigure(text)) return;
    const c: Claim = { id: `c${claims.length + 1}`, text };
    if (url) c.sourceUrl = url;
    if (keywords && keywords.length) c.keywords = keywords;
    claims.push(c);
  };
  const emitProse = (block: string): void => {
    for (const sentence of sentencesOf(block)) {
      for (const seg of segmentsByLink(sentence, refs)) {
        if (!hasFigure(seg.raw.replace(/\]\([^)]*\)/g, "]"))) continue;
        const text = cleanMarkdown(seg.raw, refs).replace(/^[\s;,.:)\]]+/, "");
        emit(text, seg.url);
      }
    }
  };

  const lines = md.split("\n");
  let i = 0;
  let para: string[] = [];
  const flush = (): void => {
    if (para.length) {
      const block = para.join(" ").trim();
      para = [];
      // a line that is only bold/italic text is a heading in disguise
      if (/^(?:\*\*|__)[^*_]+(?:\*\*|__)\s*:?$/.test(block)) return;
      emitProse(block);
    }
  };
  // front matter
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, k) => k > 0 && /^(?:---|\.\.\.)\s*$/.test(l));
    if (end > 0) i = end + 1;
  }
  while (i < lines.length) {
    const line = lines[i];
    const t = line.trim();
    // fenced code
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      flush();
      const marker = fence[1][0];
      i++;
      while (i < lines.length && !new RegExp(`^\\s{0,3}\\${marker}{${fence[1].length},}\\s*$`).test(lines[i])) i++;
      i++;
      continue;
    }
    // HTML comments
    if (t.startsWith("<!--")) {
      flush();
      while (i < lines.length && !lines[i].includes("-->")) i++;
      i++;
      continue;
    }
    if (!t) { flush(); i++; continue; }
    // headings (ATX) and setext underlines
    if (/^\s{0,3}#{1,6}(\s|$)/.test(line)) { flush(); i++; continue; }
    if (/^\s{0,3}(?:=+|-{2,})\s*$/.test(line)) {
      if (para.length === 1) para = []; // setext heading
      flush();
      i++;
      continue;
    }
    if (/^\s{0,3}(?:\*\s*){3,}$|^\s{0,3}(?:_\s*){3,}$/.test(line)) { flush(); i++; continue; }
    // link and footnote definitions
    if (/^\s{0,3}\[\^?[^\]]+\]:\s/.test(line)) { flush(); i++; continue; }
    // tables
    if (t.startsWith("|") || (t.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes("-"))) {
      flush();
      const block: string[] = [];
      while (i < lines.length && lines[i].trim() && (lines[i].trim().startsWith("|") || lines[i].includes("|"))) { block.push(lines[i]); i++; }
      let header: string[] = [];
      let rows = block;
      if (block.length >= 2 && TABLE_SEP.test(block[1])) {
        header = splitRow(block[0]).map((h) => stripFigures(cleanMarkdown(h, refs)));
        rows = block.slice(2);
      }
      // the key column names the row's subject; rank and "#" columns are skipped
      let keyCol = 0;
      while (keyCol < header.length - 1 && INDEX_HEADER.test(header[keyCol].trim())) keyCol++;
      for (const row of rows) {
        if (TABLE_SEP.test(row)) continue;
        const cells = splitRow(row);
        const entity = rowEntity(cells[keyCol] ?? "", refs);
        // a figure in a cell without links is checked against the row's source column, never another cell's link
        const sourceCol = cells.findIndex((c, j) => header[j] !== undefined && SOURCE_HEADER.test(header[j].trim()) && findLinks(c, refs).length > 0);
        const rowSourceUrl = sourceCol >= 0 ? findLinks(cells[sourceCol], refs)[0].url : undefined;
        const keywords = entity ? [entity] : undefined;
        cells.forEach((cell, j) => {
          if (!cell || /^[-–—]+$/.test(cell)) return;
          if (header[j] !== undefined && INDEX_HEADER.test(header[j].trim())) return;
          const h0 = header[keyCol] || "Row";
          const hj = header[j] || `Column ${j + 1}`;
          const prefix = j === keyCol ? `${h0}: ` : entity ? `${h0}: ${entity}; ${hj}: ` : `${hj}: `;
          const cellLinks = findLinks(cell, refs);
          const segs = segmentsByLink(cell, refs, cellLinks.length ? undefined : rowSourceUrl);
          for (const seg of segs) {
            if (!hasFigure(seg.raw.replace(/\]\([^)]*\)/g, "]"))) continue;
            const body = cleanMarkdown(seg.raw, refs).replace(/^[\s;,.:)\]]+/, "");
            if (!hasFigure(body)) continue;
            emit(prefix + body, seg.url, keywords);
          }
        });
      }
      continue;
    }
    // list items and blockquotes: each item is its own unit
    const item = /^\s*(?:>\s*)*(?:[-*+]|\d{1,3}[.)])\s+(.*)$/.exec(line);
    if (item) {
      flush();
      let text = item[1];
      i++;
      while (i < lines.length && lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && !/^\s*(?:[-*+]|\d{1,3}[.)])\s+/.test(lines[i])) {
        text += " " + lines[i].trim();
        i++;
      }
      emitProse(text);
      continue;
    }
    para.push(t.replace(/^(?:>\s*)+/, ""));
    i++;
  }
  flush();
  return claims;
}
