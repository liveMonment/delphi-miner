import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { DelphiMinerDaemon, type LogFn } from "./daemon.js";
import { EvidenceLedger, MarketSideConflictError } from "./ledger.js";
import {
  fetchCompetitionMarkets,
  filterEligibleMarkets,
  parsePotUsdc,
} from "./markets.js";
import type { EvidenceProvider } from "./providers.js";
import { ResilientEvidenceClient } from "./resilient-client.js";
import type {
  CycleSummary,
  EvidenceCandidate,
  EvidenceSide,
  LiveMarketCard,
  MinerConfig,
  ValidatedEvidence,
} from "./types.js";
import { EvidenceValidationError, validateEvidenceCandidate } from "./validator.js";

export interface QueueItemValidationResult {
  index: number;
  marketAddress: string;
  side: string;
  date: string;
  valid: boolean;
  formattedNote?: string;
  links?: string[];
  attachmentCount?: number;
  attachmentNames?: string[];
  contentHash?: string;
  warnings: string[];
  errors: string[];
  marketMatch?: {
    question: string;
    status: string;
    yesOdds: number;
    evidenceCutoffAt: string;
    hoursUntilCutoff: number;
    judgementPotUsdc: number;
    eligible: boolean;
  };
}

export interface QueueDryRunReport {
  queuePath: string;
  checkedLiveMarkets: boolean;
  passed: boolean;
  totalItems: number;
  validItems: number;
  invalidItems: number;
  distinctValidMarkets: number;
  meetsActivityMinimum: boolean;
  items: QueueItemValidationResult[];
}

export function resolveDefaultQueuePath(cfg: MinerConfig, cwd = process.cwd()): string {
  const liveQueue = path.resolve(cwd, "data", "live-evidence-queue.json");
  if (existsSync(liveQueue)) return liveQueue;
  return cfg.queueFilePath;
}

export function loadQueueFile(queuePath: string): EvidenceCandidate[] {
  if (!existsSync(queuePath)) {
    throw new Error(`Evidence queue file not found: ${queuePath}`);
  }
  const raw = readFileSync(queuePath, "utf8").trim();
  if (!raw) {
    throw new Error(`Evidence queue file is empty: ${queuePath}`);
  }
  const parsed = JSON.parse(raw) as unknown;
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
      ? (parsed as { items: unknown[] }).items
      : null;

  if (!items) {
    throw new Error(`Evidence queue file must contain a JSON array or { "items": [...] }: ${queuePath}`);
  }
  return items as EvidenceCandidate[];
}

/**
 * Validates every item in a queue file through the exact same `validateEvidenceCandidate()`
 * rules, persistent `EvidenceLedger` one-side-per-market lock, within-queue one-side lock,
 * content-hash dedupe, per-market 3-slot cap, and optional live `/markets.json` eligibility check.
 */
