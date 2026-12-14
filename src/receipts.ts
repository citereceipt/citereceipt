/// <reference types="node" />
// Receipt storage.
// - On disk: ~/.citereceipt/receipts/<receiptId>.json (or $CITERECEIPT_HOME/receipts). Passages are cut to
//   quotes of at most 300 characters plus the sha256 of the full passage; caller-supplied source text is never kept.
// - In memory: the full receipt (passages up to 700 chars) for one hour, so MCP clients can page through packets.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AuditReceipt, ClaimResult, EvidencePassage } from "./types.js";

export interface ReceiptStoreOptions {
  /** Directory holding receipts. Overrides CITERECEIPT_HOME. */
  dir?: string;
}

const RECEIPT_ID = /^[A-Za-z0-9_-]{8,64}$/;
export const MAX_QUOTE = 300;
export const MEMORY_TTL_MS = 60 * 60 * 1000;
const MEMORY_MAX_RECEIPTS = 200;

export function citereceiptHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CITERECEIPT_HOME && env.CITERECEIPT_HOME.trim() ? env.CITERECEIPT_HOME : join(homedir(), ".citereceipt");
}

export function receiptsDir(opts: ReceiptStoreOptions = {}): string {
  return opts.dir ?? join(citereceiptHome(), "receipts");
}

export function isValidReceiptId(id: string): boolean {
  return RECEIPT_ID.test(id);
}

function clip(s: string, at: number, max: number): string {
  if (s.length <= max) return s;
  const a = Math.max(0, Math.min(at - Math.floor(max / 2), s.length - max));
  const b = a + max;
  return (a > 0 ? "…" : "") + s.slice(a + (a > 0 ? 1 : 0), b - (b < s.length ? 1 : 0)) + (b < s.length ? "…" : "");
}

/** A quote of at most 300 chars from a passage, centred on the matched figure, with the full passage's hash. */
export function passageQuote(p: EvidencePassage): EvidencePassage {
  if (p.text.length <= MAX_QUOTE && p.sha256) return p;
  const sha256 = p.sha256 ?? createHash("sha256").update(p.text).digest("hex");
  if (p.text.length <= MAX_QUOTE) return { ...p, sha256 };
  const at = p.matched ? p.text.lastIndexOf(p.matched) : -1;
  const text = clip(p.text, at >= 0 ? at : Math.floor(p.text.length / 2), MAX_QUOTE);
  return { ...p, text, sha256 };
}

/** What a receipt looks like on disk: no caller-supplied source text, passages cut to quotes. */
export function sanitizeReceipt(receipt: AuditReceipt): AuditReceipt {
  const results = receipt.results.map((r): ClaimResult => {
    const { sourceText: _drop, ...claim } = r.claim;
    return { ...r, claim, passages: (r.passages ?? []).map(passageQuote) };
  });
  return { ...receipt, results };
}

/** Save a receipt (sanitized); returns the file path. */
export async function saveReceipt(receipt: AuditReceipt, opts: ReceiptStoreOptions = {}): Promise<string> {
  if (!isValidReceiptId(receipt.receiptId)) throw new Error(`Invalid receipt id "${receipt.receiptId}"`);
  const dir = receiptsDir(opts);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${receipt.receiptId}.json`);
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(sanitizeReceipt(receipt), null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, path);
  return path;
}

/** Load a receipt from disk by id; returns undefined when no such receipt exists. Throws on a malformed id. */
export async function loadReceipt(receiptId: string, opts: ReceiptStoreOptions = {}): Promise<AuditReceipt | undefined> {
  if (!isValidReceiptId(receiptId)) {
    throw new Error(`Invalid receipt id "${receiptId.slice(0, 80)}": expected 8-64 letters, digits, "_" or "-"`);
  }
  try {
    return JSON.parse(await readFile(join(receiptsDir(opts), `${receiptId}.json`), "utf8")) as AuditReceipt;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// In-memory copies with full passages (one hour), for paging.

const memory = new Map<string, { expires: number; receipt: AuditReceipt }>();

/** Keep the full receipt (with passages) in memory for `ttlMs` (default one hour). Caller-supplied text is dropped. */
export function rememberReceipt(receipt: AuditReceipt, ttlMs = MEMORY_TTL_MS): void {
  const now = Date.now();
  for (const [id, e] of memory) if (e.expires <= now) memory.delete(id);
  memory.delete(receipt.receiptId);
  const results = receipt.results.map((r): ClaimResult => {
    const { sourceText: _drop, ...claim } = r.claim;
    return { ...r, claim };
  });
  memory.set(receipt.receiptId, { expires: now + ttlMs, receipt: { ...receipt, results } });
  while (memory.size > MEMORY_MAX_RECEIPTS) memory.delete(memory.keys().next().value!);
}

/** The in-memory full receipt, if it has not expired. */
export function recallReceipt(receiptId: string): AuditReceipt | undefined {
  const e = memory.get(receiptId);
  if (!e) return undefined;
  if (e.expires <= Date.now()) { memory.delete(receiptId); return undefined; }
  return e.receipt;
}

/** Replace the in-memory copy without extending its lifetime (used after recording judgments). */
export function updateRemembered(receipt: AuditReceipt): void {
  const e = memory.get(receipt.receiptId);
  if (e && e.expires > Date.now()) e.receipt = receipt;
}

/** Full receipt from memory when available (passages intact), else the stored one from disk (quotes only). */
export async function getReceipt(receiptId: string, opts: ReceiptStoreOptions = {}): Promise<{ receipt: AuditReceipt; fullPassages: boolean } | undefined> {
  const mem = recallReceipt(receiptId);
  if (mem) return { receipt: mem, fullPassages: true };
  const disk = await loadReceipt(receiptId, opts);
  return disk ? { receipt: disk, fullPassages: false } : undefined;
}
