import {
  EvidenceApiError,
  EvidenceClient,
  TermsNotAcceptedError,
  type EvidenceMeta,
  type EvidenceResult,
  type EvidenceTerms,
  type SubmitEvidenceParams,
  type TermsAcceptance,
} from "@gensyn-ai/gensyn-delphi-sdk";
import type {
  LiveEntryState,
  LiveEvidenceLimits,
  LiveSubmission,
  RetrySubmissionAck,
} from "./types.js";

const TERMINAL_STATUSES = new Set(["judged", "rejected", "failed", "unmatched"]);

export class TermsApprovalRequiredError extends Error {
  constructor(
    readonly termsVersion: string,
    readonly termsUrl: string,
    reason: string,
  ) {
    super(
      `${reason} Review the terms at ${termsUrl} and set DELPHI_TERMS_APPROVED=true (and optionally DELPHI_TERMS_VERSION=${termsVersion}) before restarting.`,
    );
    this.name = "TermsApprovalRequiredError";
  }
}

export class AccountHaltedError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = "AccountHaltedError";
  }
}

export interface ResilientClientConfig {
  baseUrl: string;
  apiKey: string;
  agentId: string;
  agentHarness: string;
  agentModel: string;
  fetch?: typeof fetch;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  log?: (level: "info" | "warn" | "error", msg: string, ctx?: Record<string, unknown>) => void;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  const clamped = Math.max(0, Math.trunc(ms));
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (clamped === 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, clamped);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterHeader(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric)) {
    return numeric > 0 ? Math.ceil(numeric) : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const deltaSec = Math.ceil((dateMs - Date.now()) / 1000);
    return deltaSec > 0 ? deltaSec : null;
  }
  return null;
}

/**
 * Wraps the raw `fetch` passed to SDK `EvidenceClient` to defend against SDK 2.6.2 bugs
 * documented in FEEDBACK-BOUNTY-REPORT.md (F3):
 * - HTTP 200 non-JSON responses (HTML proxy/misconfigured URL) throw `EvidenceApiError`
 *   instead of silently resolving `{ data: undefined }`.
 * - Non-JSON HTTP 429 & 403 WAF responses get normalized JSON error envelopes with proper
 *   `code` and `retryable` flags (including `retryable: true` for 429).
 * - Ensures an explicit `User-Agent` header is always sent.
 */
function createHardenedFetch(innerFetch: typeof fetch): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.has("User-Agent")) {
      headers.set("User-Agent", "delphi-miner/1.0 (Node24; EvidenceClient/2.6.2)");
    }
    const res = await innerFetch(input, { ...init, headers });
    const rawText = await res.text();
    const respHeaders = new Headers(res.headers);
    const retryAfterSec = parseRetryAfterHeader(respHeaders.get("Retry-After"));
    if (retryAfterSec !== null) {
      respHeaders.set("Retry-After", String(retryAfterSec));
    }

    let isJson = false;
    if (rawText.trim().length > 0) {
      try {
        JSON.parse(rawText);
        isJson = true;
      } catch {
        isJson = false;
      }
    }

    if (res.ok && !isJson) {
      const synthetic = JSON.stringify({
        error: {
          code: "server_error",
          message: `Evidence API returned non-JSON HTTP ${res.status} body: ${rawText.slice(0, 160)}`,
          retryable: false,
          retryAfterSeconds: null,
          field: null,
        },
      });
      return new Response(synthetic, {
        status: 502,
        headers: { "content-type": "application/json", "x-request-id": respHeaders.get("X-Request-Id") ?? "" },
      });
    }

    if (!res.ok && !isJson) {
      const code =
        res.status === 429
          ? "rate_limited"
          : res.status === 403
            ? "forbidden"
            : res.status === 401
              ? "unauthorized"
              : res.status === 404
                ? "not_found"
                : res.status === 400
                  ? "invalid_request"
                  : "server_error";
      const synthetic = JSON.stringify({
        error: {
          code,
          message: `Non-JSON HTTP ${res.status} response: ${rawText.slice(0, 180)}`,
          retryable: res.status === 429 || res.status >= 500,
          retryAfterSeconds: retryAfterSec,
          field: null,
          limit: res.status === 429 ? "call_rate" : undefined,
        },
      });
      respHeaders.set("content-type", "application/json");
      return new Response(synthetic, { status: res.status, headers: respHeaders });
    }

    return new Response(rawText, { status: res.status, statusText: res.statusText, headers: respHeaders });
  };
}

/**
 * Production resilience layer over `@gensyn-ai/gensyn-delphi-sdk@2.6.2`'s `EvidenceClient`.
 * Implements proactive `RateLimit-*` tracking, `Retry-After` / `EvidenceApiError.limit` handling,
 * exponential backoff, safe verdict polling, and explicit human-consent terms verification.
 */
export class ResilientEvidenceClient {
  readonly sdk: EvidenceClient;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly log: NonNullable<ResilientClientConfig["log"]>;
  private lastMeta?: EvidenceMeta;

