import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type {
  EvidenceSide,
  LedgerState,
  LedgerSubmissionEntry,
  LiveSubmission,
  MarketSideLock,
  ValidatedEvidence,
} from "./types.js";
import { computeEvidenceHash } from "./validator.js";

export class MarketSideConflictError extends Error {
  constructor(
    readonly marketAddress: string,
    readonly lockedSide: EvidenceSide,
    readonly attemptedSide: EvidenceSide,
  ) {
    super(
      `One-side-per-market lock violation on ${marketAddress}: already locked to ${lockedSide}, refusing opposing ${attemptedSide} submission`,
    );
    this.name = "MarketSideConflictError";
  }
}

export interface QualificationSnapshot {
  judgedValidCount: number;
  distinctMarketsJudged: number;
  meetsMinimum: boolean;
  totalSubmitted: number;
  lockedMarkets: number;
  heldOrPaidUsdc: number;
  voidedUsdc: number;
}

function emptyState(): LedgerState {
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    marketSides: {},
    submissions: [],
  };
}

/**
 * Persistent JSON ledger with atomic write-and-rename plus an append-only
 * `events.jsonl` log. Enforces:
 * 1. Strict one-side-per-market lock (never cancel our own settlement score).
 * 2. Content-hash deduplication across restarts and remote `listSubmissions` sync.
 * 3. Idempotency-Key persistence for safe timeout recovery.
 * 4. Per-market submission slot accounting (including duplicate refunds).
 */
export class EvidenceLedger {
  private readonly ledgerPath: string;
  private readonly eventsPath: string;
  private state: LedgerState;

  constructor(private readonly dataDir: string) {
    mkdirSync(this.dataDir, { recursive: true });
    this.ledgerPath = path.join(this.dataDir, "ledger.json");
    this.eventsPath = path.join(this.dataDir, "events.jsonl");
    this.state = this.load();
  }

