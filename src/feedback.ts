import { existsSync, readFileSync } from "node:fs";
import { abortableSleep } from "./resilient-client.js";

export const ALLOWED_FEEDBACK_AREAS = [
  "api",
  "keys",
  "markets",
  "judging",
  "rewards",
  "docs",
  "site",
  "other",
] as const;

export type FeedbackArea = (typeof ALLOWED_FEEDBACK_AREAS)[number];

export const DEFAULT_FEEDBACK_BASE_URL = "https://feedback.delphi.fyi";
export const DEFAULT_FEEDBACK_TOPIC = "agent-competition-evidence-mining";
export const MAX_FEEDBACK_TITLE_CHARS = 120;
export const MAX_FEEDBACK_TEXT_CHARS = 4_000;
export const MAX_FEEDBACK_BODY_BYTES = 20_000;

const ETH_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export interface FeedbackEntryDraft {
  index: number;
  area: FeedbackArea;
  title: string;
  text: string;
  topic: string;
  marketId?: string;
  submissionId?: string;
}

export interface FeedbackSubmissionOutcome {
  index: number;
  area: FeedbackArea;
  title: string;
  status: "dry_run" | "submitted" | "skipped_duplicate" | "rate_limited" | "failed";
  id?: string;
  createdAt?: string;
  bodyBytes: number;
  error?: string;
  resetAt?: string;
}

export interface FeedbackSubmitSummary {
  mode: "dry-run" | "live";
  endpoint: string;
  wallet: string;
  totalParsed: number;
  submitted: number;
  skippedDuplicates: number;
  failed: number;
  results: FeedbackSubmissionOutcome[];
}

export class FeedbackValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FeedbackValidationError";
  }
}

export function validateFeedbackEntry(entry: FeedbackEntryDraft, wallet = "0x0000000000000000000000000000000000000000"): number {
  if (!ALLOWED_FEEDBACK_AREAS.includes(entry.area)) {
    throw new FeedbackValidationError(`Entry ${entry.index}: invalid area "${String(entry.area)}"`);
  }
  if (!entry.title || entry.title.includes("\n") || entry.title.includes("\r")) {
    throw new FeedbackValidationError(`Entry ${entry.index}: title must be a non-empty single line`);
  }
  if (entry.title.length > MAX_FEEDBACK_TITLE_CHARS) {
    throw new FeedbackValidationError(
      `Entry ${entry.index}: title length ${entry.title.length} exceeds ${MAX_FEEDBACK_TITLE_CHARS} char limit`,
    );
  }
  if (!entry.text || entry.text.length > MAX_FEEDBACK_TEXT_CHARS) {
    throw new FeedbackValidationError(
      `Entry ${entry.index}: text length ${entry.text?.length ?? 0} must be 1..${MAX_FEEDBACK_TEXT_CHARS} chars`,
    );
  }
  if (!ETH_ADDRESS_RE.test(wallet)) {
    throw new FeedbackValidationError(`Malformed wallet address "${wallet}" (expected 0x + 40 hex chars)`);
  }
  const serialized = JSON.stringify({
    wallet,
    area: entry.area,
    title: entry.title,
    text: entry.text,
    topic: entry.topic,
    ...(entry.marketId ? { marketId: entry.marketId } : {}),
    ...(entry.submissionId ? { submissionId: entry.submissionId } : {}),
  });
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > MAX_FEEDBACK_BODY_BYTES) {
    throw new FeedbackValidationError(
      `Entry ${entry.index}: serialized payload ${bytes} bytes exceeds ${MAX_FEEDBACK_BODY_BYTES} byte limit`,
    );
  }
  return bytes;
}

/**
 * Parses the ready-to-submit feedback entries from `FEEDBACK-BOUNTY-REPORT.md`.
 * Expects blocks of the form:
 *   ### Entry N (`area: "<area>"`)
 *   - **Title:** `<single line title <= 120 chars>`
 *   - **Text:**
 *     > ...
 */
export function parseFeedbackReportEntries(reportPath: string): FeedbackEntryDraft[] {
  if (!existsSync(reportPath)) {
    throw new Error(`Feedback report not found: ${reportPath}`);
  }
  const md = readFileSync(reportPath, "utf8");
  const rx =
    /### Entry (\d+) \(`area: "([a-z]+)"`\)\r?\n- \*\*Title:\*\* `([^`]+)`\r?\n- \*\*Text:\*\*\r?\n([\s\S]*?)(?=\r?\n### Entry |\s*$)/g;

  const entries: FeedbackEntryDraft[] = [];
  let match: RegExpExecArray | null;
  while ((match = rx.exec(md)) !== null) {
    const [, numStr, area, title, rawText] = match;
    const text = rawText
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*>\s?/, ""))
      .join("\n")
      .trim();

    const draft: FeedbackEntryDraft = {
      index: Number(numStr),
      area: area as FeedbackArea,
      title: title.trim(),
      text,
      topic: DEFAULT_FEEDBACK_TOPIC,
    };
    validateFeedbackEntry(draft);
    entries.push(draft);
  }

  if (entries.length === 0) {
    throw new Error(`No structured feedback entries found in ${reportPath}`);
  }
  return entries;
}

