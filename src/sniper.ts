import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  fetchCompetitionMarkets,
  filterEligibleMarkets,
  parsePotUsdc,
} from "./markets.js";
import type { LiveMarketCard } from "./types.js";

export interface SeenMarketRecord {
  address: string;
  firstSeenAt: string;
  lastSeenAt: string;
  wave?: number;
  listedAt?: string;
  lastJudgementPotUsdc: number;
  question: string;
}

export interface SeenMarketsState {
  schemaVersion: 1;
  updatedAt: string;
  markets: Record<string, SeenMarketRecord>;
}

export interface SniperMarketSummary {
  address: string;
  question: string;
  category: string;
  wave?: number;
  listedAt?: string;
  yesOdds: number;
  evidenceCutoffAt: string;
  judgementPotUsdc: number;
  potDrainSinceLastScanUsdc: number;
  dataSources: string[];
}

export interface WaveSniperReport {
  scannedAt: string;
  firstRunBaseline: boolean;
  totalMarkets: number;
  eligibleMarkets: number;
  newMarketsCount: number;
  newMarkets: SniperMarketSummary[];
  untouchedHighPotMarkets: SniperMarketSummary[];
}

function toSummary(m: LiveMarketCard, prevPotUsdc?: number): SniperMarketSummary {
  const potUsdc = Number(parsePotUsdc(m.potsRemaining?.judgement ?? m.pots?.judgement).toFixed(2));
  const drain =
    prevPotUsdc !== undefined ? Number(Math.max(0, prevPotUsdc - potUsdc).toFixed(2)) : 0;
  return {
    address: m.address,
    question: m.question,
    category: m.category ?? "unknown",
    wave: m.wave,
    listedAt: m.listedAt,
    yesOdds: m.odds.yes,
    evidenceCutoffAt: m.evidenceCutoffAt,
    judgementPotUsdc: potUsdc,
    potDrainSinceLastScanUsdc: drain,
    dataSources: m.dataSources ?? [],
  };
}

/**
 * Tracks seen competition markets in `data/seen-markets.json` to instantly detect
 * newly dropped Wave-4/Wave-5 `$20.00` markets and untouched high-pot targets.
 */
export class MarketWaveSniper {
  private readonly statePath: string;

  constructor(private readonly dataDir: string) {
    mkdirSync(this.dataDir, { recursive: true });
    this.statePath = path.join(this.dataDir, "seen-markets.json");
  }

  private loadState(): SeenMarketsState | null {
    if (!existsSync(this.statePath)) return null;
    const raw = readFileSync(this.statePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<SeenMarketsState>;
    return {
      schemaVersion: 1,
      updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      markets: parsed.markets ?? {},
    };
  }

  private saveState(state: SeenMarketsState): void {
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    renameSync(tmp, this.statePath);
  }

  diffAndPersist(
    allMarkets: LiveMarketCard[],
    opts: {
      nowMs?: number;
      minYesOdds?: number;
      maxYesOdds?: number;
      minCutoffBufferMs?: number;
      untouchedPotFloorUsdc?: number;
    } = {},
  ): WaveSniperReport {
    const nowMs = opts.nowMs ?? Date.now();
    const scannedAt = new Date(nowMs).toISOString();
    const untouchedFloor = opts.untouchedPotFloorUsdc ?? 18.5;

    const prev = this.loadState();
    const firstRunBaseline = prev === null;
    const prevMap = prev?.markets ?? {};

    const eligible = filterEligibleMarkets(allMarkets, {
      nowMs,
      minYesOdds: opts.minYesOdds ?? 0.2,
      maxYesOdds: opts.maxYesOdds ?? 0.8,
      minCutoffBufferMs: opts.minCutoffBufferMs ?? 30 * 60_000,
      skipEmptyJudgementPot: true,
    });
    const eligibleSet = new Set(eligible.map((m) => m.address.toLowerCase()));

    const nextMap: Record<string, SeenMarketRecord> = { ...prevMap };
    const newMarkets: SniperMarketSummary[] = [];

    for (const m of allMarkets) {
      const key = m.address.toLowerCase();
      const potUsdc = Number(parsePotUsdc(m.potsRemaining?.judgement ?? m.pots?.judgement).toFixed(2));
      const existing = prevMap[key];

      if (!existing && !firstRunBaseline && eligibleSet.has(key)) {
        newMarkets.push(toSummary(m));
      }

      nextMap[key] = {
        address: m.address,
        firstSeenAt: existing?.firstSeenAt ?? scannedAt,
        lastSeenAt: scannedAt,
        wave: m.wave,
        listedAt: m.listedAt,
        lastJudgementPotUsdc: potUsdc,
        question: m.question,
      };
    }

    const untouchedHighPotMarkets = eligible
      .map((m) => toSummary(m, prevMap[m.address.toLowerCase()]?.lastJudgementPotUsdc))
      .filter((s) => s.judgementPotUsdc >= untouchedFloor)
      .sort((a, b) => b.judgementPotUsdc - a.judgementPotUsdc);

    newMarkets.sort((a, b) => b.judgementPotUsdc - a.judgementPotUsdc);

    this.saveState({
      schemaVersion: 1,
      updatedAt: scannedAt,
      markets: nextMap,
    });

    return {
      scannedAt,
      firstRunBaseline,
      totalMarkets: allMarkets.length,
      eligibleMarkets: eligible.length,
      newMarketsCount: newMarkets.length,
      newMarkets,
      untouchedHighPotMarkets,
    };
  }

  async scanLive(
    siteUrl: string,
    opts: {
      fetchFn?: typeof fetch;
      minYesOdds?: number;
      maxYesOdds?: number;
      minCutoffBufferMs?: number;
      untouchedPotFloorUsdc?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<WaveSniperReport> {
    const all = await fetchCompetitionMarkets(siteUrl, opts.fetchFn ?? fetch, opts.signal);
    return this.diffAndPersist(all, opts);
  }
}