  private load(): LedgerState {
    if (!existsSync(this.ledgerPath)) {
      return emptyState();
    }
    const raw = readFileSync(this.ledgerPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LedgerState>;
    return {
      schemaVersion: 1,
      updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      marketSides: parsed.marketSides ?? {},
      submissions: Array.isArray(parsed.submissions) ? parsed.submissions : [],
    };
  }

  private persist(): void {
    this.state.updatedAt = new Date().toISOString();
    const tmpPath = `${this.ledgerPath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(this.state, null, 2) + "\n", "utf8");
    renameSync(tmpPath, this.ledgerPath);
  }

  private logEvent(event: Record<string, unknown>): void {
    const line = JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n";
    appendFileSync(this.eventsPath, line, "utf8");
  }

  getLockedSide(marketAddress: string): MarketSideLock | undefined {
    return this.state.marketSides[marketAddress.toLowerCase()];
  }

  /**
   * Throws `MarketSideConflictError` if this market is already locked to the opposite side.
   */
  assertSideAllowed(marketAddress: string, side: EvidenceSide): void {
    const existing = this.getLockedSide(marketAddress);
    if (existing && existing.side !== side) {
      throw new MarketSideConflictError(marketAddress, existing.side, side);
    }
  }

  hasContentHash(contentHash: string): boolean {
    return this.state.submissions.some(
      (s) =>
        s.contentHash === contentHash &&
        s.status !== "failed" &&
        s.status !== "no_answer" &&
        s.status !== "pending_send",
    );
  }

  hasPendingForMarket(marketAddress: string): boolean {
    const key = marketAddress.toLowerCase();
    return this.state.submissions.some(
      (s) =>
        s.marketAddress.toLowerCase() === key &&
        (s.status === "no_answer" || s.status === "pending_send"),
    );
  }

  /**
   * Counts slots currently consumed on a market (refunded duplicates give back their slot).
   */
  usedSlotsOnMarket(marketAddress: string): number {
    const key = marketAddress.toLowerCase();
    return this.state.submissions.filter((s) => {
      if (s.marketAddress.toLowerCase() !== key) return false;
      if (s.refunded === true) return false;
      return s.status !== "failed";
    }).length;
  }

  /**
   * Finds an existing `no_answer` record for the same content hash so retries reuse its
   * exact `Idempotency-Key`.
   */
  findPendingIdempotencyKey(contentHash: string): string | undefined {
    return this.state.submissions.find(
      (s) => s.contentHash === contentHash && (s.status === "no_answer" || s.status === "pending_send"),
    )?.idempotencyKey;
  }

  /**
   * Locks the market's direction and records an intent before sending `POST /v1/submissions`.
   */
  recordSubmissionAttempt(evidence: ValidatedEvidence, idempotencyKey: string): LedgerSubmissionEntry {
    const key = evidence.marketAddress.toLowerCase();
    this.assertSideAllowed(key, evidence.side);

    const existing = this.state.submissions.find((s) => s.idempotencyKey === idempotencyKey);
    if (existing) {
      existing.status = "pending_send";
      existing.updatedAt = new Date().toISOString();
      this.persist();
      this.logEvent({
        event: "submission_retry_attempt",
        marketAddress: key,
        side: evidence.side,
        idempotencyKey,
        contentHash: evidence.contentHash,
      });
      return existing;
    }

    const now = new Date().toISOString();
    const entry: LedgerSubmissionEntry = {
      idempotencyKey,
      submissionId: null,
      marketAddress: key,
      side: evidence.side,
      contentHash: evidence.contentHash,
      note: evidence.formattedNote,
      links: evidence.links,
      submittedAt: now,
      updatedAt: now,
      status: "pending_send",
    };

    if (!this.state.marketSides[key]) {
      this.state.marketSides[key] = {
        side: evidence.side,
        lockedAt: now,
        firstSubmissionId: null,
        firstIdempotencyKey: idempotencyKey,
      };
    }

    this.state.submissions.push(entry);
    this.persist();
    this.logEvent({
      event: "submission_attempt",
      marketAddress: key,
      side: evidence.side,
      idempotencyKey,
      contentHash: evidence.contentHash,
    });
    return entry;
  }

  /**
   * Called when `POST /v1/submissions` fails with a typed API error (nothing saved on server).
   * Releases the temporary record and unlocks the market side if no other submission exists.
   */
  rollbackApiRefusal(idempotencyKey: string, errorCode: string): void {
    const idx = this.state.submissions.findIndex((s) => s.idempotencyKey === idempotencyKey);
    if (idx < 0) return;
    const removed = this.state.submissions[idx];
    this.state.submissions.splice(idx, 1);

    const key = removed.marketAddress.toLowerCase();
    const stillHasMarketSubs = this.state.submissions.some((s) => s.marketAddress.toLowerCase() === key);
    if (!stillHasMarketSubs && this.state.marketSides[key]?.firstIdempotencyKey === idempotencyKey) {
      delete this.state.marketSides[key];
    }

    this.persist();
    this.logEvent({
      event: "submission_refused_rollback",
      marketAddress: key,
      idempotencyKey,
      errorCode,
    });
  }

  markNoAnswer(idempotencyKey: string, reason: string): void {
    const entry = this.state.submissions.find((s) => s.idempotencyKey === idempotencyKey);
    if (!entry) return;
    entry.status = "no_answer";
    entry.reason = reason;
    entry.updatedAt = new Date().toISOString();
    this.persist();
    this.logEvent({
      event: "submission_no_answer",
      marketAddress: entry.marketAddress,
      idempotencyKey,
      reason,
    });
  }

  recordSubmissionResult(
    idempotencyKey: string,
    submission: LiveSubmission,
    requestId?: string,
  ): LedgerSubmissionEntry | undefined {
    const entry =
      this.state.submissions.find((s) => s.idempotencyKey === idempotencyKey) ??
      this.state.submissions.find((s) => s.submissionId === submission.id);
    if (!entry) return undefined;

    const marketRow =
      submission.markets.find(
        (m) => m.marketAddress.toLowerCase() === entry.marketAddress.toLowerCase(),
      ) ?? submission.markets[0];

    entry.submissionId = submission.id;
    entry.status = submission.status;
    entry.code = submission.code ?? null;
    entry.verdict = marketRow?.verdict ?? null;
    entry.reason = marketRow?.reason ?? submission.message ?? null;
    entry.refunded = marketRow?.refunded ?? submission.refunded ?? false;
    entry.bountyAmountBaseUnits = marketRow?.bounty?.amount ?? null;
    entry.bountyState = marketRow?.bounty?.state ?? null;
    entry.voidReason = marketRow?.bounty?.voidReason ?? null;
    entry.zeroPayReason = marketRow?.zeroPayReason ?? null;
    entry.settlementUpToBaseUnits = marketRow?.settlementUpTo ?? null;
    entry.requestId = requestId ?? submission.requestId ?? entry.requestId ?? null;
    entry.updatedAt = new Date().toISOString();

    const lock = this.state.marketSides[entry.marketAddress.toLowerCase()];
    if (lock && !lock.firstSubmissionId) {
      lock.firstSubmissionId = submission.id;
    }

    this.persist();
    this.logEvent({
      event: "submission_updated",
      submissionId: submission.id,
      marketAddress: entry.marketAddress,
      status: entry.status,
      verdict: entry.verdict,
      bountyAmountBaseUnits: entry.bountyAmountBaseUnits,
      bountyState: entry.bountyState,
      refunded: entry.refunded,
      requestId: entry.requestId,
    });
    return entry;
  }

  /**
   * Imports previously submitted items returned by `GET /v1/submissions` so sibling agents
   * or fresh restarts never duplicate content already on the account.
   */
  syncRemoteSubmissions(remoteItems: LiveSubmission[], fallbackMarketAddress?: string): number {
    let imported = 0;
    for (const item of remoteItems) {
      const marketAddr = (
        item.markets[0]?.marketAddress ??
        fallbackMarketAddress ??
        ""
      ).toLowerCase();
      if (!marketAddr) continue;

      const existing = this.state.submissions.find((s) => s.submissionId === item.id);
      if (existing) {
        this.recordSubmissionResult(existing.idempotencyKey, item);
        continue;
      }

      const note = item.note ?? "";
      const links = item.links ?? [];
      const contentHash = computeEvidenceHash(marketAddr, note, links);

      // Reconcile an earlier local `no_answer`/`pending_send` entry if the server actually accepted it
      const pendingMatch = this.state.submissions.find(
        (s) =>
          s.submissionId === null &&
          s.contentHash === contentHash &&
          (s.status === "no_answer" || s.status === "pending_send"),
      );
      if (pendingMatch) {
        this.recordSubmissionResult(pendingMatch.idempotencyKey, item);
        continue;
      }
      const marketRow = item.markets[0];
      const now = new Date().toISOString();

      this.state.submissions.push({
        idempotencyKey: `remote-${item.id}`,
        submissionId: item.id,
        marketAddress: marketAddr,
        side: this.state.marketSides[marketAddr]?.side ?? "YES",
        contentHash,
        note,
        links,
        submittedAt: item.createdAt ?? now,
        updatedAt: now,
        status: item.status,
        code: item.code ?? null,
        verdict: marketRow?.verdict ?? null,
        reason: marketRow?.reason ?? item.message ?? null,
        refunded: marketRow?.refunded ?? item.refunded ?? false,
        bountyAmountBaseUnits: marketRow?.bounty?.amount ?? null,
        bountyState: marketRow?.bounty?.state ?? null,
        voidReason: marketRow?.bounty?.voidReason ?? null,
        zeroPayReason: marketRow?.zeroPayReason ?? null,
        settlementUpToBaseUnits: marketRow?.settlementUpTo ?? null,
        requestId: item.requestId ?? null,
      });
      imported++;
    }
    if (imported > 0) {
      this.persist();
    }
    return imported;
  }

  getQualificationSnapshot(): QualificationSnapshot {
    const judgedValid = this.state.submissions.filter(
      (s) => s.status === "judged" && (s.verdict ?? "").toLowerCase() !== "manipulation",
    );
    const distinctMarkets = new Set(judgedValid.map((s) => s.marketAddress.toLowerCase()));
    let heldOrPaidBase = 0n;
    let voidedBase = 0n;
    for (const s of this.state.submissions) {
      if (!s.bountyAmountBaseUnits) continue;
      try {
        const amt = BigInt(s.bountyAmountBaseUnits);
        if (s.bountyState === "held" || s.bountyState === "paid") heldOrPaidBase += amt;
        if (s.bountyState === "voided") voidedBase += amt;
      } catch {
        // ignore malformed numeric string
      }
    }
    return {
      judgedValidCount: judgedValid.length,
      distinctMarketsJudged: distinctMarkets.size,
      meetsMinimum: judgedValid.length >= 10 && distinctMarkets.size >= 3,
      totalSubmitted: this.state.submissions.length,
      lockedMarkets: Object.keys(this.state.marketSides).length,
      heldOrPaidUsdc: Number(heldOrPaidBase) / 1_000_000,
      voidedUsdc: Number(voidedBase) / 1_000_000,
    };
  }

  getState(): Readonly<LedgerState> {
    return this.state;
  }
}
