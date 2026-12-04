import { randomUUID } from "node:crypto";
import { EvidenceApiError } from "@gensyn-ai/gensyn-delphi-sdk";
import { EvidenceLedger, MarketSideConflictError } from "./ledger.js";
import {
  fetchCompetitionMarkets,
  filterEligibleMarkets,
  parsePotUsdc,
  rankTargetMarkets,
} from "./markets.js";
import type { EvidenceProvider } from "./providers.js";
import {
  AccountHaltedError,
  ResilientEvidenceClient,
  abortableSleep,
} from "./resilient-client.js";
import type { CycleSummary, MinerConfig } from "./types.js";
import { EvidenceValidationError, validateEvidenceCandidate } from "./validator.js";

export type LogFn = (
  level: "info" | "warn" | "error",
  message: string,
  context?: Record<string, unknown>,
) => void;

export interface DaemonDependencies {
  config: MinerConfig;
  client: ResilientEvidenceClient;
  ledger: EvidenceLedger;
  provider: EvidenceProvider;
  marketsFetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  log?: LogFn;
}

export function defaultJsonLogger(
  level: "info" | "warn" | "error",
  message: string,
  context?: Record<string, unknown>,
): void {
  const payload = {
    ts: new Date().toISOString(),
    level,
    msg: message,
    ...(context ?? {}),
  };
  const line = JSON.stringify(payload);
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

export function getMemorySnapshotMb(): { rssMb: number; heapUsedMb: number } {
  const mem = process.memoryUsage();
  return {
    rssMb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
    heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
  };
}

/**
 * Production 24/7 autonomous evidence mining daemon for Delphi Agent Arena.
 * Enforces terms safety gate, account standing/strike circuit breaker, hourly/daily limits,
 * strict one-side-per-market lock, primary-source validation, idempotency, and <200 MB RAM.
 */
export class DelphiMinerDaemon {
  private readonly cfg: MinerConfig;
  private readonly client: ResilientEvidenceClient;
  private readonly ledger: EvidenceLedger;
  private readonly provider: EvidenceProvider;
  private readonly marketsFetch: typeof fetch;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly log: LogFn;
  private termsVerifiedThisRun = false;

  constructor(deps: DaemonDependencies) {
    this.cfg = deps.config;
    this.client = deps.client;
    this.ledger = deps.ledger;
    this.provider = deps.provider;
    this.marketsFetch = deps.marketsFetch ?? fetch;
    this.sleepFn = deps.sleep ?? abortableSleep;
    this.nowFn = deps.now ?? Date.now;
    this.log = deps.log ?? defaultJsonLogger;
  }

  emitHeartbeat(extra: Record<string, unknown> = {}): { rssMb: number; heapUsedMb: number } {
    const mem = getMemorySnapshotMb();
    const qual = this.ledger.getQualificationSnapshot();
    this.log("info", "heartbeat", {
      agentId: this.cfg.agentId,
      rssMb: mem.rssMb,
      heapUsedMb: mem.heapUsedMb,
      ramWithinBudget: mem.rssMb < 200,
      judgedValidCount: qual.judgedValidCount,
      distinctMarketsJudged: qual.distinctMarketsJudged,
      meetsPrizeMinimum: qual.meetsMinimum,
      lockedMarkets: qual.lockedMarkets,
      heldOrPaidUsdc: qual.heldOrPaidUsdc,
      ...extra,
    });
    return mem;
  }

  async runCycle(signal?: AbortSignal): Promise<CycleSummary> {
    const startedAt = new Date(this.nowFn()).toISOString();
    let totalMarketsFetched = 0;
    let eligibleMarkets = 0;
    let attempted = 0;
    let submitted = 0;
    let skipped = 0;
    let errors = 0;
    let rateLimitedUntil: string | null = null;

    signal?.throwIfAborted();

    // 1. Terms safety gate (never accepts terms without DELPHI_TERMS_APPROVED=true)
    if (!this.termsVerifiedThisRun) {
      const terms = await this.client.ensureTermsApproved({
        termsApproved: this.cfg.termsApproved,
        termsVersionPin: this.cfg.termsVersionPin,
        signal,
      });
      this.log("info", "Terms verified", { version: terms.version, acceptedAt: terms.acceptedAt });
      this.termsVerifiedThisRun = true;
    }

    // 2. Check live account limits & standing
    const { data: limits } = await this.client.getLimits(signal);
    const dailyCapLeftUsdc = parsePotUsdc(limits.dailyCapLeft);
    const tier = limits.standing?.tier ?? "standard";
    const strikes = limits.standing?.strikes;

    this.log("info", "Account limits fetched", {
      submitsLeftThisHour: limits.submitsLeftThisHour,
      submitsPerHour: limits.submitsPerHour,
      submissionsPerMarket: limits.submissionsPerMarket,
      dailyCapLeftUsdc,
      duplicateRefundsLeft: limits.duplicateRefundsLeft ?? null,
      tier,
      restrictedReasons: limits.standing?.restrictedReasons ?? [],
      strikesInWindow: strikes?.inWindow ?? null,
    });

    if (tier === "blocked") {
      throw new AccountHaltedError("blocked", "Account tier is blocked; halting daemon.");
    }
    if (strikes && strikes.blockAt > 0 && strikes.inWindow >= strikes.blockAt - 1) {
      throw new AccountHaltedError(
        "strike_circuit_breaker",
        `Strike circuit breaker tripped (${strikes.inWindow}/${strikes.blockAt}); halting to prevent account block.`,
      );
    }
    if (limits.submitsLeftThisHour <= 0) {
      rateLimitedUntil = limits.hourEndsAt;
      this.log("warn", "Hourly submit quota exhausted; pausing until hourEndsAt", {
        hourEndsAt: limits.hourEndsAt,
      });
      const mem = this.emitHeartbeat({ phase: "hourly_limit_wait", hourEndsAt: limits.hourEndsAt });
      return {
        startedAt,
        finishedAt: new Date(this.nowFn()).toISOString(),
        totalMarketsFetched: 0,
        eligibleMarkets: 0,
        attempted: 0,
        submitted: 0,
        skipped: 0,
        errors: 0,
        rssMb: mem.rssMb,
        heapUsedMb: mem.heapUsedMb,
        rateLimitedUntil,
        lastMeta: this.client.getLastMeta(),
      };
    }

    // 3. Fetch & filter live competition /markets.json
    const allMarkets = await fetchCompetitionMarkets(this.cfg.siteUrl, this.marketsFetch, signal);
    totalMarketsFetched = allMarkets.length;
    const filtered = filterEligibleMarkets(allMarkets, {
      nowMs: this.nowFn(),
      minYesOdds: this.cfg.minYesOdds,
      maxYesOdds: this.cfg.maxYesOdds,
      minCutoffBufferMs: this.cfg.minCutoffBufferMs,
      skipEmptyJudgementPot: this.cfg.skipEmptyJudgementPot,
    });
    eligibleMarkets = filtered.length;
    const ranked = rankTargetMarkets(filtered, this.nowFn());

    let remainingHourly = limits.submitsLeftThisHour;
    const maxThisCycle = Math.min(this.cfg.maxSubmissionsPerCycle, remainingHourly);

    for (const { market, judgementPotUsdc } of ranked) {
      if (submitted >= maxThisCycle) break;
      signal?.throwIfAborted();

      // Local slot check before spending API calls (still allow retrying an in-flight `no_answer` record)
      if (
        this.ledger.usedSlotsOnMarket(market.address) >= limits.submissionsPerMarket &&
        !this.ledger.hasPendingForMarket(market.address)
      ) {
        skipped++;
        continue;
      }

      // Provider lookup before hitting per-market API routes
      const candidate = await this.provider.findEvidence(market, signal);
      if (!candidate) {
        skipped++;
        continue;
      }

      attempted++;

      // Strict primary-source validation
      let validated;
      try {
        validated = validateEvidenceCandidate(candidate, this.nowFn());
      } catch (err) {
        if (err instanceof EvidenceValidationError) {
          this.log("warn", "Candidate rejected by primary-source validator", {
            marketAddress: market.address,
            field: err.field,
            reason: err.message,
          });
          skipped++;
          continue;
        }
        throw err;
      }

      // Strict one-side-per-market lock check
      try {
        this.ledger.assertSideAllowed(market.address, validated.side);
      } catch (err) {
        if (err instanceof MarketSideConflictError) {
          this.log("warn", "Blocked opposing-side submission via one-side-per-market lock", {
            marketAddress: market.address,
            lockedSide: err.lockedSide,
            attemptedSide: err.attemptedSide,
          });
          skipped++;
          continue;
        }
        throw err;
      }

      // Sync account's existing submissions on this market to avoid duplicating sibling agents
      const { data: existingList } = await this.client.listSubmissions(
        { market: market.address, limit: 20 },
        signal,
      );
      this.ledger.syncRemoteSubmissions(existingList.items, market.address);

      if (this.ledger.hasContentHash(validated.contentHash)) {
        this.log("info", "Skipping duplicate content hash already in ledger", {
          marketAddress: market.address,
          contentHash: validated.contentHash.slice(0, 12),
        });
        skipped++;
        continue;
      }

      // Check authoritative entry-state on server
      const { data: entryState } = await this.client.getEntryState(market.address, signal);
      if (!entryState.canSubmit) {
        this.log("info", "Market entry-state blocked submission", {
          marketAddress: market.address,
          reason: entryState.reason ?? "cannot_submit",
          remainingOnMarket: entryState.remainingOnMarket,
        });
        if (entryState.reason === "rate_limited") {
          rateLimitedUntil = entryState.rateLimit.resetAt;
          break;
        }
        skipped++;
        continue;
      }
      if (this.cfg.skipEmptyJudgementPot && parsePotUsdc(entryState.judgementPotRemainingBaseUnits) <= 0) {
        this.log("info", "Skipping market with empty live judgement pot", {
          marketAddress: market.address,
        });
        skipped++;
        continue;
      }

      if (this.cfg.dryRun) {
        this.log("info", "DRY RUN: validated candidate ready for submission", {
          marketAddress: market.address,
          side: validated.side,
          judgementPotUsdc,
          notePreview: validated.formattedNote.slice(0, 160),
          links: validated.links,
        });
        skipped++;
        continue;
      }

      const pendingKey = this.ledger.findPendingIdempotencyKey(validated.contentHash);
      if (!pendingKey && this.ledger.usedSlotsOnMarket(market.address) >= limits.submissionsPerMarket) {
        skipped++;
        continue;
      }

      const idempotencyKey = pendingKey ?? randomUUID();
      this.ledger.recordSubmissionAttempt(validated, idempotencyKey);

      let submitRes;
      try {
        submitRes = await this.client.submitEvidence(
          {
            note: validated.formattedNote,
            links: validated.links,
            files: validated.files.length > 0 ? validated.files : undefined,
            marketAddress: market.address,
            idempotencyKey,
          },
          signal,
        );

        this.ledger.recordSubmissionResult(idempotencyKey, submitRes.data, submitRes.meta.requestId);
        submitted++;
        remainingHourly = Math.max(0, remainingHourly - 1);

        this.log("info", "Evidence submitted", {
          submissionId: submitRes.data.id,
          marketAddress: market.address,
          side: validated.side,
          status: submitRes.data.status,
          requestId: submitRes.meta.requestId,
        });
      } catch (err) {
        errors++;
        if (err instanceof EvidenceApiError) {
          // Server refused before storing — roll back local tentative lock/record
          this.ledger.rollbackApiRefusal(idempotencyKey, err.code);
          this.log("warn", "Evidence submission rejected by API", {
            marketAddress: market.address,
            status: err.status,
            code: err.code,
            limit: err.limit,
            field: err.field,
            retryAfterSeconds: err.retryAfterSeconds,
            requestId: err.requestId,
          });
          if (err.code === "rate_limited" && (err.limit === "hourly" || err.limit === "bytes_24h")) {
            const resetMs = this.nowFn() + (err.retryAfterSeconds ?? 300) * 1000;
            rateLimitedUntil = new Date(resetMs).toISOString();
            break;
          }
          if (err.code === "unauthorized" || err.code === "forbidden") {
            throw err;
          }
          continue;
        }
        // Network/timeout ambiguity: keep idempotencyKey in ledger as no_answer for safe retry!
        this.ledger.markNoAnswer(idempotencyKey, err instanceof Error ? err.message : String(err));
        this.log("error", "Submission had no definitive API answer; idempotencyKey preserved", {
          marketAddress: market.address,
          idempotencyKey,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      // Poll verdict in an isolated try/catch so post-submit poll errors/timeouts NEVER roll back
      // the committed submission or unlock marketSides (later reconciled by syncRemoteSubmissions).
      if (submitRes.data.status === "queued" || submitRes.data.status === "judging") {
        try {
          const finalRes = await this.client.pollSubmissionUntilTerminal(submitRes.data.id, {
            timeoutMs: this.cfg.waitTimeoutMs,
            defaultIntervalMs: this.cfg.waitDefaultIntervalMs,
            signal,
          });
          const updated = this.ledger.recordSubmissionResult(
            idempotencyKey,
            finalRes.data,
            finalRes.meta.requestId,
          );
          this.log("info", "Submission reached terminal verdict", {
            submissionId: finalRes.data.id,
            marketAddress: market.address,
            status: finalRes.data.status,
            verdict: updated?.verdict ?? null,
            bountyAmountBaseUnits: updated?.bountyAmountBaseUnits ?? null,
            bountyState: updated?.bountyState ?? null,
            zeroPayReason: updated?.zeroPayReason ?? null,
            refunded: updated?.refunded ?? false,
          });
        } catch (pollErr) {
          errors++;
          this.log(
            "warn",
            "Post-submit verdict polling failed; preserving committed submission and side lock",
            {
              submissionId: submitRes.data.id,
              marketAddress: market.address,
              code: pollErr instanceof EvidenceApiError ? pollErr.code : undefined,
              requestId: pollErr instanceof EvidenceApiError ? pollErr.requestId : undefined,
              error: pollErr instanceof Error ? pollErr.message : String(pollErr),
            },
          );
        }
      }
    }

    const mem = this.emitHeartbeat({
      phase: "cycle_complete",
      eligibleMarkets,
      attempted,
      submitted,
      skipped,
      errors,
    });

    return {
      startedAt,
      finishedAt: new Date(this.nowFn()).toISOString(),
      totalMarketsFetched,
      eligibleMarkets,
      attempted,
      submitted,
      skipped,
      errors,
      rssMb: mem.rssMb,
      heapUsedMb: mem.heapUsedMb,
      rateLimitedUntil,
      lastMeta: this.client.getLastMeta(),
    };
  }

  /**
   * Runs continuous 24/7 mining cycles until `signal` is aborted (graceful shutdown).
   */
  async runForever(signal: AbortSignal): Promise<void> {
    this.log("info", "Starting DelphiMinerDaemon 24/7 loop", {
      pollIntervalMs: this.cfg.pollIntervalMs,
      dryRun: this.cfg.dryRun,
    });

    while (!signal.aborted) {
      let nextSleepMs = this.cfg.pollIntervalMs;
      try {
        const summary = await this.runCycle(signal);
        if (summary.rateLimitedUntil) {
          const waitUntilMs = Date.parse(summary.rateLimitedUntil) - this.nowFn() + 5_000;
          if (Number.isFinite(waitUntilMs) && waitUntilMs > nextSleepMs) {
            nextSleepMs = Math.min(waitUntilMs, 65 * 60_000);
          }
        }
      } catch (err) {
        if (signal.aborted) break;
        if (err instanceof AccountHaltedError) {
          this.log("error", "Daemon halted by account safety gate", {
            code: err.code,
            message: err.message,
          });
          throw err;
        }
        if (err instanceof EvidenceApiError && err.code === "access_pending") {
          this.log("warn", "Access pending DoraHacks sync; retrying in 120s", {
            requestId: err.requestId,
          });
          nextSleepMs = 120_000;
        } else {
          this.log("error", "Cycle error; backing off before next cycle", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      try {
        await this.sleepFn(nextSleepMs, signal);
      } catch {
        break;
      }
    }

    this.emitHeartbeat({ phase: "shutdown_complete" });
  }
}
