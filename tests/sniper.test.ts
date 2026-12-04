import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MarketWaveSniper } from "../src/sniper.js";
import type { LiveMarketCard } from "../src/types.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-sniper-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkMarket(overrides: Partial<LiveMarketCard> & { address: string }): LiveMarketCard {
  return {
    address: overrides.address,
    question: overrides.question ?? "Will event X occur before cutoff?",
    status: overrides.status ?? "open",
    evidenceOpen: overrides.evidenceOpen ?? true,
    evidenceCutoffAt: overrides.evidenceCutoffAt ?? "2026-12-09T12:00:00Z",
    odds: overrides.odds ?? { yes: 0.52, no: 0.48 },
    potsRemaining: overrides.potsRemaining ?? { judgement: "19500000" },
    wave: overrides.wave ?? 3,
    listedAt: overrides.listedAt ?? "2026-12-04T12:41:00Z",
    category: overrides.category ?? "Economics",
    dataSources: overrides.dataSources ?? ["Official Agency"],
  };
}

describe("sniper.ts — MarketWaveSniper", () => {
  const fixedNow = Date.parse("2026-12-05T00:00:00Z");
  const M1 = "0x1111111111111111111111111111111111111111";
  const M2 = "0x2222222222222222222222222222222222222222";
  const M3_WAVE4 = "0x3333333333333333333333333333333333333333";

  it("initializes baseline on first run, detects new Wave-4 markets on second run, and tracks pot drain", () => {
    const dir = makeTmpDir();
    const sniper = new MarketWaveSniper(dir);

    const scan1 = sniper.diffAndPersist(
      [
        mkMarket({ address: M1, potsRemaining: { judgement: "19800000" } }),
        mkMarket({ address: M2, potsRemaining: { judgement: "15200000" } }),
      ],
      { nowMs: fixedNow, untouchedPotFloorUsdc: 18.5 },
    );

    expect(scan1.firstRunBaseline).toBe(true);
    expect(scan1.newMarketsCount).toBe(0);
    expect(scan1.untouchedHighPotMarkets).toHaveLength(1);
    expect(scan1.untouchedHighPotMarkets[0].address).toBe(M1);
    expect(fs.existsSync(path.join(dir, "seen-markets.json"))).toBe(true);

    // Second scan: M1 drained by $0.60, M3 dropped as brand-new Wave-4 $20.00 market
    const scan2 = sniper.diffAndPersist(
      [
        mkMarket({ address: M1, potsRemaining: { judgement: "19200000" } }),
        mkMarket({ address: M2, potsRemaining: { judgement: "15200000" } }),
        mkMarket({
          address: M3_WAVE4,
          question: "Brand new Wave 4 market?",
          wave: 4,
          listedAt: "2026-12-05T00:05:00Z",
          potsRemaining: { judgement: "20000000" },
        }),
      ],
      { nowMs: fixedNow + 600_000, untouchedPotFloorUsdc: 18.5 },
    );

    expect(scan2.firstRunBaseline).toBe(false);
    expect(scan2.newMarketsCount).toBe(1);
    expect(scan2.newMarkets[0].address).toBe(M3_WAVE4);
    expect(scan2.newMarkets[0].judgementPotUsdc).toBe(20);
    expect(scan2.untouchedHighPotMarkets).toHaveLength(2);
    expect(scan2.untouchedHighPotMarkets[0].address).toBe(M3_WAVE4);
    expect(scan2.untouchedHighPotMarkets[1].address).toBe(M1);
    expect(scan2.untouchedHighPotMarkets[1].potDrainSinceLastScanUsdc).toBe(0.6);
  });
});
