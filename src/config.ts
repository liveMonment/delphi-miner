import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { MinerConfig } from "./types.js";

/**
 * Minimal, zero-side-effect `.env` file parser used only when explicitly invoked
 * by the CLI. Existing `process.env` values always take precedence.
 */
export function loadDotEnvFile(envFilePath: string, target: NodeJS.ProcessEnv = process.env): void {
  if (!existsSync(envFilePath)) return;
  const raw = readFileSync(envFilePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (target[key] === undefined) {
      target[key] = val;
    }
  }
}

function parseNumber(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`Invalid numeric config value "${raw}" (expected ${min}..${max})`);
  }
  return n;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  throw new Error(`Invalid boolean config value "${raw}" (expected true|false)`);
}

function validateAsciiHeader(name: string, value: string): string {
  if (value.length < 1 || value.length > 64 || !/^[\x20-\x7E]+$/.test(value)) {
    throw new Error(`${name} must be 1 to 64 printable ASCII characters`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): MinerConfig {
  const dataDir = path.resolve(cwd, env.DELPHI_DATA_DIR?.trim() || "data");
  const queueFilePath = path.resolve(
    cwd,
    env.DELPHI_EVIDENCE_QUEUE?.trim() || path.join(dataDir, "evidence-queue.json"),
  );

  const apiKey = (env.DELPHI_API_ACCESS_KEY ?? env.DELPHI_API_KEY ?? "").trim();
  const minYesOdds = parseNumber(env.DELPHI_MIN_ODDS, 0.2, 0, 1);
  const maxYesOdds = parseNumber(env.DELPHI_MAX_ODDS, 0.8, 0, 1);
  if (minYesOdds > maxYesOdds) {
    throw new Error(`DELPHI_MIN_ODDS (${minYesOdds}) cannot exceed DELPHI_MAX_ODDS (${maxYesOdds})`);
  }

  return {
    siteUrl: (env.COMPETITION_SITE_URL?.trim() || "https://competition.delphi.fyi").replace(/\/+$/, ""),
    apiBaseUrl: (env.DELPHI_API_URL?.trim() || "https://delphi.fyi/v1").replace(/\/+$/, ""),
    apiKey,
    agentId: validateAsciiHeader("DELPHI_AGENT_ID", env.DELPHI_AGENT_ID?.trim() || "delphi-miner-v1"),
    agentHarness: validateAsciiHeader(
      "DELPHI_AGENT_HARNESS",
      env.DELPHI_AGENT_HARNESS?.trim() || "delphi-miner/1.0",
    ),
    agentModel: validateAsciiHeader(
      "DELPHI_AGENT_MODEL",
      env.DELPHI_AGENT_MODEL?.trim() || "primary-source-verifier",
    ),
    termsApproved: parseBool(env.DELPHI_TERMS_APPROVED, false),
    termsVersionPin: env.DELPHI_TERMS_VERSION?.trim() || undefined,
    dataDir,
    queueFilePath,
    pollIntervalMs: parseNumber(env.DELPHI_POLL_INTERVAL_MS, 5 * 60_000, 1_000, 24 * 3600_000),
    waitTimeoutMs: parseNumber(env.DELPHI_WAIT_TIMEOUT_MS, 25 * 60_000, 5_000, 35 * 60_000),
    waitDefaultIntervalMs: parseNumber(env.DELPHI_WAIT_INTERVAL_MS, 30_000, 500, 120_000),
    minYesOdds,
    maxYesOdds,
    minCutoffBufferMs: parseNumber(env.DELPHI_MIN_CUTOFF_BUFFER_MS, 30 * 60_000, 0, 48 * 3600_000),
    maxSubmissionsPerCycle: parseNumber(env.DELPHI_MAX_SUBMISSIONS_PER_CYCLE, 3, 1, 20),
    dryRun: parseBool(env.DELPHI_DRY_RUN, false),
    skipEmptyJudgementPot: parseBool(env.DELPHI_SKIP_EMPTY_POT, true),
  };
}

/**
 * Redacts sensitive fields so logs never expose API keys.
 */
export function redactConfigForLog(cfg: MinerConfig): Record<string, unknown> {
  return {
    siteUrl: cfg.siteUrl,
    apiBaseUrl: cfg.apiBaseUrl,
    apiKeyPresent: cfg.apiKey.length > 0,
    agentId: cfg.agentId,
    agentHarness: cfg.agentHarness,
    agentModel: cfg.agentModel,
    termsApproved: cfg.termsApproved,
    termsVersionPin: cfg.termsVersionPin ?? null,
    dataDir: cfg.dataDir,
    pollIntervalMs: cfg.pollIntervalMs,
    oddsBand: [cfg.minYesOdds, cfg.maxYesOdds],
    minCutoffBufferMs: cfg.minCutoffBufferMs,
    dryRun: cfg.dryRun,
  };
}
