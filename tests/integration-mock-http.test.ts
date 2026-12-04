import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { DelphiMinerDaemon, getMemorySnapshotMb } from "../src/daemon.js";
import { EvidenceLedger } from "../src/ledger.js";
import type { EvidenceProvider } from "../src/providers.js";
import {
  AccountHaltedError,
  ResilientEvidenceClient,
  TermsApprovalRequiredError,
} from "../src/resilient-client.js";
import type { EvidenceCandidate, LiveMarketCard } from "../src/types.js";

const MARKET_1 = "0x58bda109e93d175fb31a70af639fce2336e58503";
const MARKET_2 = "0x3c8a98eb4ebca3156af93bf85c76bb3ac13ab4b0";
const MARKET_CLOSED = "0x000000000000000000000000000000000000dead";

interface MockApiState {
  termsAcceptedAt: string | null;
  termsVersion: string;
  tier: "standard" | "restricted" | "blocked";
  strikesInWindow: number;
  submitsLeftThisHour: number;
  transient429Remaining: number;
  nonJson429Remaining: number;
  transient503Remaining: number;
  returnHtml200OnLimits: boolean;
  capReachedMarkets: Set<string>;
  dropNextSubmitSocket: boolean;
  pollErrorStatus: number | null;
  pollAlwaysQueued: boolean;
  remoteListItems: Array<Record<string, unknown>>;
  submissionPollCounts: Map<string, number>;
  submittedPayloads: Array<{
    headers: http.IncomingHttpHeaders;
    rawBody: string;
    id: string;
  }>;
  requestLog: string[];
}