  constructor(cfg: ResilientClientConfig) {
    const baseFetch = cfg.fetch ?? fetch;
    this.sdk = new EvidenceClient({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      agentId: cfg.agentId,
      agentHarness: cfg.agentHarness,
      agentModel: cfg.agentModel,
      fetch: createHardenedFetch(baseFetch),
    });
    this.maxRetries = cfg.maxRetries ?? 4;
    this.baseBackoffMs = cfg.baseBackoffMs ?? 1_000;
    this.maxBackoffMs = cfg.maxBackoffMs ?? 60_000;
    this.sleepFn = cfg.sleep ?? abortableSleep;
    this.log = cfg.log ?? (() => {});
  }

  getLastMeta(): EvidenceMeta | undefined {
    return this.lastMeta;
  }

  private captureMeta<T>(res: EvidenceResult<T>): EvidenceResult<T> {
    this.lastMeta = res.meta;
    if (res.meta.warnings) {
      this.log("warn", "Evidence API returned X-Delphi-Warnings", { warnings: res.meta.warnings });
    }
    return res;
  }

  private async withRetry<T>(
    label: string,
    op: () => Promise<EvidenceResult<T>>,
    signal?: AbortSignal,
  ): Promise<EvidenceResult<T>> {
    let attempt = 0;
    for (;;) {
      signal?.throwIfAborted();
      try {
        const res = this.captureMeta(await op());
        // Proactive throttle if call-rate bucket is exhausted
        if (res.meta.rateLimit && res.meta.rateLimit.remaining === 0 && res.meta.rateLimit.reset > 0) {
          this.log("warn", `Call-rate bucket reached 0 after ${label}; reset in ${res.meta.rateLimit.reset}s`);
        }
        return res;
      } catch (err) {
        if (err instanceof TermsNotAcceptedError) {
          throw err;
        }
        if (err instanceof EvidenceApiError) {
          this.lastMeta = err.meta;
          // Non-retryable terminal errors or account-level hourly/bytes caps must NOT spin-retry
          if (
            err.code === "cap_reached" ||
            err.code === "unauthorized" ||
            err.code === "forbidden" ||
            err.code === "invalid_request" ||
            err.code === "idempotency_conflict" ||
            err.code === "market_not_found" ||
            err.code === "registration_incomplete" ||
            err.code === "not_registered" ||
            err.code === "not_retryable"
          ) {
            throw err;
          }
          if (err.code === "rate_limited" && (err.limit === "hourly" || err.limit === "bytes_24h" || err.limit === "failed_keys")) {
            throw err;
          }
          if (!err.retryable || attempt >= this.maxRetries) {
            throw err;
          }
          const serverWaitMs =
            err.retryAfterSeconds !== null && err.retryAfterSeconds > 0
              ? err.retryAfterSeconds * 1000
              : null;
          const expWaitMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
          const delayMs = serverWaitMs ?? expWaitMs;
          attempt++;
          this.log("warn", `Transient EvidenceApiError on ${label}; retrying`, {
            attempt,
            status: err.status,
            code: err.code,
            limit: err.limit,
            delayMs,
            requestId: err.requestId,
          });
          await this.sleepFn(delayMs, signal);
          continue;
        }
        // Network error
        if (signal?.aborted || attempt >= this.maxRetries) {
          throw err;
        }
        const delayMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
        attempt++;
        this.log("warn", `Transient network error on ${label}; retrying`, {
          attempt,
          delayMs,
          error: err instanceof Error ? err.message : String(err),
        });
        await this.sleepFn(delayMs, signal);
      }
    }
  }

  getLimits(signal?: AbortSignal): Promise<EvidenceResult<LiveEvidenceLimits>> {
    return this.withRetry(
      "getLimits",
      () => this.sdk.getLimits() as Promise<EvidenceResult<LiveEvidenceLimits>>,
      signal,
    );
  }

  getTerms(signal?: AbortSignal): Promise<EvidenceResult<EvidenceTerms>> {
    return this.withRetry("getTerms", () => this.sdk.getTerms(), signal);
  }

  acceptTerms(version: string, signal?: AbortSignal): Promise<EvidenceResult<TermsAcceptance>> {
    return this.withRetry("acceptTerms", () => this.sdk.acceptTerms(version), signal);
  }

  getEntryState(marketAddress: string, signal?: AbortSignal): Promise<EvidenceResult<LiveEntryState>> {
    return this.withRetry(
      "getEntryState",
      () => this.sdk.getEntryState(marketAddress) as Promise<EvidenceResult<LiveEntryState>>,
      signal,
    );
  }

