// Public API of the citereceipt package.
export type * from "./types.js";

export { parseNumbers, compareValues } from "./normalize.js";
/** Rule-based matcher, kept as a library export only: it never sets a verdict in verify_claims or audit_report. */
export { matchClaim } from "./match.js";
export { extractClaims } from "./claims.js";
export { findEvidence, MAX_PASSAGES, MAX_PASSAGE_CHARS } from "./evidence.js";
export type { Evidence, Passage } from "./evidence.js";

export {
  checkSource, htmlToText, htmlToMarkdown, officialAlternativeFor, parseContentSignal, sha256,
  RobotsCache, defaultRobotsCache, USER_AGENT, ROBOTS_TOKEN,
  DEFAULT_TIMEOUT_MS, DEFAULT_MAX_BYTES, DEFAULT_MAX_REDIRECTS,
} from "./fetch.js";
export type { CheckSourceOptions, CheckSourceResult } from "./fetch.js";

export {
  verifyClaims, auditReport, buildReceipt, summarize, stripSourceText, newReceiptId, assignClaimIds,
  evidenceResult, applyJudgments, judgePacket, judgePackets, pageTitle,
  AuditInputError, TOOL_VERSION, MAX_QUOTE_CHARS, JUDGING_RUBRIC, JUDGED_VERDICTS,
} from "./verify.js";
export type { VerifyOptions, AuditOptions, Extractor, SourceChecker, JudgmentInput, JudgmentOutcome, JudgePacket } from "./verify.js";

export {
  saveReceipt, loadReceipt, getReceipt, rememberReceipt, recallReceipt, sanitizeReceipt, passageQuote,
  receiptsDir, citereceiptHome, isValidReceiptId,
} from "./receipts.js";
export type { ReceiptStoreOptions } from "./receipts.js";

export { createServer, startStdio, startHttp, renderPage, decodeCursor } from "./mcp.js";
export type { ServerOptions, HttpOptions } from "./mcp.js";