function createMockDelphiServer(state: MockApiState) {
  const markets: LiveMarketCard[] = [
    {
      address: MARKET_1,
      question: "Will Kubernetes v1.37.4 be published by Dec 10, 2026 23:59 UTC?",
      category: "releases_standards",
      status: "open",
      odds: { yes: 0.45, no: 0.55 },
      evidenceCutoffAt: "2026-12-09T23:59:00.000Z",
      evidenceOpen: true,
      pots: { judgement: "20000000", settlement: "30000000" },
      potsRemaining: { judgement: "17500000", settlement: "30000000" },
      dataSources: ["https://github.com/kubernetes/kubernetes/releases"],
    },
    {
      address: MARKET_2,
      question: "Will nodejs.org/dist/index.json list Node.js v26.14.0 by Dec 11, 2026?",
      category: "releases_standards",
      status: "open",
      odds: { yes: 0.62, no: 0.38 },
      evidenceCutoffAt: "2026-12-10T23:59:59.000Z",
      evidenceOpen: true,
      pots: { judgement: "20000000", settlement: "30000000" },
      potsRemaining: { judgement: "15000000", settlement: "30000000" },
      dataSources: ["https://nodejs.org/dist/index.json"],
    },
    {
      address: MARKET_CLOSED,
      question: "Already settled market",
      status: "settled",
      odds: { yes: 0.99, no: 0.01 },
      evidenceCutoffAt: "2026-12-01T00:00:00.000Z",
      evidenceOpen: false,
      dataSources: [],
    },
  ];

  let nextId = 1;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    state.requestLog.push(`${method} ${url.pathname}`);

    const sendJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "X-Request-Id": "11111111-1111-4111-8111-111111111111",
        "X-Contract-Version": "1.0.0",
        "RateLimit-Limit": "60",
        "RateLimit-Remaining": "58",
        "RateLimit-Reset": "12",
        ...extraHeaders,
      });
      res.end(JSON.stringify(body));
    };

    if (method === "GET" && url.pathname === "/markets.json") {
      return sendJson(200, markets);
    }

    // Verify Bearer auth & agent headers on all /v1 routes
    if (url.pathname.startsWith("/v1/")) {
      if (req.headers.authorization !== "Bearer mock-valid-key") {
        return sendJson(401, {
          error: { code: "unauthorized", message: "The API key is not valid.", retryable: false, retryAfterSeconds: null, field: null },
          requestId: "11111111-1111-4111-8111-111111111111",
        });
      }
    }

    if (method === "GET" && url.pathname === "/v1/terms") {
      return sendJson(200, {
        version: state.termsVersion,
        url: "https://delphi.fyi/tos",
        acceptedAt: state.termsAcceptedAt,
        requestId: "11111111-1111-4111-8111-111111111111",
      });
    }

    if (method === "POST" && url.pathname === "/v1/terms/acceptance") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { termsVersion: string };
        state.termsAcceptedAt = "2026-12-05T00:00:00.000Z";
        sendJson(200, {
          version: parsed.termsVersion,
          acceptedAt: state.termsAcceptedAt,
          requestId: "11111111-1111-4111-8111-111111111111",
        });
      });
      return;
    }

    if (method === "GET" && url.pathname === "/v1/limits") {
      if (state.returnHtml200OnLimits) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>Proxy Interstitial</body></html>");
        return;
      }
      if (state.nonJson429Remaining > 0) {
        state.nonJson429Remaining--;
        res.writeHead(429, { "content-type": "text/plain", "Retry-After": "1" });
        res.end("Edge rate limited");
        return;
      }
      if (state.transient503Remaining > 0) {
        state.transient503Remaining--;
        return sendJson(503, {
          error: { code: "server_error", message: "Transient upstream timeout", retryable: true, retryAfterSeconds: 1, field: null },
          requestId: "11111111-1111-4111-8111-111111111111",
        });
      }
      return sendJson(200, {
        submitsPerHour: 10,
        submissionsPerMarket: state.tier === "restricted" ? 1 : 3,
        submitsLeftThisHour: state.submitsLeftThisHour,
        hourEndsAt: "2026-12-05T01:00:00.000Z",
        dailyCapLeft: "50000000",
        dailyCapResetAt: null,
        duplicateRefundsLeft: 10,
        duplicateRefundsResetAt: null,
        standing: {
          tier: state.tier,
          submissionsPerMarket: state.tier === "blocked" ? 0 : state.tier === "restricted" ? 1 : 3,
          restrictedReasons: state.tier === "restricted" ? ["low_yield"] : [],
          yield: { judgedPairs: 0, windowPairs: 20, minPairs: 5, value: 0, floor: 0.01 },
          reputation: { settledPairs: 0, minSettled: 5, value: 0, floor: -1 },
          strikes: { inWindow: state.strikesInWindow, windowSeconds: 86400, blockAt: 5 },
        },
        requestId: "11111111-1111-4111-8111-111111111111",
      });
    }

    if (method === "GET" && url.pathname === "/v1/submissions") {
      return sendJson(200, {
        items: state.remoteListItems,
        nextCursor: null,
        requestId: "11111111-1111-4111-8111-111111111111",
      });
    }

    if (method === "GET" && url.pathname.startsWith("/v1/markets/") && url.pathname.endsWith("/entry-state")) {
      const mAddr = decodeURIComponent(url.pathname.split("/")[3] ?? "").toLowerCase();
      return sendJson(200, {
        canSubmit: !state.capReachedMarkets.has(mAddr),
        reason: state.capReachedMarkets.has(mAddr) ? "cap_reached" : undefined,
        remainingOnMarket: state.capReachedMarkets.has(mAddr) ? 0 : 3,
        judgementPotRemainingBaseUnits: "17500000",
        rateLimit: { resetAt: "2026-12-05T01:00:00.000Z" },
        requestId: "11111111-1111-4111-8111-111111111111",
      });
    }

    if (method === "POST" && url.pathname === "/v1/submissions") {
      if (state.dropNextSubmitSocket) {
        state.dropNextSubmitSocket = false;
        req.socket.destroy();
        return;
      }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (state.transient429Remaining > 0) {
          state.transient429Remaining--;
          return sendJson(
            429,
            {
              error: {
                code: "rate_limited",
                message: "Slow down",
                retryable: true,
                retryAfterSeconds: 1,
                field: null,
                limit: "call_rate",
              },
              requestId: "11111111-1111-4111-8111-111111111111",
            },
            { "Retry-After": "1" },
          );
        }
        const id = `sub-${nextId++}`;
        state.submittedPayloads.push({ headers: req.headers, rawBody: body, id });
        state.submitsLeftThisHour = Math.max(0, state.submitsLeftThisHour - 1);
        state.submissionPollCounts.set(id, 0);
        return sendJson(
          202,
          {
            id,
            createdAt: "2026-12-05T00:01:00.000Z",
            agentId: req.headers["x-agent-id"] ?? null,
            note: "stored",
            links: [],
            files: [],
            status: "queued",
            markets: [],
            requestId: "11111111-1111-4111-8111-111111111111",
          },
          { Location: `/v1/submissions/${id}`, "Retry-After": "1" },
        );
      });
      return;
    }

    if (method === "GET" && url.pathname.startsWith("/v1/submissions/")) {
      const id = decodeURIComponent(url.pathname.split("/")[3] ?? "");
      if (state.pollErrorStatus !== null) {
        return sendJson(state.pollErrorStatus, {
          error: {
            code: state.pollErrorStatus === 404 ? "not_found" : "server_error",
            message: "Simulated poll failure",
            retryable: false,
            retryAfterSeconds: null,
            field: null,
          },
          requestId: "11111111-1111-4111-8111-111111111111",
        });
      }
      const count = (state.submissionPollCounts.get(id) ?? 0) + 1;
      state.submissionPollCounts.set(id, count);
      if (state.pollAlwaysQueued || count === 1) {
        return sendJson(
          200,
          {
            id,
            createdAt: "2026-12-05T00:01:00.000Z",
            agentId: "delphi-miner-v1",
            note: "stored",
            links: [],
            files: [],
            status: "judging",
            markets: [],
            requestId: "11111111-1111-4111-8111-111111111111",
          },
          { "Retry-After": "1" },
        );
      }
      return sendJson(200, {
        id,
        createdAt: "2026-12-05T00:01:00.000Z",
        agentId: "delphi-miner-v1",
        note: "stored",
        links: [],
        files: [],
        status: "judged",
        markets: [
          {
            marketAddress: MARKET_1,
            status: "accepted",
            verdict: "accepted",
            reason: "Primary release commit verified.",
            bounty: { amount: "3250000", state: "held" },
            settlementUpTo: "6000000",
          },
        ],
        requestId: "11111111-1111-4111-8111-111111111111",
      });
    }

    sendJson(404, {
      error: { code: "not_found", message: "Not found", retryable: false, retryAfterSeconds: null, field: null },
      requestId: "11111111-1111-4111-8111-111111111111",
    });
  });

  return server;
}