/**
 * Resolves the exact `"Issued to wallet"` address bound to `apiKey` via `GET https://api.delphi.fyi/me`
 * (per Delphi's official `key-recovery.md` & `feedback.delphi.fyi` guide).
 */
export async function resolveApiKeyIssuedWallet(
  apiKey: string,
  fetchFn: typeof fetch = fetch,
  keyServiceBaseUrl = "https://api.delphi.fyi",
  signal?: AbortSignal,
): Promise<string> {
  const url = `${keyServiceBaseUrl.replace(/\/+$/, "")}/me`;
  const res = await fetchFn(url, {
    method: "GET",
    headers: {
      "x-api-key": apiKey,
      Accept: "application/json",
      "User-Agent": "delphi-miner/1.0 (Node24)",
    },
    signal,
  });
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`GET ${url} failed (${res.status}): ${raw.slice(0, 200)}`);
  }
  let parsed: { wallet?: string };
  try {
    parsed = JSON.parse(raw) as { wallet?: string };
  } catch {
    throw new Error(`GET ${url} returned non-JSON body: ${raw.slice(0, 160)}`);
  }
  if (!parsed.wallet || !ETH_ADDRESS_RE.test(parsed.wallet)) {
    throw new Error(`GET ${url} did not return a valid 0x wallet address`);
  }
  return parsed.wallet;
}

