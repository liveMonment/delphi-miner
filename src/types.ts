import type {
  EntryState,
  EvidenceErrorCode,
  EvidenceLimits,
  EvidenceMeta,
  Submission,
  SubmissionMarket,
  SubmissionStatus,
} from "@gensyn-ai/gensyn-delphi-sdk";

/**
 * Extended OpenAPI 1.0.0 types filling the schema drift in
 * `@gensyn-ai/gensyn-delphi-sdk@2.6.2` (see FEEDBACK-BOUNTY-REPORT.md F1 & F2).
 */
export type LiveRateLimitName =
  | "call_rate"
  | "hourly"
  | "bytes_24h"
  | "failed_keys"
  | "retry_backoff";

export type LiveErrorCode =
  | EvidenceErrorCode
  | "access_pending"
  | "registration_incomplete"
  | "not_registered"
  | "not_retryable"
  | "no_delphi_account";

export type AccountTier =
  | "blocked"
  | "restricted"
  | "standard"
  | "trusted"
  | "expert"
  | "oracle";

export type RestrictedReason =
  | "low_yield"
  | "negative_reputation"
  | "thresholds_changed";

export type EntryBlockReason =
  | "closed"
  | "blocked"
  | "cap_reached"
  | "rate_limited"
  | "not_open"
  | "terms_not_accepted";

export type BountyVoidReason = "near_duplicate" | "later_information" | "admin";

export interface AccountStanding {
  tier: AccountTier;
  submissionsPerMarket: number;
  restrictedReasons: RestrictedReason[];
  yield: {
    judgedPairs: number;
    windowPairs: number;
    minPairs: number;
    value: number;
    floor: number;
  };
  reputation: {
    settledPairs: number;
    minSettled: number;
    value: number;
    floor: number;
  };
  strikes: {
    inWindow: number;
    windowSeconds: number;
    blockAt: number;
  };
}

export interface LiveSubmissionMarket extends Omit<SubmissionMarket, "bounty"> {
  refunded?: boolean;
  bounty: {
    amount: string;
    state: "held" | "paid" | "voided" | "none";
    voidReason?: BountyVoidReason;
  } | null;
}

export interface LiveSubmission extends Omit<Submission, "markets"> {
  message?: string;
  refunded?: boolean;
  requestId?: string;
  markets: LiveSubmissionMarket[];
}

export interface RetrySubmissionAck {
  id: string;
  requestId: string;
}

export interface LiveEntryState extends Omit<EntryState, "reason"> {
  reason?: EntryBlockReason | string;
  standing?: AccountStanding;
  requestId?: string;
}

export interface LiveEvidenceLimits extends EvidenceLimits {
  duplicateRefundsLeft?: number;
  duplicateRefundsResetAt?: string | null;
  standing?: AccountStanding;
}

export interface LiveMarketCard {
  address: string;
  question: string;
  delphiUrl?: string;
  category?: string;
  categoryLabel?: string;
  marketTier?: string;
  wave?: number;
  status: string;
  odds: { yes: number; no: number };
  closesAt?: string;
  evidenceCutoffAt: string;
  pots?: { judgement: string; settlement: string };
  potsRemaining?: { judgement: string; settlement: string };
  evidenceOpen?: boolean;
  listedAt?: string;
  resolutionCriteria?: string;
  dataSources: string[];
  settled?: string | null;
}

export type EvidenceSide = "YES" | "NO";

export interface InlineTextAttachment {
  filename: string;
  contentType: "text/csv" | "text/plain";
  content: string;
}

export interface EvidenceCandidate {
  marketAddress: string;
  /** Direction this evidence supports; enforced strictly 1-side-per-market by ledger. */
  side: EvidenceSide;
  /** ISO calendar date YYYY-MM-DD when the fact was true / published. */
  date: string;
  /** Concise, verifiable factual statement citing primary numbers/records and resolution relevance. */
  fact: string;
  /** Authoritative primary-source HTTPS URLs (no prediction markets/bookmakers). */
  sourceUrls: string[];
  /** Optional raw Blob attachments (must fit total <= 3 items: note + links + files). */
  files?: Blob[];
  /** Optional JSON-serializable CSV/TXT attachments converted to multipart `File` parts. */
  attachments?: InlineTextAttachment[];
  /** Optional explanation of why the primary source is authoritative. */
  sourceLabel?: string;
}

export interface ValidatedEvidence {
  marketAddress: string;
  side: EvidenceSide;
  date: string;
  formattedNote: string;
  links: string[];
  files: Blob[];
  contentHash: string;
  warnings: string[];
}

export interface LedgerSubmissionEntry {
  idempotencyKey: string;
  submissionId: string | null;
  marketAddress: string;
  side: EvidenceSide;
  contentHash: string;
  note: string;
  links: string[];
  submittedAt: string;
  updatedAt: string;
  status: SubmissionStatus | "pending_send" | "no_answer";
  code?: string | null;
  verdict?: string | null;
  reason?: string | null;
  refunded?: boolean;
  bountyAmountBaseUnits?: string | null;
  bountyState?: "held" | "paid" | "voided" | "none" | null;
  voidReason?: BountyVoidReason | null;
  zeroPayReason?: "daily_cap" | "pot_empty" | "below_minimum" | null;
  settlementUpToBaseUnits?: string | null;
  requestId?: string | null;
}

export interface MarketSideLock {
  side: EvidenceSide;
  lockedAt: string;
  firstSubmissionId: string | null;
  firstIdempotencyKey: string;
}

export interface LedgerState {
  schemaVersion: 1;
  updatedAt: string;
  marketSides: Record<string, MarketSideLock>;
  submissions: LedgerSubmissionEntry[];
}

export interface MinerConfig {
  siteUrl: string;
  apiBaseUrl: string;
  apiKey: string;
  agentId: string;
  agentHarness: string;
  agentModel: string;
  termsApproved: boolean;
  termsVersionPin?: string;
  dataDir: string;
  queueFilePath: string;
  pollIntervalMs: number;
  waitTimeoutMs: number;
  waitDefaultIntervalMs: number;
  minYesOdds: number;
  maxYesOdds: number;
  minCutoffBufferMs: number;
  maxSubmissionsPerCycle: number;
  dryRun: boolean;
  skipEmptyJudgementPot: boolean;
}

export interface CycleSummary {
  startedAt: string;
  finishedAt: string;
  totalMarketsFetched: number;
  eligibleMarkets: number;
  attempted: number;
  submitted: number;
  skipped: number;
  errors: number;
  rssMb: number;
  heapUsedMb: number;
  rateLimitedUntil?: string | null;
  lastMeta?: EvidenceMeta;
}