const cleanupFns: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanupFns.length > 0) {
    await cleanupFns.pop()!();
  }
});

async function startFixture(stateOverrides: Partial<MockApiState> = {}) {
  const state: MockApiState = {
    termsAcceptedAt: null,
    termsVersion: "2026-11-17",
    tier: "standard",
    strikesInWindow: 0,
    submitsLeftThisHour: 10,
    transient429Remaining: 0,
    nonJson429Remaining: 0,
    transient503Remaining: 0,
    returnHtml200OnLimits: false,
    capReachedMarkets: new Set(),
    dropNextSubmitSocket: false,
    pollErrorStatus: null,
    pollAlwaysQueued: false,
    remoteListItems: [],
    submissionPollCounts: new Map(),
    submittedPayloads: [],
    requestLog: [],
    ...stateOverrides,
  };
  const server = createMockDelphiServer(state);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-miner-e2e-"));

  cleanupFns.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  return { state, base, dataDir };
}

describe("Mock-HTTP Full Daemon Integration Suite (Real TCP + SDK 2.6.2)", () => {
  it("enforces Terms safety gate when DELPHI_TERMS_APPROVED=false, then runs full fetch->filter->submit->poll->ledger->dedupe->one-side-lock loop", async () => {
    const { state, base, dataDir } = await startFixture({
      transient429Remaining: 1, // prove 429 call_rate retry works!
      nonJson429Remaining: 1,   // prove non-JSON 429 edge proxy retry works!
      transient503Remaining: 1, // prove 503 exponential backoff retry works!
    });

    const candidatesByMarket = new Map<string, EvidenceCandidate>([
      [
        MARKET_1,
        {
          marketAddress: MARKET_1,
          side: "YES",
          date: "2026-12-04",
          fact: "Kubernetes release-1.37 branch cut tag v1.37.4-rc.0 with zero open release-blocking issues on milestone v1.37.",
          sourceUrls: ["https://github.com/kubernetes/kubernetes/releases"],
          sourceLabel: "Kubernetes GitHub Releases",
        },
      ],
    ]);
    const provider: EvidenceProvider = {
      name: "mock-provider",
      findEvidence: async (m) => candidatesByMarket.get(m.address.toLowerCase()) ?? null,
    };

    const makeDaemon = (termsApproved: boolean) => {
      const cfg = loadConfig(
        {
          COMPETITION_SITE_URL: base,
          DELPHI_API_URL: `${base}/v1`,
          DELPHI_API_ACCESS_KEY: "mock-valid-key",
          DELPHI_AGENT_ID: "delphi-miner-e2e",
          DELPHI_AGENT_HARNESS: "delphi-miner/1.0",
          DELPHI_AGENT_MODEL: "verifier-v1",
          DELPHI_TERMS_APPROVED: termsApproved ? "true" : "false",
          DELPHI_TERMS_VERSION: "2026-11-17",
          DELPHI_DATA_DIR: dataDir,
          DELPHI_DRY_RUN: "false",
        },
        dataDir,
      );
      const client = new ResilientEvidenceClient({
        baseUrl: cfg.apiBaseUrl,
        apiKey: cfg.apiKey,
        agentId: cfg.agentId,
        agentHarness: cfg.agentHarness,
        agentModel: cfg.agentModel,
        sleep: async () => {}, // instant sleep for deterministic fast test
      });
      const ledger = new EvidenceLedger(cfg.dataDir);
      return {
        daemon: new DelphiMinerDaemon({
          config: cfg,
          client,
          ledger,
          provider,
          sleep: async () => {},
          now: () => Date.parse("2026-12-05T00:00:00.000Z"),
          log: () => {},
        }),
        ledger,
      };
    };

    // Phase 1: Terms gate MUST block when DELPHI_TERMS_APPROVED=false
    const { daemon: blockedDaemon } = makeDaemon(false);
    await expect(blockedDaemon.runCycle()).rejects.toThrow(TermsApprovalRequiredError);
    expect(state.termsAcceptedAt).toBeNull();
    expect(state.submittedPayloads).toHaveLength(0);

    // Phase 2: With DELPHI_TERMS_APPROVED=true, full pipeline succeeds including 429/503 retries & verdict polling
    const { daemon, ledger } = makeDaemon(true);
    const summary1 = await daemon.runCycle();

    expect(state.termsAcceptedAt).not.toBeNull();
    expect(summary1.totalMarketsFetched).toBe(3);
    expect(summary1.eligibleMarkets).toBe(2);
    expect(summary1.submitted).toBe(1);
    expect(summary1.errors).toBe(0);
    expect(summary1.rssMb).toBeLessThan(200);

    // Verify exact agent & idempotency headers hit the real HTTP server
    expect(state.submittedPayloads).toHaveLength(1);
    const sent = state.submittedPayloads[0];
    expect(sent.headers["x-agent-id"]).toBe("delphi-miner-e2e");
    expect(sent.headers["x-agent-harness"]).toBe("delphi-miner/1.0");
    expect(sent.headers["x-agent-model"]).toBe("verifier-v1");
    expect(sent.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent.rawBody).toContain("As of 2026-12-04: Kubernetes release-1.37");
    expect(sent.rawBody).toContain(MARKET_1);

    // Verify ledger persisted judged verdict, reward, and YES side lock
    const snap = ledger.getQualificationSnapshot();
    expect(snap.judgedValidCount).toBe(1);
    expect(snap.heldOrPaidUsdc).toBe(3.25);
    expect(ledger.getLockedSide(MARKET_1)?.side).toBe("YES");

    // Phase 3: Re-running exact same candidate dedupes locally (0 new POSTs)
    const summary2 = await daemon.runCycle();
    expect(summary2.submitted).toBe(0);
    expect(state.submittedPayloads).toHaveLength(1);

    // Phase 4: Attempting opposing NO evidence on MARKET_1 is hard-blocked by persistent side lock!
    candidatesByMarket.set(MARKET_1, {
      marketAddress: MARKET_1,
      side: "NO",
      date: "2026-12-05",
      fact: "Release team posted issue #129000 delaying Kubernetes v1.37.4 past Dec 11.",
      sourceUrls: ["https://github.com/kubernetes/kubernetes/issues/129000"],
    });
    const { daemon: restartedDaemon } = makeDaemon(true);
    const summary3 = await restartedDaemon.runCycle();
    expect(summary3.submitted).toBe(0);
    expect(state.submittedPayloads).toHaveLength(1);
  });

  it("defends against HTTP 200 HTML proxy responses, trips strike circuit breaker, and shuts down cleanly", async () => {
    // 1. HTTP 200 HTML throws clean EvidenceApiError instead of silent { data: undefined }
    const htmlFix = await startFixture({ termsAcceptedAt: "2026-12-05T00:00:00Z", returnHtml200OnLimits: true });
    const htmlClient = new ResilientEvidenceClient({
      baseUrl: `${htmlFix.base}/v1`,
      apiKey: "mock-valid-key",
      agentId: "delphi-miner-e2e",
      agentHarness: "delphi-miner/1.0",
      agentModel: "verifier-v1",
      maxRetries: 0,
      sleep: async () => {},
    });
    await expect(htmlClient.getLimits()).rejects.toThrow("non-JSON HTTP 200");

    // 2. Strike circuit breaker halts daemon when strikes reach blockAt - 1 (4/5)
    const strikeFix = await startFixture({
      termsAcceptedAt: "2026-12-05T00:00:00Z",
      strikesInWindow: 4,
    });
    const cfg = loadConfig(
      {
        COMPETITION_SITE_URL: strikeFix.base,
        DELPHI_API_URL: `${strikeFix.base}/v1`,
        DELPHI_API_ACCESS_KEY: "mock-valid-key",
        DELPHI_DATA_DIR: strikeFix.dataDir,
      },
      strikeFix.dataDir,
    );
    const strikeDaemon = new DelphiMinerDaemon({
      config: cfg,
      client: new ResilientEvidenceClient({
        baseUrl: cfg.apiBaseUrl,
        apiKey: cfg.apiKey,
        agentId: cfg.agentId,
        agentHarness: cfg.agentHarness,
        agentModel: cfg.agentModel,
        sleep: async () => {},
      }),
      ledger: new EvidenceLedger(cfg.dataDir),
      provider: { name: "empty", findEvidence: async () => null },
      sleep: async () => {},
      log: () => {},
    });
    await expect(strikeDaemon.runCycle()).rejects.toThrow(AccountHaltedError);

    // 3. Graceful shutdown via AbortController in runForever()
    const loopFix = await startFixture({ termsAcceptedAt: "2026-12-05T00:00:00Z", submitsLeftThisHour: 0 });
    const loopCfg = loadConfig(
      {
        COMPETITION_SITE_URL: loopFix.base,
        DELPHI_API_URL: `${loopFix.base}/v1`,
        DELPHI_API_ACCESS_KEY: "mock-valid-key",
        DELPHI_DATA_DIR: loopFix.dataDir,
        DELPHI_POLL_INTERVAL_MS: "5000",
      },
      loopFix.dataDir,
    );
    const ac = new AbortController();
    const loopDaemon = new DelphiMinerDaemon({
      config: loopCfg,
      client: new ResilientEvidenceClient({
        baseUrl: loopCfg.apiBaseUrl,
        apiKey: loopCfg.apiKey,
        agentId: loopCfg.agentId,
        agentHarness: loopCfg.agentHarness,
        agentModel: loopCfg.agentModel,
        sleep: async () => {},
      }),
      ledger: new EvidenceLedger(loopCfg.dataDir),
      provider: { name: "empty", findEvidence: async () => null },
      sleep: async () => {
        ac.abort(new Error("SIGTERM"));
      },
      log: () => {},
    });

    await loopDaemon.runForever(ac.signal);
    expect(getMemorySnapshotMb().rssMb).toBeLessThan(200);
  });

  it("retries no_answer submission on next cycle reusing the exact same Idempotency-Key (even at 1-slot Restricted tier)", async () => {
    const { state, base, dataDir } = await startFixture({
      termsAcceptedAt: "2026-12-05T00:00:00Z",
      tier: "restricted", // submissionsPerMarket = 1!
      dropNextSubmitSocket: true,
    });

    const candidate: EvidenceCandidate = {
      marketAddress: MARKET_1,
      side: "YES",
      date: "2026-12-04",
      fact: "Kubernetes release-1.37 branch cut tag v1.37.4-rc.0 with zero open blockers on milestone v1.37.",
      sourceUrls: ["https://github.com/kubernetes/kubernetes/releases"],
    };
    const provider: EvidenceProvider = {
      name: "single-candidate",
      findEvidence: async (m) => (m.address.toLowerCase() === MARKET_1 ? candidate : null),
    };

    const cfg = loadConfig(
      {
        COMPETITION_SITE_URL: base,
        DELPHI_API_URL: `${base}/v1`,
        DELPHI_API_ACCESS_KEY: "mock-valid-key",
        DELPHI_DATA_DIR: dataDir,
        DELPHI_DRY_RUN: "false",
      },
      dataDir,
    );
    const client = new ResilientEvidenceClient({
      baseUrl: cfg.apiBaseUrl,
      apiKey: cfg.apiKey,
      agentId: cfg.agentId,
      agentHarness: cfg.agentHarness,
      agentModel: cfg.agentModel,
      maxRetries: 0, // fail immediately on dropped socket so daemon records no_answer
      sleep: async () => {},
    });
    const ledger = new EvidenceLedger(cfg.dataDir);
    const daemon = new DelphiMinerDaemon({
      config: cfg,
      client,
      ledger,
      provider,
      sleep: async () => {},
      now: () => Date.parse("2026-12-05T00:00:00.000Z"),
      log: () => {},
    });

    // Cycle 1: network drop -> recorded as no_answer with a saved idempotencyKey
    const s1 = await daemon.runCycle();
    expect(s1.submitted).toBe(0);
    expect(s1.errors).toBe(1);
    const pendingEntries = ledger.getState().submissions;
    expect(pendingEntries).toHaveLength(1);
    expect(pendingEntries[0].status).toBe("no_answer");
    const savedIdemKey = pendingEntries[0].idempotencyKey;
    expect(ledger.hasContentHash(pendingEntries[0].contentHash)).toBe(false);

    // Cycle 2: server is reachable -> daemon MUST retry with the exact same Idempotency-Key!
    const s2 = await daemon.runCycle();
    expect(s2.submitted).toBe(1);
    expect(s2.errors).toBe(0);
    expect(state.submittedPayloads).toHaveLength(1);
    expect(state.submittedPayloads[0].headers["idempotency-key"]).toBe(savedIdemKey);

    // Ledger updated in-place (still 1 row, now judged) and side remains locked
    expect(ledger.getState().submissions).toHaveLength(1);
    expect(ledger.getState().submissions[0].status).toBe("judged");
    expect(ledger.getLockedSide(MARKET_1)?.side).toBe("YES");
  });

  it("isolates post-submit poll EvidenceApiError and poll timeout so committed submissions and market side locks are preserved", async () => {
    // Subcase A: submit succeeds (202 queued), then polling throws EvidenceApiError (404)
    {
      const { state, base, dataDir } = await startFixture({
        termsAcceptedAt: "2026-12-05T00:00:00Z",
        pollErrorStatus: 404,
      });
      const candidate: EvidenceCandidate = {
        marketAddress: MARKET_1,
        side: "YES",
        date: "2026-12-04",
        fact: "Kubernetes release-1.37 branch cut tag v1.37.4-rc.0 with zero open blockers on milestone v1.37.",
        sourceUrls: ["https://github.com/kubernetes/kubernetes/releases"],
      };
      const cfg = loadConfig(
        {
          COMPETITION_SITE_URL: base,
          DELPHI_API_URL: `${base}/v1`,
          DELPHI_API_ACCESS_KEY: "mock-valid-key",
          DELPHI_DATA_DIR: dataDir,
          DELPHI_DRY_RUN: "false",
        },
        dataDir,
      );
      const ledger = new EvidenceLedger(cfg.dataDir);
      const daemon = new DelphiMinerDaemon({
        config: cfg,
        client: new ResilientEvidenceClient({
          baseUrl: cfg.apiBaseUrl,
          apiKey: cfg.apiKey,
          agentId: cfg.agentId,
          agentHarness: cfg.agentHarness,
          agentModel: cfg.agentModel,
          maxRetries: 0,
          sleep: async () => {},
        }),
        ledger,
        provider: {
          name: "p1",
          findEvidence: async (m) => (m.address.toLowerCase() === MARKET_1 ? candidate : null),
        },
        sleep: async () => {},
        now: () => Date.parse("2026-12-05T00:00:00.000Z"),
        log: () => {},
      });

      const res = await daemon.runCycle();
      expect(res.submitted).toBe(1);
      expect(res.errors).toBe(1);
      expect(state.submittedPayloads).toHaveLength(1);
      // Committed submission & YES side lock MUST remain intact (NOT rolled back!)
      expect(ledger.getState().submissions).toHaveLength(1);
      expect(ledger.getState().submissions[0].submissionId).toBe("sub-1");
      expect(ledger.getState().submissions[0].status).toBe("queued");
      expect(ledger.getLockedSide(MARKET_1)?.side).toBe("YES");
    }

    // Subcase B: submit succeeds (202 queued), then polling times out -> stays queued & later reconciles via syncRemoteSubmissions
    {
      const { state, base, dataDir } = await startFixture({
        termsAcceptedAt: "2026-12-05T00:00:00Z",
        pollAlwaysQueued: true,
      });
      const candidate: EvidenceCandidate = {
        marketAddress: MARKET_2,
        side: "NO",
        date: "2026-12-04",
        fact: "Official Node.js release schedule PR #61200 moved v26.14.0 target date to Dec 16, 2026.",
        sourceUrls: ["https://nodejs.org/dist/index.json"],
      };
      const cfg = loadConfig(
        {
          COMPETITION_SITE_URL: base,
          DELPHI_API_URL: `${base}/v1`,
          DELPHI_API_ACCESS_KEY: "mock-valid-key",
          DELPHI_DATA_DIR: dataDir,
          DELPHI_DRY_RUN: "false",
          DELPHI_WAIT_TIMEOUT_MS: "5000",
          DELPHI_WAIT_INTERVAL_MS: "500",
        },
        dataDir,
      );
      // Force short timeout (25ms) so poll times out quickly without hanging the test
      cfg.waitTimeoutMs = 25;
      cfg.waitDefaultIntervalMs = 15;

      const ledger = new EvidenceLedger(cfg.dataDir);
      const daemon = new DelphiMinerDaemon({
        config: cfg,
        client: new ResilientEvidenceClient({
          baseUrl: cfg.apiBaseUrl,
          apiKey: cfg.apiKey,
          agentId: cfg.agentId,
          agentHarness: cfg.agentHarness,
          agentModel: cfg.agentModel,
          maxRetries: 0,
        }),
        ledger,
        provider: {
          name: "p2",
          findEvidence: async (m) => (m.address.toLowerCase() === MARKET_2 ? candidate : null),
        },
        sleep: async () => {},
        now: () => Date.parse("2026-12-05T00:00:00.000Z"),
        log: () => {},
      });

      const res = await daemon.runCycle();
      expect(res.submitted).toBe(1);
      expect(res.errors).toBe(1);
      // Must remain "queued" (NOT overwritten with "no_answer"!) and side lock intact
      expect(ledger.getState().submissions).toHaveLength(1);
      expect(ledger.getState().submissions[0].submissionId).toBe("sub-1");
      expect(ledger.getState().submissions[0].status).toBe("queued");
      expect(ledger.getLockedSide(MARKET_2)?.side).toBe("NO");

      // Next cycle: remote GET /v1/submissions shows sub-1 reached "judged" -> reconciled cleanly without re-submitting!
      state.remoteListItems = [
        {
          id: "sub-1",
          createdAt: "2026-12-05T00:01:00.000Z",
          agentId: "delphi-miner-v1",
          note: ledger.getState().submissions[0].note,
          links: candidate.sourceUrls,
          files: [],
          status: "judged",
          markets: [
            {
              marketAddress: MARKET_2,
              status: "accepted",
              verdict: "accepted",
              reason: "Schedule change verified.",
              bounty: { amount: "1500000", state: "held" },
              settlementUpTo: "4000000",
            },
          ],
        },
      ];
      const res2 = await daemon.runCycle();
      expect(res2.submitted).toBe(0);
      expect(state.submittedPayloads).toHaveLength(1);
      expect(ledger.getState().submissions[0].status).toBe("judged");
      expect(ledger.getQualificationSnapshot().heldOrPaidUsdc).toBe(1.5);
    }
  });
});
