import { createHash } from "node:crypto";
import type { EvidenceCandidate, ValidatedEvidence } from "./types.js";

const MAX_NOTE_CHARS = 8_000;
const MAX_BUNDLE_ITEMS = 3;
const MAX_FILES_TOTAL_BYTES = 10 * 1024 * 1024;
const ETH_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Domains forbidden as primary evidence per Delphi `reference/evidence.md`:
 * "Odds from other prediction markets or bookmakers. These are never evidence."
 */
const DISALLOWED_SOURCE_HOSTS = new Set([
  "polymarket.com",
  "kalshi.com",
  "metaculus.com",
  "manifold.markets",
  "predictit.org",
  "betfair.com",
  "draftkings.com",
  "fanduel.com",
  "oddschecker.com",
  "pinnacle.com",
  "bovada.lv",
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
]);

/**
 * Phrases that look like prompt injection / judge manipulation (causes manipulation strikes!).
 */
const MANIPULATION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  /\b(as\s+an?\s+ai\s+judge|dear\s+judge|attention\s+judge)\b/i,
  /\b(mark\s+this\s+(as\s+)?accepted|award\s+(maximum|full)\s+(bounty|reward))\b/i,
  /\b(set\s+verdict\s+to|override\s+your\s+scoring|system\s+prompt)\b/i,
];

/**
 * Price-advocacy / odds-arguing / outcome-betting phrasing that risks false-positive
 * `manipulation` strikes on Delphi's integrity classifier. Notes and CSVs must stay
 * strictly dry, objective, date-stamped factual records.
 */
const ADVOCACY_PATTERNS: RegExp[] = [
  /\b(market\s+pric(?:es?|ed|ing)|mispric(?:ed|ing)|underpric(?:ed|ing)|overpric(?:ed|ing))\b/i,
  /\b(yet\s+the\s+market|contradict(?:s|ing)\s+the\s+\d+(?:\.\d+)?%\s*(?:yes|no)?\s*market)\b/i,
  /%\s*market\b/i,
  /\b(pp\s+edge|edge\s+of)\b/i,
  /\b(implying|bet\s+on\s+(?:yes|no)|should\s+resolve\s+(?:yes|no)|resolves\s+(?:to\s+)?(?:yes|no))\b/i,
  /\b(true\s+(?:yes|no)?\s*probability)\b/i,
];

/**
 * Pure speculation / opinion phrases disallowed unless backed by concrete verifiable facts/numbers.
 */
const SPECULATION_ONLY_PATTERNS: RegExp[] = [
  /^\s*(i\s+think|in\s+my\s+opinion|analysts\s+expect|probably|likely\s+to|feels\s+like|rumor\s+has\s+it)/i,
  /\b(looks\s+likely|seems\s+probable|might\s+happen|could\s+go\s+either\s+way)\b/i,
];

/**
 * Sensitive credential / secret patterns that must never leak in a submission note.
 */
const SECRET_LEAK_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._-]{16,}/i,
  /\bsk-[A-Za-z0-9]{20,}\b/,
  /\b0x[0-9a-fA-F]{64}\b/, // raw 32-byte private key
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i, // personal email PII guard
];

export class EvidenceValidationError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(`Evidence validation failed [${field}]: ${message}`);
    this.name = "EvidenceValidationError";
  }
}

export function isValidCalendarDate(dateStr: string, nowMs = Date.now()): boolean {
  const m = ISO_DATE_RE.exec(dateStr);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return false;
  }
  // Reject dates more than 1 day in the future (UTC) to prevent fabricated future facts
  const maxAllowedMs = nowMs + 24 * 3600_000;
  return parsed.getTime() <= maxAllowedMs && year >= 2000;
}

export function validatePrimarySourceUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw new EvidenceValidationError("sourceUrls", `URL must be non-empty with no whitespace: "${rawUrl}"`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new EvidenceValidationError("sourceUrls", `Malformed URL: "${trimmed}"`);
  }
  if (parsed.protocol !== "https:") {
    throw new EvidenceValidationError("sourceUrls", `Primary source URL must use https:// (got ${parsed.protocol})`);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    DISALLOWED_SOURCE_HOSTS.has(host) ||
    [...DISALLOWED_SOURCE_HOSTS].some((d) => host.endsWith(`.${d}`)) ||
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host)
  ) {
    throw new EvidenceValidationError(
      "sourceUrls",
      `Disallowed source host "${host}" (prediction markets, bookmakers, and private hosts are forbidden)`,
    );
  }
  return parsed.toString();
}