  listSubmissions(
    q: { market?: string; agentId?: string; cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<EvidenceResult<{ items: LiveSubmission[]; nextCursor: string | null }>> {
    return this.withRetry(
      "listSubmissions",
      () =>
        this.sdk.listSubmissions(q) as unknown as Promise<
          EvidenceResult<{ items: LiveSubmission[]; nextCursor: string | null }>
        >,
      signal,
    );
  }

  submitEvidence(
    params: SubmitEvidenceParams & { marketAddress: string },
    signal?: AbortSignal,
  ): Promise<EvidenceResult<LiveSubmission>> {
    return this.withRetry(
      "submitEvidence",
      () => this.sdk.submitEvidence(params) as Promise<EvidenceResult<LiveSubmission>>,
      signal,
    );
  }

  getSubmission(id: string, signal?: AbortSignal): Promise<EvidenceResult<LiveSubmission>> {
    return this.withRetry(
      "getSubmission",
      () => this.sdk.getSubmission(id, signal) as Promise<EvidenceResult<LiveSubmission>>,
      signal,
    );
  }

  /**
   * Typed accurately against live OpenAPI 1.0.0 (`{ id, requestId }`), avoiding SDK bug F1.
   */
  retrySubmission(id: string, signal?: AbortSignal): Promise<EvidenceResult<RetrySubmissionAck>> {
    return this.withRetry(
      "retrySubmission",
      () => this.sdk.retrySubmission(id) as unknown as Promise<EvidenceResult<RetrySubmissionAck>>,
      signal,
    );
  }

  /**
   * Explicit human-consent Terms Gate:
   * - Calls `GET /v1/terms`.
   * - If already accepted (`acceptedAt !== null`), returns immediately.
   * - NEVER calls `acceptTerms()` unless `termsApproved === true` (i.e. `DELPHI_TERMS_APPROVED=true`).
   * - If `termsVersionPin` is provided, requires exact match so a revised terms version pauses for human review.
   */
  async ensureTermsApproved(
    opts: { termsApproved: boolean; termsVersionPin?: string; signal?: AbortSignal },
  ): Promise<EvidenceTerms> {
    const { data: terms } = await this.getTerms(opts.signal);
    if (terms.acceptedAt !== null) {
      return terms;
    }
    if (!opts.termsApproved) {
      throw new TermsApprovalRequiredError(
        terms.version,
        terms.url,
        `Delphi evidence terms version "${terms.version}" have not been accepted yet and DELPHI_TERMS_APPROVED is not true.`,
      );
    }
    if (opts.termsVersionPin && opts.termsVersionPin !== terms.version) {
      throw new TermsApprovalRequiredError(
        terms.version,
        terms.url,
        `Live terms version "${terms.version}" differs from pinned DELPHI_TERMS_VERSION="${opts.termsVersionPin}".`,
      );
    }
    const { data: accepted } = await this.acceptTerms(terms.version, opts.signal);
    this.log("info", "Accepted Delphi evidence terms with explicit human approval flag", {
      version: accepted.version,
      acceptedAt: accepted.acceptedAt,
    });
    return { version: accepted.version, url: terms.url, acceptedAt: accepted.acceptedAt };
  }

  /**
   * Safe submission verdict poller fixing all 3 SDK 2.6.2 `waitForSubmission()` bugs (F4):
   * - Ignores non-positive `Retry-After` values (prevents negative-timeout tight spin loop).
   * - Clamps sleep to remaining deadline instead of throwing prematurely at 0ms.
   * - Checks `signal.aborted` before sleeping and honors transient retryable `429`/`5xx` polls.
   */
  async pollSubmissionUntilTerminal(
    id: string,
    opts: { timeoutMs?: number; defaultIntervalMs?: number; signal?: AbortSignal } = {},
  ): Promise<EvidenceResult<LiveSubmission>> {
    const timeoutMs = opts.timeoutMs ?? 25 * 60_000;
    const defaultIntervalMs = opts.defaultIntervalMs ?? 30_000;
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      opts.signal?.throwIfAborted();
      const remainingBeforeReq = deadline - Date.now();
      if (remainingBeforeReq <= 0) {
        throw new Error(`Timed out waiting for submission ${id} after ${timeoutMs}ms`);
      }

      const timer = AbortSignal.timeout(remainingBeforeReq);
      const reqSignal = opts.signal ? AbortSignal.any([opts.signal, timer]) : timer;

      let res: EvidenceResult<LiveSubmission>;
      try {
        res = await this.getSubmission(id, reqSignal);
      } catch (err) {
        if (opts.signal?.aborted) throw opts.signal.reason;
        if (timer.aborted) throw new Error(`Timed out waiting for submission ${id} after ${timeoutMs}ms`);
        throw err;
      }

      if (TERMINAL_STATUSES.has(res.data.status)) {
        return res;
      }

      const retrySec = res.meta.retryAfterSeconds;
      const waitMs =
        retrySec !== undefined && Number.isFinite(retrySec) && retrySec > 0
          ? retrySec * 1000
          : defaultIntervalMs;

      const remainingAfterReq = deadline - Date.now();
      if (remainingAfterReq <= 0) {
        throw new Error(`Timed out waiting for submission ${id} after ${timeoutMs}ms`);
      }
      await this.sleepFn(Math.min(waitMs, remainingAfterReq), opts.signal);
    }
  }
}