export function dryRunValidateQueue(opts: {
  queuePath: string;
  candidates: EvidenceCandidate[];
  ledger: EvidenceLedger;
  liveMarkets?: LiveMarketCard[];
  nowMs?: number;
  minYesOdds?: number;
  maxYesOdds?: number;
  minCutoffBufferMs?: number;
  skipEmptyJudgementPot?: boolean;
  maxSlotsPerMarket?: number;
}): QueueDryRunReport {
  const nowMs = opts.nowMs ?? Date.now();
  const minYesOdds = opts.minYesOdds ?? 0.2;
  const maxYesOdds = opts.maxYesOdds ?? 0.8;
  const minCutoffBufferMs = opts.minCutoffBufferMs ?? 30 * 60_000;
  const skipEmptyJudgementPot = opts.skipEmptyJudgementPot ?? true;
  const maxSlots = opts.maxSlotsPerMarket ?? 3;

  const liveByAddr = new Map<string, LiveMarketCard>();
  const eligibleAddrSet = new Set<string>();
  if (opts.liveMarkets) {
    for (const m of opts.liveMarkets) {
      liveByAddr.set(m.address.toLowerCase(), m);
    }
    const eligible = filterEligibleMarkets(opts.liveMarkets, {
      nowMs,
      minYesOdds,
      maxYesOdds,
      minCutoffBufferMs,
      skipEmptyJudgementPot,
    });
    for (const m of eligible) {
      eligibleAddrSet.add(m.address.toLowerCase());
    }
  }

  const simulatedSides = new Map<string, EvidenceSide>();
  const simulatedHashes = new Set<string>();
  const simulatedSlots = new Map<string, number>();
  const validMarketSet = new Set<string>();
  const results: QueueItemValidationResult[] = [];

  for (let index = 0; index < opts.candidates.length; index++) {
    const raw = opts.candidates[index];
    const errors: string[] = [];
    const warnings: string[] = [];
    const addr = typeof raw?.marketAddress === "string" ? raw.marketAddress.trim() : "";
    const addrLower = addr.toLowerCase();

    let validated: ValidatedEvidence | undefined;
    try {
      validated = validateEvidenceCandidate(raw, nowMs);
      warnings.push(...validated.warnings);
    } catch (err) {
      if (err instanceof EvidenceValidationError) {
        errors.push(err.message);
      } else {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    if (validated) {
      // 1. Persisted ledger one-side-per-market lock check
      try {
        opts.ledger.assertSideAllowed(addrLower, validated.side);
      } catch (err) {
        if (err instanceof MarketSideConflictError) {
          errors.push(err.message);
        } else {
          throw err;
        }
      }

      // 2. Intra-queue one-side-per-market lock check
      const prevQueueSide = simulatedSides.get(addrLower);
      if (prevQueueSide && prevQueueSide !== validated.side) {
        errors.push(
          `Intra-queue one-side conflict on ${addr}: earlier queue entry chose ${prevQueueSide}, refusing ${validated.side}`,
        );
      }

      // 3. Duplicate content-hash check (persisted ledger + intra-queue)
      if (opts.ledger.hasContentHash(validated.contentHash)) {
        errors.push(`Duplicate contentHash already committed in ledger (${validated.contentHash.slice(0, 12)})`);
      } else if (simulatedHashes.has(validated.contentHash)) {
        errors.push(`Duplicate contentHash repeated inside queue (${validated.contentHash.slice(0, 12)})`);
      }

      // 4. Per-market slot cap check (retries of pending `no_answer` items reuse their existing slot)
      const isPendingRetry = Boolean(opts.ledger.findPendingIdempotencyKey(validated.contentHash));
      const currentSlots = opts.ledger.usedSlotsOnMarket(addrLower) + (simulatedSlots.get(addrLower) ?? 0);
      if (!isPendingRetry && currentSlots >= maxSlots) {
        errors.push(`Per-market slot limit (${maxSlots}) exceeded on ${addr}`);
      }
    }

    // 5. Optional live competition /markets.json cross-check
    let marketMatch: QueueItemValidationResult["marketMatch"];
    if (opts.liveMarkets && addrLower) {
      const m = liveByAddr.get(addrLower);
      if (!m) {
        errors.push(`Market ${addr} not found in live /markets.json`);
      } else {
        const hoursUntilCutoff = Number(
          Math.max(0, (Date.parse(m.evidenceCutoffAt) - nowMs) / 3_600_000).toFixed(1),
        );
        const potBase = m.potsRemaining?.judgement ?? m.pots?.judgement ?? "0";
        const judgementPotUsdc = Number(parsePotUsdc(potBase).toFixed(2));
        const eligible = eligibleAddrSet.has(addrLower);
        marketMatch = {
          question: m.question,
          status: m.status,
          yesOdds: m.odds.yes,
          evidenceCutoffAt: m.evidenceCutoffAt,
          hoursUntilCutoff,
          judgementPotUsdc,
          eligible,
        };
        if (!eligible) {
          errors.push(
            `Market ${addr} is not currently eligible (status=${m.status}, evidenceOpen=${String(m.evidenceOpen)}, yes=${m.odds.yes}, cutoff=${m.evidenceCutoffAt}, pot=$${judgementPotUsdc})`,
          );
        }
      }
    }

    const valid = errors.length === 0 && validated !== undefined;
    if (valid && validated) {
      simulatedSides.set(addrLower, validated.side);
      simulatedHashes.add(validated.contentHash);
      simulatedSlots.set(addrLower, (simulatedSlots.get(addrLower) ?? 0) + 1);
      validMarketSet.add(addrLower);
    }

    results.push({
      index,
      marketAddress: addr,
      side: String(raw?.side ?? ""),
      date: String(raw?.date ?? ""),
      valid,
      formattedNote: validated?.formattedNote,
      links: validated?.links,
      attachmentCount: validated ? validated.files.length : undefined,
      attachmentNames: validated
        ? validated.files.map((f) => ("name" in f && typeof f.name === "string" ? f.name : "blob"))
        : undefined,
      contentHash: validated?.contentHash,
      warnings,
      errors,
      marketMatch,
    });
  }

  const validItems = results.filter((r) => r.valid).length;
  const invalidItems = results.length - validItems;

  return {
    queuePath: opts.queuePath,
    checkedLiveMarkets: Boolean(opts.liveMarkets),
    passed: results.length > 0 && invalidItems === 0,
    totalItems: results.length,
    validItems,
    invalidItems,
    distinctValidMarkets: validMarketSet.size,
    meetsActivityMinimum: validItems >= 10 && validMarketSet.size >= 3,
    items: results,
  };
}

/**
 * In-memory provider backed by a loaded queue array, skipping items already committed
 * in `ledger` so multi-item queues advance cleanly across cycles without duplicating.
 */
export class LoadedQueueEvidenceProvider implements EvidenceProvider {
  readonly name = "loaded-queue";

  constructor(
    private readonly candidates: EvidenceCandidate[],
    private readonly ledger: EvidenceLedger,
    private readonly nowFn: () => number = Date.now,
  ) {}

  async findEvidence(market: LiveMarketCard): Promise<EvidenceCandidate | null> {
    const target = market.address.toLowerCase();
    for (const c of this.candidates) {
      if (typeof c.marketAddress !== "string" || c.marketAddress.toLowerCase() !== target) {
        continue;
      }
      try {
        const v = validateEvidenceCandidate(c, this.nowFn());
        if (this.ledger.hasContentHash(v.contentHash)) {
          continue;
        }
      } catch {
        // Let daemon's validator report the exact validation error and skip cleanly
      }
      return c;
    }
    return null;
  }
}

export interface QueueSubmitOptions {
  config: MinerConfig;
  queuePath: string;
  live: boolean;
  offline?: boolean;
  maxSubmissions?: number;
  client?: ResilientEvidenceClient;
  marketsFetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  log?: LogFn;
  signal?: AbortSignal;
}

export async function runQueueCommand(
  opts: QueueSubmitOptions,
): Promise<{ mode: "dry-run"; report: QueueDryRunReport } | { mode: "live"; report: QueueDryRunReport; cycle: CycleSummary }> {
  const nowFn = opts.now ?? Date.now;
  const candidates = loadQueueFile(opts.queuePath);
  const ledger = new EvidenceLedger(opts.config.dataDir);
  const marketsFetch = opts.marketsFetch ?? fetch;

  const liveMarkets = opts.offline
    ? undefined
    : await fetchCompetitionMarkets(opts.config.siteUrl, marketsFetch, opts.signal);

  const report = dryRunValidateQueue({
    queuePath: opts.queuePath,
    candidates,
    ledger,
    liveMarkets,
    nowMs: nowFn(),
    minYesOdds: opts.config.minYesOdds,
    maxYesOdds: opts.config.maxYesOdds,
    minCutoffBufferMs: opts.config.minCutoffBufferMs,
    skipEmptyJudgementPot: opts.config.skipEmptyJudgementPot,
  });

  if (!opts.live) {
    return { mode: "dry-run", report };
  }

  // Strict live safety gates: refuse live posting unless terms flag + API key + zero validation errors
  if (!opts.config.apiKey) {
    throw new Error("queue-submit --live requires DELPHI_API_ACCESS_KEY to be set.");
  }
  if (!opts.config.termsApproved) {
    throw new Error(
      "queue-submit --live refused: DELPHI_TERMS_APPROVED must be explicitly set to true after reading https://delphi.fyi/tos.",
    );
  }
  if (!report.passed) {
    throw new Error(
      `queue-submit --live aborted: ${report.invalidItems}/${report.totalItems} queue item(s) failed pre-flight validation. Fix them or inspect via queue-dry-run first.`,
    );
  }

  const client =
    opts.client ??
    new ResilientEvidenceClient({
      baseUrl: opts.config.apiBaseUrl,
      apiKey: opts.config.apiKey,
      agentId: opts.config.agentId,
      agentHarness: opts.config.agentHarness,
      agentModel: opts.config.agentModel,
      log: opts.log,
    });

  const liveCfg: MinerConfig = {
    ...opts.config,
    dryRun: false,
    maxSubmissionsPerCycle: opts.maxSubmissions ?? Math.max(opts.config.maxSubmissionsPerCycle, candidates.length),
  };

  const provider = new LoadedQueueEvidenceProvider(candidates, ledger, nowFn);
  const daemon = new DelphiMinerDaemon({
    config: liveCfg,
    client,
    ledger,
    provider,
    marketsFetch,
    sleep: opts.sleep,
    now: nowFn,
    log: opts.log,
  });

  const cycle = await daemon.runCycle(opts.signal);
  return { mode: "live", report, cycle };
}
