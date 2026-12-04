import path from "node:path";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig, loadDotEnvFile, redactConfigForLog } from "./config.js";
import { DelphiMinerDaemon, defaultJsonLogger, getMemorySnapshotMb } from "./daemon.js";
import {
  DEFAULT_FEEDBACK_BASE_URL,
  parseFeedbackReportEntries,
  submitFeedbackEntries,
} from "./feedback.js";
import { EvidenceLedger } from "./ledger.js";
import {
  fetchCompetitionMarkets,
  filterEligibleMarkets,
  rankTargetMarkets,
} from "./markets.js";
import {
  CompositeEvidenceProvider,
  JsonQueueEvidenceProvider,
  PublicFeedEvidenceProvider,
} from "./providers.js";
import { resolveDefaultQueuePath, runQueueCommand } from "./queue.js";
import { ResilientEvidenceClient } from "./resilient-client.js";
import { MarketWaveSniper } from "./sniper.js";

function usage(): string {
  return [
    "delphi-miner — 24/7 Autonomous Delphi Evidence Mining Daemon",
    "",
    "Commands:",
    "  scan [--limit 20]                         Read-only public scan of live competition /markets.json (no API key needed)",
    "  sniper [--floor 18.5]                     Detect newly dropped Wave markets & untouched high-pot targets (persists data/seen-markets.json)",
    "  queue-dry-run [--file <path>] [--offline] Validate curated queue through validator + one-side lock + live /markets.json",
    "  queue-submit [--file <path>] [--live]     Submit validated queue (defaults to dry-run; --live requires DELPHI_TERMS_APPROVED=true)",
    "  feedback-submit [--report <path>] [--live] [--wallet 0x...]  Validate/submit audited SDK feedback entries to feedback.delphi.fyi (dry-run default)",
    "  check-terms                               Read GET /v1/terms without accepting (requires DELPHI_API_ACCESS_KEY)",
    "  status                                    Display local ledger qualification progress & RAM usage",
    "  once [--dry-run]                          Run 1 complete mining cycle",
    "  daemon [--dry-run]                        Run continuous 24/7 daemon with heartbeat & SIGINT/SIGTERM shutdown",
  ].join("\n");
}

function getFlagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  loadDotEnvFile(path.resolve(process.cwd(), ".env"));
  const cmd = argv[0] ?? "scan";
  const cfg = loadConfig(process.env, process.cwd());
  if (argv.includes("--dry-run")) {
    cfg.dryRun = true;
  }

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(usage());
    return;
  }

  if (cmd === "scan") {
    const limit = Number(getFlagValue(argv, "--limit") ?? 20);
    const all = await fetchCompetitionMarkets(cfg.siteUrl);
    const eligible = filterEligibleMarkets(all, {
      minYesOdds: cfg.minYesOdds,
      maxYesOdds: cfg.maxYesOdds,
      minCutoffBufferMs: cfg.minCutoffBufferMs,
      skipEmptyJudgementPot: cfg.skipEmptyJudgementPot,
    });
    const ranked = rankTargetMarkets(eligible);
    const mem = getMemorySnapshotMb();
    console.log(
      JSON.stringify(
        {
          siteUrl: cfg.siteUrl,
          totalMarkets: all.length,
          eligibleMarkets: eligible.length,
          rssMb: mem.rssMb,
          topTargets: ranked.slice(0, limit).map((r) => ({
            priorityScore: r.priorityScore,
            judgementPotUsdc: r.judgementPotUsdc,
            yesOdds: r.market.odds.yes,
            hoursUntilCutoff: r.hoursUntilCutoff,
            evidenceCutoffAt: r.market.evidenceCutoffAt,
            category: r.market.category ?? "unknown",
            address: r.market.address,
            question: r.market.question,
            dataSources: r.market.dataSources,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "sniper") {
    const floorFlag = getFlagValue(argv, "--floor");
    const untouchedPotFloorUsdc = floorFlag ? Number(floorFlag) : 18.5;
    const sniper = new MarketWaveSniper(cfg.dataDir);
    const report = await sniper.scanLive(cfg.siteUrl, {
      minYesOdds: cfg.minYesOdds,
      maxYesOdds: cfg.maxYesOdds,
      minCutoffBufferMs: cfg.minCutoffBufferMs,
      untouchedPotFloorUsdc: Number.isFinite(untouchedPotFloorUsdc) ? untouchedPotFloorUsdc : 18.5,
    });
    const mem = getMemorySnapshotMb();
    console.log(JSON.stringify({ ...report, rssMb: mem.rssMb }, null, 2));
    return;
  }

  if (cmd === "status") {
    const ledger = new EvidenceLedger(cfg.dataDir);
    const snap = ledger.getQualificationSnapshot();
    const mem = getMemorySnapshotMb();
    console.log(
      JSON.stringify(
        {
          config: redactConfigForLog(cfg),
          qualification: snap,
          lockedMarketSides: ledger.getState().marketSides,
          memory: mem,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "queue-dry-run" || cmd === "queue-submit") {
    const fileFlag = getFlagValue(argv, "--file");
    const queuePath = fileFlag
      ? path.resolve(process.cwd(), fileFlag)
      : resolveDefaultQueuePath(cfg, process.cwd());
    const live = cmd === "queue-submit" && argv.includes("--live") && !argv.includes("--dry-run");
    const offline = argv.includes("--offline");
    const maxFlag = getFlagValue(argv, "--max");
    const maxSubmissions = maxFlag ? Number(maxFlag) : undefined;

    const outcome = await runQueueCommand({
      config: cfg,
      queuePath,
      live,
      offline,
      maxSubmissions,
      log: defaultJsonLogger,
    });
    console.log(JSON.stringify(outcome, null, 2));
    if (!outcome.report.passed) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "feedback-submit") {
    const reportFlag = getFlagValue(argv, "--report");
    const reportPath = path.resolve(process.cwd(), reportFlag ?? "FEEDBACK-BOUNTY-REPORT.md");
    const live = argv.includes("--live") && !argv.includes("--dry-run");
    const wallet =
      getFlagValue(argv, "--wallet") ??
      process.env.DELPHI_WALLET_ADDRESS?.trim() ??
      undefined;
    const baseUrl = process.env.DELPHI_FEEDBACK_URL?.trim() || DEFAULT_FEEDBACK_BASE_URL;

    const entries = parseFeedbackReportEntries(reportPath);
    const summary = await submitFeedbackEntries({
      entries,
      live,
      baseUrl,
      apiKey: cfg.apiKey || undefined,
      wallet,
      agentId: cfg.agentId,
      agentHarness: cfg.agentHarness,
      agentModel: cfg.agentModel,
    });
    console.log(JSON.stringify(summary, null, 2));
    if (summary.failed > 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (!cfg.apiKey) {
    throw new Error(
      "DELPHI_API_ACCESS_KEY is required for authenticated commands. Copy .env.example to .env and add your Mainnet Delphi API key.",
    );
  }

  const client = new ResilientEvidenceClient({
    baseUrl: cfg.apiBaseUrl,
    apiKey: cfg.apiKey,
    agentId: cfg.agentId,
    agentHarness: cfg.agentHarness,
    agentModel: cfg.agentModel,
    log: defaultJsonLogger,
  });

  if (cmd === "check-terms") {
    const { data: terms, meta } = await client.getTerms();
    console.log(JSON.stringify({ terms, meta }, null, 2));
    return;
  }

  if (cmd === "once" || cmd === "daemon") {
    const ledger = new EvidenceLedger(cfg.dataDir);
    const provider = new CompositeEvidenceProvider([
      new JsonQueueEvidenceProvider(cfg.queueFilePath),
      new PublicFeedEvidenceProvider(),
    ]);
    const daemon = new DelphiMinerDaemon({
      config: cfg,
      client,
      ledger,
      provider,
      log: defaultJsonLogger,
    });

    const controller = new AbortController();
    const onSignal = (sig: NodeJS.Signals) => {
      defaultJsonLogger("info", `Received ${sig}; initiating graceful shutdown`);
      controller.abort(new Error(`Shutdown requested via ${sig}`));
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    try {
      if (cmd === "once") {
        const summary = await daemon.runCycle(controller.signal);
        console.log(JSON.stringify(summary, null, 2));
      } else {
        await daemon.runForever(controller.signal);
      }
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}".\n\n${usage()}`);
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url.toLowerCase() === pathToFileURL(realpathSync(process.argv[1])).href.toLowerCase();

if (isEntrypoint) {
  runCli().catch((err) => {
    defaultJsonLogger("error", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