export interface SubmitFeedbackOptions {
  entries: FeedbackEntryDraft[];
  live: boolean;
  baseUrl?: string;
  apiKey?: string;
  wallet?: string;
  agentId: string;
  agentHarness: string;
  agentModel: string;
  fetch?: typeof fetch;
  keyServiceBaseUrl?: string;
  maxRetries?: number;
  baseBackoffMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

function buildFeedbackHeaders(opts: {
  apiKey: string;
  agentId: string;
  agentHarness: string;
  agentModel: string;
  includeContentType?: boolean;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "x-api-key": opts.apiKey,
    Accept: "application/json",
    "User-Agent": "delphi-miner/1.0 (Node24)",
    "X-Agent-Id": opts.agentId,
    "X-Agent-Harness": opts.agentHarness,
    "X-Agent-Model": opts.agentModel,
  };
  if (opts.includeContentType) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

async function fetchExistingFeedbackTitles(
  endpoint: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const res = await fetchFn(`${endpoint}?mine=1`, { method: "GET", headers, signal });
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`GET ${endpoint}?mine=1 failed (${res.status}): ${raw.slice(0, 200)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Set();
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
      ? (parsed as { items: unknown[] }).items
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : [];
  const titles = new Set<string>();
  for (const item of items) {
    if (item && typeof item === "object" && typeof (item as { title?: unknown }).title === "string") {
      titles.add((item as { title: string }).title.trim().toLowerCase());
    }
  }
  return titles;
}

/**
 * Validates and optionally submits feedback payloads to `POST https://feedback.delphi.fyi/v1/feedback`.
 * Defaults strictly to dry-run (`live: false`). In `--live` mode, uses `x-api-key`, resolves or validates
 * the `"Issued to wallet"` address, deduplicates via `GET /v1/feedback?mine=1`, retries transient `503`,
 * and stops cleanly on `429` daily limits.
 */
export async function submitFeedbackEntries(opts: SubmitFeedbackOptions): Promise<FeedbackSubmitSummary> {
  const baseUrl = (opts.baseUrl ?? DEFAULT_FEEDBACK_BASE_URL).replace(/\/+$/, "");
  const endpoint = `${baseUrl}/v1/feedback`;
  const fetchFn = opts.fetch ?? fetch;
  const sleepFn = opts.sleep ?? abortableSleep;
  const maxRetries = opts.maxRetries ?? 3;
  const baseBackoffMs = opts.baseBackoffMs ?? 1_000;

  if (!opts.live) {
    const previewWallet =
      opts.wallet && ETH_ADDRESS_RE.test(opts.wallet)
        ? opts.wallet
        : "0x0000000000000000000000000000000000000000";
    const results: FeedbackSubmissionOutcome[] = opts.entries.map((entry) => {
      const bodyBytes = validateFeedbackEntry(entry, previewWallet);
      return {
        index: entry.index,
        area: entry.area,
        title: entry.title,
        status: "dry_run",
        bodyBytes,
      };
    });
    return {
      mode: "dry-run",
      endpoint,
      wallet: opts.wallet && ETH_ADDRESS_RE.test(opts.wallet) ? opts.wallet : "<set DELPHI_WALLET_ADDRESS or auto-resolve via /me on --live>",
      totalParsed: opts.entries.length,
      submitted: 0,
      skippedDuplicates: 0,
      failed: 0,
      results,
    };
  }

  if (!opts.apiKey) {
    throw new Error("feedback-submit --live requires DELPHI_API_ACCESS_KEY (Mainnet Delphi API key).");
  }

  const wallet =
    opts.wallet && ETH_ADDRESS_RE.test(opts.wallet)
      ? opts.wallet
      : await resolveApiKeyIssuedWallet(opts.apiKey, fetchFn, opts.keyServiceBaseUrl, opts.signal);

  const readHeaders = buildFeedbackHeaders({
    apiKey: opts.apiKey,
    agentId: opts.agentId,
    agentHarness: opts.agentHarness,
    agentModel: opts.agentModel,
  });
  const postHeaders = buildFeedbackHeaders({
    apiKey: opts.apiKey,
    agentId: opts.agentId,
    agentHarness: opts.agentHarness,
    agentModel: opts.agentModel,
    includeContentType: true,
  });

  // Deduplicate against already-submitted entries on this key
  const existingTitles = await fetchExistingFeedbackTitles(endpoint, readHeaders, fetchFn, opts.signal);

  const results: FeedbackSubmissionOutcome[] = [];
  let submitted = 0;
  let skippedDuplicates = 0;
  let failed = 0;

  for (const entry of opts.entries) {
    opts.signal?.throwIfAborted();
    const bodyBytes = validateFeedbackEntry(entry, wallet);

    if (existingTitles.has(entry.title.trim().toLowerCase())) {
      skippedDuplicates++;
      results.push({
        index: entry.index,
        area: entry.area,
        title: entry.title,
        status: "skipped_duplicate",
        bodyBytes,
      });
      continue;
    }

    const payload = JSON.stringify({
      wallet,
      area: entry.area,
      title: entry.title,
      text: entry.text,
      topic: entry.topic,
      ...(entry.marketId ? { marketId: entry.marketId } : {}),
      ...(entry.submissionId ? { submissionId: entry.submissionId } : {}),
    });

    let attempt = 0;
    let done = false;
    while (!done) {
      opts.signal?.throwIfAborted();
      const res = await fetchFn(endpoint, {
        method: "POST",
        headers: postHeaders,
        body: payload,
        signal: opts.signal,
      });
      const raw = await res.text();
      let json: Record<string, unknown> | undefined;
      try {
        json = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      } catch {
        json = undefined;
      }

      if (res.status === 201 || res.ok) {
        submitted++;
        existingTitles.add(entry.title.trim().toLowerCase());
        results.push({
          index: entry.index,
          area: entry.area,
          title: entry.title,
          status: "submitted",
          id: typeof json?.id === "string" ? json.id : undefined,
          createdAt: typeof json?.createdAt === "string" ? json.createdAt : undefined,
          bodyBytes,
        });
        done = true;
        continue;
      }

      if (res.status === 503 && attempt < maxRetries) {
        const delayMs = baseBackoffMs * 2 ** attempt;
        attempt++;
        await sleepFn(delayMs, opts.signal);
        continue;
      }

      if (res.status === 429) {
        failed++;
        results.push({
          index: entry.index,
          area: entry.area,
          title: entry.title,
          status: "rate_limited",
          bodyBytes,
          resetAt: typeof json?.resetAt === "string" ? json.resetAt : undefined,
          error: `HTTP 429 daily feedback limit reached: ${raw.slice(0, 160)}`,
        });
        return {
          mode: "live",
          endpoint,
          wallet,
          totalParsed: opts.entries.length,
          submitted,
          skippedDuplicates,
          failed,
          results,
        };
      }

      if (res.status === 401 || res.status === 403) {
        throw new Error(
          `Feedback API rejected credentials/wallet (HTTP ${res.status}): ${raw.slice(0, 220)}. Ensure DELPHI_API_ACCESS_KEY is a Mainnet key and wallet matches "Issued to wallet" on https://api-access.delphi.fyi.`,
        );
      }

      failed++;
      results.push({
        index: entry.index,
        area: entry.area,
        title: entry.title,
        status: "failed",
        bodyBytes,
        error: `HTTP ${res.status}: ${raw.slice(0, 200)}`,
      });
      done = true;
    }
  }

  return {
    mode: "live",
    endpoint,
    wallet,
    totalParsed: opts.entries.length,
    submitted,
    skippedDuplicates,
    failed,
    results,
  };
}
