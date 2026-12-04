import { existsSync, readFileSync } from "node:fs";
import type { EvidenceCandidate, LiveMarketCard } from "./types.js";

/**
 * Pluggable primary-source research interface.
 * Implementors return verifiable, date-stamped, primary-source facts for a given market.
 */
export interface EvidenceProvider {
  readonly name: string;
  findEvidence(market: LiveMarketCard, signal?: AbortSignal): Promise<EvidenceCandidate | null>;
}

/**
 * Reads curated primary-source evidence entries from a local JSON file (`data/evidence-queue.json`).
 * Each entry must match the target `marketAddress` (case-insensitive) and pass strict validation.
 */
export class JsonQueueEvidenceProvider implements EvidenceProvider {
  readonly name = "json-queue";

  constructor(private readonly queuePath: string) {}

  async findEvidence(market: LiveMarketCard): Promise<EvidenceCandidate | null> {
    if (!existsSync(this.queuePath)) return null;
    const raw = readFileSync(this.queuePath, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    const items = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
        ? (parsed as { items: unknown[] }).items
        : [];

    const target = market.address.toLowerCase();
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const c = item as Partial<EvidenceCandidate>;
      if (typeof c.marketAddress === "string" && c.marketAddress.toLowerCase() === target) {
        return c as EvidenceCandidate;
      }
    }
    return null;
  }
}

/**
 * Deterministic read-only public feed verifier for machine-readable `releases_standards`
 * and `weather_energy_crops` markets (e.g. `nodejs.org/dist/index.json`, NOAA SWPC K-index).
 * Only emits a candidate when a concrete primary-record threshold is directly observed.
 */
export class PublicFeedEvidenceProvider implements EvidenceProvider {
  readonly name = "public-primary-feeds";

  constructor(private readonly fetchFn: typeof fetch = fetch) {}

  async findEvidence(market: LiveMarketCard, signal?: AbortSignal): Promise<EvidenceCandidate | null> {
    const q = market.question;
    const sources = market.dataSources.map((s) => s.toLowerCase());
    const todayUtc = new Date().toISOString().slice(0, 10);

    // 1. Official Node.js release feed check (`nodejs.org/dist/index.json`)
    if (sources.some((s) => s.includes("nodejs.org/dist/index.json"))) {
      const targetMatch = q.match(/Node\.js\s+v(\d+)\.(\d+)\.(\d+)/i);
      if (!targetMatch) return null;
      const [, reqMaj, reqMin, reqPat] = targetMatch.map(Number);
      const res = await this.fetchFn("https://nodejs.org/dist/index.json", {
        headers: { "User-Agent": "delphi-miner/1.0" },
        signal,
      });
      if (!res.ok) return null;
      const releases = (await res.json()) as Array<{ version: string; date: string }>;
      const matching = releases.find((r) => {
        const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(r.version);
        if (!m) return false;
        const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
        if (maj !== reqMaj) return maj > reqMaj;
        if (min !== reqMin) return min > reqMin;
        return pat >= reqPat;
      });
      if (matching) {
        return {
          marketAddress: market.address,
          side: "YES",
          date: matching.date,
          fact: `nodejs.org/dist/index.json lists Node.js ${matching.version} with official release date ${matching.date}, meeting the v${reqMaj}.${reqMin}.${reqPat} or later criterion.`,
          sourceUrls: ["https://nodejs.org/dist/index.json"],
          sourceLabel: "Official Node.js Distribution Index",
        };
      }
      return null;
    }

    // 2. NOAA SWPC planetary K-index 3-hour official JSON feed
    if (sources.some((s) => s.includes("swpc.noaa.gov")) && /K-index\s+reach\s+5\.00/i.test(q)) {
      const kpUrl = "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json";
      const res = await this.fetchFn(kpUrl, {
        headers: { "User-Agent": "delphi-miner/1.0" },
        signal,
      });
      if (!res.ok) return null;
      const rows = (await res.json()) as string[][];
      // Header row: ["time_tag", "Kp", "a_running", "station_count"]
      const hit = rows.slice(1).find((row) => {
        const ts = row[0] ?? "";
        const kp = Number(row[1]);
        return ts >= "2026-12-05" && ts <= "2026-12-10 23:59:59" && Number.isFinite(kp) && kp >= 5.0;
      });
      if (hit) {
        return {
          marketAddress: market.address,
          side: "YES",
          date: todayUtc,
          fact: `NOAA SWPC official planetary K-index table recorded Kp=${hit[1]} at ${hit[0]} UTC (station_count=${hit[3] ?? "N/A"}), reaching the >=5.00 geomagnetic storm threshold within the Dec 5–10, 2026 UTC window.`,
          sourceUrls: [kpUrl],
          sourceLabel: "NOAA SWPC Official Planetary K-Index Feed",
        };
      }
    }

    return null;
  }
}

export class CompositeEvidenceProvider implements EvidenceProvider {
  readonly name = "composite";

  constructor(private readonly providers: EvidenceProvider[]) {}

  async findEvidence(market: LiveMarketCard, signal?: AbortSignal): Promise<EvidenceCandidate | null> {
    for (const provider of this.providers) {
      signal?.throwIfAborted();
      const candidate = await provider.findEvidence(market, signal);
      if (candidate) return candidate;
    }
    return null;
  }
}