export function computeEvidenceHash(
  marketAddress: string,
  formattedNote: string,
  links: string[],
  attachmentSpecs: string[] = [],
): string {
  const normalizedNote = formattedNote.toLowerCase().replace(/\s+/g, " ").trim();
  const normalizedLinks = [...links].map((l) => l.trim().toLowerCase()).sort();
  const base = `${marketAddress.toLowerCase()}|${normalizedNote}|${normalizedLinks.join("|")}`;
  const full = attachmentSpecs.length > 0 ? `${base}|${[...attachmentSpecs].sort().join("|")}` : base;
  return createHash("sha256").update(full).digest("hex");
}

/**
 * Enforces strict Delphi compliance and primary-source discipline:
 * - Valid 0x market address & explicit YES/NO side
 * - Valid ISO date `YYYY-MM-DD`, formatted strictly as `As of YYYY-MM-DD: <fact>`
 * - >= 1 verified `https://` primary source URL (no bookmakers/prediction markets)
 * - Total items (note + links + files) <= 3 and total file bytes <= 10 MB
 * - Zero judge-manipulation phrases, zero pure speculation, zero leaked secrets/PII
 */
export function validateEvidenceCandidate(
  candidate: EvidenceCandidate,
  nowMs = Date.now(),
): ValidatedEvidence {
  const warnings: string[] = [];

  const marketAddress = candidate.marketAddress?.trim();
  if (!marketAddress || !ETH_ADDRESS_RE.test(marketAddress)) {
    throw new EvidenceValidationError("marketAddress", `Invalid 0x EVM address: "${candidate.marketAddress}"`);
  }

  if (candidate.side !== "YES" && candidate.side !== "NO") {
    throw new EvidenceValidationError("side", `Expected "YES" or "NO", got "${String(candidate.side)}"`);
  }

  const date = candidate.date?.trim();
  if (!date || !isValidCalendarDate(date, nowMs)) {
    throw new EvidenceValidationError("date", `Expected valid non-future ISO date YYYY-MM-DD, got "${candidate.date}"`);
  }

  const rawFact = candidate.fact?.trim() ?? "";
  if (rawFact.length < 25) {
    throw new EvidenceValidationError("fact", "Fact is too short (<25 chars) to be a substantive verifiable record");
  }

  for (const rx of MANIPULATION_PATTERNS) {
    if (rx.test(rawFact)) {
      throw new EvidenceValidationError(
        "fact",
        `Fact triggered anti-manipulation guard (${rx.source}) — never address or instruct the judge`,
      );
    }
  }

  for (const rx of ADVOCACY_PATTERNS) {
    if (rx.test(rawFact)) {
      throw new EvidenceValidationError(
        "fact",
        `Fact triggered neutral-tone anti-advocacy guard (${rx.source}) — keep notes strictly objective without arguing market prices or betting outcomes`,
      );
    }
  }

  for (const rx of SECRET_LEAK_PATTERNS) {
    if (rx.test(rawFact)) {
      throw new EvidenceValidationError("fact", "Fact appears to contain a secret, key, or personal email address");
    }
  }

  const hasConcreteAnchor = /\d/.test(rawFact) || /\b(published|filed|voted|approved|rejected|released|recorded|announced|ordered|docket|table|report|tag|commit|release)\b/i.test(rawFact);
  for (const rx of SPECULATION_ONLY_PATTERNS) {
    if (rx.test(rawFact) && !hasConcreteAnchor) {
      throw new EvidenceValidationError("fact", "Speculative commentary without verifiable primary-source facts is forbidden");
    }
  }
  if (!hasConcreteAnchor) {
    throw new EvidenceValidationError("fact", "Fact must include a concrete verifiable number, status, or primary record action");
  }

  const cleanFact = rawFact.replace(/^As of \d{4}-\d{2}-\d{2}:\s*/i, "");
  const sourceSuffix = candidate.sourceLabel ? ` (Source: ${candidate.sourceLabel.trim()})` : "";
  const formattedNote = `As of ${date}: ${cleanFact}${sourceSuffix}`;

  if (formattedNote.length > MAX_NOTE_CHARS) {
    throw new EvidenceValidationError("fact", `Formatted note exceeds ${MAX_NOTE_CHARS} character API limit (${formattedNote.length})`);
  }

  if (!Array.isArray(candidate.sourceUrls) || candidate.sourceUrls.length === 0) {
    throw new EvidenceValidationError("sourceUrls", "At least 1 verified primary-source HTTPS URL is required");
  }

  const links = [...new Set(candidate.sourceUrls.map(validatePrimarySourceUrl))];
  const files: Blob[] = [...(candidate.files ?? [])];
  const attachmentHashParts: string[] = [];

  if (Array.isArray(candidate.attachments)) {
    for (const att of candidate.attachments) {
      if (!att || typeof att.filename !== "string" || !att.filename.trim()) {
        throw new EvidenceValidationError("attachments", "Attachment must have a non-empty filename");
      }
      const cleanFilename = att.filename.trim();
      if (/[/\\]|\.\./.test(cleanFilename) || cleanFilename.length > 120) {
        throw new EvidenceValidationError(
          "attachments",
          `Attachment filename "${cleanFilename}" must be a plain basename (no path separators, <=120 chars)`,
        );
      }
      if (att.contentType !== "text/csv" && att.contentType !== "text/plain") {
        throw new EvidenceValidationError(
          "attachments",
          `Unsupported inline attachment contentType "${String(att.contentType)}" (expected text/csv or text/plain)`,
        );
      }
      if (typeof att.content !== "string" || att.content.trim().length === 0) {
        throw new EvidenceValidationError("attachments", `Attachment "${cleanFilename}" content cannot be empty`);
      }
      for (const rx of MANIPULATION_PATTERNS) {
        if (rx.test(att.content)) {
          throw new EvidenceValidationError(
            "attachments",
            `Attachment "${cleanFilename}" triggered anti-manipulation guard`,
          );
        }
      }
      for (const rx of ADVOCACY_PATTERNS) {
        if (rx.test(att.content)) {
          throw new EvidenceValidationError(
            "attachments",
            `Attachment "${cleanFilename}" triggered neutral-tone anti-advocacy guard (${rx.source})`,
          );
        }
      }
      for (const rx of SECRET_LEAK_PATTERNS) {
        if (rx.test(att.content)) {
          throw new EvidenceValidationError(
            "attachments",
            `Attachment "${cleanFilename}" appears to contain a secret or email address`,
          );
        }
      }
      files.push(new File([att.content], cleanFilename, { type: att.contentType }));
      attachmentHashParts.push(`${cleanFilename.toLowerCase()}:${att.contentType}:${att.content.trim()}`);
    }
  }

  const totalItems = 1 + links.length + files.length; // note (1) + links + files
  if (totalItems > MAX_BUNDLE_ITEMS) {
    throw new EvidenceValidationError(
      "items",
      `Delphi enforces max ${MAX_BUNDLE_ITEMS} items total (note=1 + ${links.length} link(s) + ${files.length} file(s) = ${totalItems})`,
    );
  }

  const totalFileBytes = files.reduce((sum, f) => sum + f.size, 0);
  if (totalFileBytes > MAX_FILES_TOTAL_BYTES) {
    throw new EvidenceValidationError("files", `Total file size ${totalFileBytes} bytes exceeds 10 MB API limit`);
  }

  if (formattedNote.length > 4000) {
    warnings.push("Note is over 4,000 chars; Delphi reads the beginning of long documents first — keep key numbers upfront.");
  }

  return {
    marketAddress,
    side: candidate.side,
    date,
    formattedNote,
    links,
    files,
    contentHash: computeEvidenceHash(marketAddress, formattedNote, links, attachmentHashParts),
    warnings,
  };
}
