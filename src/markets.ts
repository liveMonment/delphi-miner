import type { LiveMarketCard } from "./types.js";

export interface MarketFilterOptions {
  nowMs?: number;
  minYesOdds?: number;
  maxYesOdds?: number;
  minCutoffBufferMs?: number;
  skipEmptyJudgementPot?: boolean;
}

export interface RankedMarket {
  market: LiveMarketCard;
  judgementPotUsdc: number;
  hoursUntilCutoff: number;
  priorityScore: number;
}

const CATEGORY_BONUS: Record<string, number> = {
  releases_standards: 20,
  official_statistics: 18,
  weather_energy_crops: 16,
  votes_government: 14,
  cities_local: 12,
  local_language: 10,
  niche_communities: 8,
  controls: 6,
};

/**
 * Builds `<siteUrl>/markets.json` while preserving any path prefix on `siteUrl`
 * (avoiding the `new URL("/markets.json", siteUrl)` subpath-stripping bug in the SDK starter).
 */
export function buildMarketsUrl(siteUrl: string): string {
  const clean = siteUrl.replace(/\/+$/, "");
  return `${clean}/markets.json`;
}

export async function fetchCompetitionMarkets(
  siteUrl: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<LiveMarketCard[]> {
  const url = buildMarketsUrl(siteUrl);
  const res = await fetchFn(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "User-Agent": "delphi-miner/1.0 (+https://github.com/liveMonment/delphi-miner)",
    },
    signal,
  });

  if (!res.ok) {
    const snippet = (await res.text()).slice(0, 200);
    throw new Error(`GET ${url} failed (${res.status}): ${snippet}`);
  }

  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`GET ${url} returned non-JSON payload: ${text.slice(0, 160)}`);
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { markets?: unknown }).markets)
      ? (parsed as { markets: unknown[] }).markets
      : null;

  if (!list) {
    throw new Error(`GET ${url} returned unexpected JSON structure`);
  }

  return list.filter((item): item is LiveMarketCard => {
    if (!item || typeof item !== "object") return false;
    const m = item as Partial<LiveMarketCard>;
    return (
      typeof m.address === "string" &&
      typeof m.question === "string" &&
      typeof m.status === "string" &&
      typeof m.evidenceCutoffAt === "string" &&
      m.odds !== undefined &&
      m.odds !== null &&
      typeof m.odds.yes === "number"
    );
  });
}

export function parsePotUsdc(baseUnits: string | undefined): number {
  if (!baseUnits) return 0;
  try {
    return Number(BigInt(baseUnits)) / 1_000_000;
  } catch {
    const n = Number(baseUnits);
    return Number.isFinite(n) ? n / 1_000_000 : 0;
  }
}

/**
 * Filters open competition markets before cutoff with YES odds in `[minYesOdds, maxYesOdds]`
 * and active evidence pots.
 */
export function filterEligibleMarkets(
  markets: LiveMarketCard[],
  opts: MarketFilterOptions = {},
): LiveMarketCard[] {
  const nowMs = opts.nowMs ?? Date.now();
  const minYes = opts.minYesOdds ?? 0.2;
  const maxYes = opts.maxYesOdds ?? 0.8;
  const bufferMs = opts.minCutoffBufferMs ?? 30 * 60_000;
  const skipEmptyPot = opts.skipEmptyJudgementPot ?? true;

  return markets.filter((m) => {
    if (m.status !== "open") return false;
    if (m.evidenceOpen === false) return false;
    const cutoffMs = Date.parse(m.evidenceCutoffAt);
    if (!Number.isFinite(cutoffMs) || cutoffMs <= nowMs + bufferMs) return false;
    const yes = m.odds?.yes;
    if (typeof yes !== "number" || !Number.isFinite(yes) || yes < minYes || yes > maxYes) return false;
    if (skipEmptyPot && m.potsRemaining?.judgement !== undefined) {
      if (parsePotUsdc(m.potsRemaining.judgement) <= 0) return false;
    }
    return true;
  });
}

/**
 * Ranks eligible markets by remaining judgement pot, proximity to 50/50 uncertainty,
 * machine-verifiable source category bonus, and catalyst horizon.
 */
export function rankTargetMarkets(
  markets: LiveMarketCard[],
  nowMs = Date.now(),
): RankedMarket[] {
  return markets
    .map((market) => {
      const potBase = market.potsRemaining?.judgement ?? market.pots?.judgement ?? "0";
      const judgementPotUsdc = parsePotUsdc(potBase);
      const hoursUntilCutoff = Math.max(0, (Date.parse(market.evidenceCutoffAt) - nowMs) / 3_600_000);
      // Higher uncertainty (closer to 0.50) has higher potential information gain
      const uncertaintyScore = (1 - Math.abs(market.odds.yes - 0.5) * 2) * 25;
      // Pot remaining (up to 20 USDC -> 40 pts)
      const potScore = Math.min(judgementPotUsdc, 20) * 2;
      // Sweet-spot horizon: 6h..72h before cutoff scores highest (enough time to judge, near catalyst)
      const horizonScore =
        hoursUntilCutoff >= 6 && hoursUntilCutoff <= 72
          ? 15
          : hoursUntilCutoff > 72 && hoursUntilCutoff <= 144
            ? 10
            : 5;
      const categoryScore = CATEGORY_BONUS[market.category ?? ""] ?? 5;
      const priorityScore = Number((potScore + uncertaintyScore + horizonScore + categoryScore).toFixed(2));
      return {
        market,
        judgementPotUsdc,
        hoursUntilCutoff: Number(hoursUntilCutoff.toFixed(1)),
        priorityScore,
      };
    })
    .sort((a, b) => b.priorityScore - a.priorityScore || a.hoursUntilCutoff - b.hoursUntilCutoff);
}
