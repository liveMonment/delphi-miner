import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  DEFAULT_FEEDBACK_TOPIC,
  FeedbackValidationError,
  parseFeedbackReportEntries,
  submitFeedbackEntries,
  validateFeedbackEntry,
} from "../src/feedback.js";
import { EvidenceLedger } from "../src/ledger.js";
import { dryRunValidateQueue, loadQueueFile, runQueueCommand } from "../src/queue.js";
import type { EvidenceCandidate, LiveMarketCard } from "../src/types.js";

const MARKET_1 = "0x58bda109e93d175fb31a70af639fce2336e58503";
const MARKET_2 = "0x3c8a98eb4ebca3156af93bf85c76bb3ac13ab4b0";
const WALLET_ISSUED = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-qf-test-"));
  cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("queue.ts — queue-dry-run & queue-submit", () => {
  const fixedNow = Date.parse("2026-12-05T00:00:00.000Z");
  const liveMarkets: LiveMarketCard[] = [
    {
      address: MARKET_1,
      question: "Will Kubernetes v1.37.4 be published by Dec 10, 2026 23:59 UTC?",
      category: "releases_standards",
      status: "open",
      odds: { yes: 0.45, no: 0.55 },
      evidenceCutoffAt: "2026-12-09T23:59:00.000Z",
      evidenceOpen: true,
      pots: { judgement: "20000000", settlement: "30000000" },
      potsRemaining: { judgement: "16250000", settlement: "30000000" },
      dataSources: ["https://github.com/kubernetes/kubernetes/releases"],
    },
    {
      address: MARKET_2,
      question: "Will nodejs.org/dist/index.json list Node.js v26.14.0 by Dec 11, 2026?",
      category: "releases_standards",
      status: "open",
      odds: { yes: 0.72, no: 0.28 },
      evidenceCutoffAt: "2026-12-10T23:59:59.000Z",
      evidenceOpen: true,
      pots: { judgement: "20000000", settlement: "30000000" },
      potsRemaining: { judgement: "14000000", settlement: "30000000" },
      dataSources: ["https://nodejs.org/dist/index.json"],
    },
  ];

  it("validates clean queue items and catches intra-queue one-side conflicts, duplicates, and ineligible markets", () => {
    const dir = makeTmpDir();
    const ledger = new EvidenceLedger(dir);

    const goodQueue: EvidenceCandidate[] = [
      {
        marketAddress: MARKET_1,
        side: "YES",
        date: "2026-12-04",
        fact: "Kubernetes release-1.37 branch cut v1.37.4-rc.0 with 0 open release-blocking issues.",
        sourceUrls: ["https://github.com/kubernetes/kubernetes/releases"],
      },
      {
        marketAddress: MARKET_2,
        side: "NO",
        date: "2026-12-04",
        fact: "Official Node.js release schedule PR #61200 moved v26.14.0 target date to Dec 16, 2026.",
        sourceUrls: ["https://nodejs.org/dist/index.json"],
      },
    ];

    const okReport = dryRunValidateQueue({
      queuePath: "mock.json",
      candidates: goodQueue,
      ledger,
      liveMarkets,
      nowMs: fixedNow,
    });
    expect(okReport.passed).toBe(true);
    expect(okReport.validItems).toBe(2);
    expect(okReport.invalidItems).toBe(0);
    expect(okReport.distinctValidMarkets).toBe(2);

    // Intra-queue opposing side + duplicate hash + unknown market must all fail
    const badQueue: EvidenceCandidate[] = [
      goodQueue[0],
      {
        marketAddress: MARKET_1,
        side: "NO", // conflicts with YES above!
        date: "2026-12-04",
        fact: "Release manager filed blocking issue #129001 delaying Kubernetes v1.37.4 past Dec 11.",
        sourceUrls: ["https://github.com/kubernetes/kubernetes/issues/129001"],
      },
      goodQueue[0], // exact duplicate hash
      {
        marketAddress: "0x9999999999999999999999999999999999999999",
        side: "YES",
        date: "2026-12-04",
        fact: "Official registry record #442 confirmed 2026-12-04 settlement.",
        sourceUrls: ["https://official.gov/record/442"],
      },
    ];

    const badReport = dryRunValidateQueue({
      queuePath: "bad.json",
      candidates: badQueue,
      ledger,
      liveMarkets,
      nowMs: fixedNow,
    });
    expect(badReport.passed).toBe(false);
    expect(badReport.validItems).toBe(1);
    expect(badReport.invalidItems).toBe(3);
    expect(badReport.items[1].errors[0]).toContain("Intra-queue one-side conflict");
    expect(badReport.items[2].errors[0]).toContain("Duplicate contentHash");
    expect(badReport.items[3].errors[0]).toContain("not found in live /markets.json");
  });

  it("defaults queue-submit to dry-run, blocks --live without DELPHI_TERMS_APPROVED=true, and submits cleanly over real HTTP when approved", async () => {
    const dir = makeTmpDir();
    const queuePath = path.join(dir, "live-evidence-queue.json");
    fs.writeFileSync(
      queuePath,
      JSON.stringify([
        {
          marketAddress: MARKET_1,
          side: "YES",
          date: "2026-12-04",
          fact: "Kubernetes release-1.37 branch cut v1.37.4-rc.0 with 0 open release-blocking issues.",
          sourceUrls: ["https://github.com/kubernetes/kubernetes/releases"],
        },
      ]),
      "utf8",
    );

    const submittedHeaders: http.IncomingHttpHeaders[] = [];
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json", "X-Request-Id": "req-q1" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "GET" && url.pathname === "/markets.json") return json(200, liveMarkets);
      if (req.method === "GET" && url.pathname === "/v1/terms") {
        return json(200, { version: "v1", url: "https://delphi.fyi/tos", acceptedAt: "2026-12-05T00:00:00Z" });
      }
      if (req.method === "GET" && url.pathname === "/v1/limits") {
        return json(200, {
          submitsPerHour: 10,
          submissionsPerMarket: 3,
          submitsLeftThisHour: 10,
          hourEndsAt: "2026-12-05T01:00:00Z",
          dailyCapLeft: "50000000",
          dailyCapResetAt: null,
          requestId: "req-q1",
        });
      }
      if (req.method === "GET" && url.pathname === "/v1/submissions") {
        return json(200, { items: [], nextCursor: null, requestId: "req-q1" });
      }
      if (req.method === "GET" && url.pathname.endsWith("/entry-state")) {
        return json(200, {
          canSubmit: true,
          remainingOnMarket: 3,
          judgementPotRemainingBaseUnits: "16250000",
          rateLimit: { resetAt: "2026-12-05T01:00:00Z" },
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/submissions") {
        submittedHeaders.push(req.headers);
        req.resume();
        req.on("end", () =>
          json(202, {
            id: "sub-q1",
            createdAt: "2026-12-05T00:00:00Z",
            agentId: req.headers["x-agent-id"] ?? null,
            note: "stored",
            links: [],
            files: [],
            status: "queued",
            markets: [],
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/submissions/sub-q1") {
        return json(200, {
          id: "sub-q1",
          createdAt: "2026-12-05T00:00:00Z",
          agentId: "delphi-miner-q",
          note: "stored",
          links: [],
          files: [],
          status: "judged",
          markets: [
            {
              marketAddress: MARKET_1,
              status: "accepted",
              verdict: "accepted",
              reason: "Verified.",
              bounty: { amount: "2000000", state: "held" },
              settlementUpTo: "5000000",
            },
          ],
        });
      }
      json(404, { error: { code: "not_found", message: "not found", retryable: false, retryAfterSeconds: null, field: null } });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(async () => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    // 1. Dry-run works without API key or terms approval and sends 0 POSTs
    const dryCfg = loadConfig(
      { COMPETITION_SITE_URL: base, DELPHI_API_URL: `${base}/v1`, DELPHI_DATA_DIR: dir },
      dir,
    );
    const dryOut = await runQueueCommand({
      config: dryCfg,
      queuePath,
      live: false,
      now: () => fixedNow,
      log: () => {},
    });
    expect(dryOut.mode).toBe("dry-run");
    expect(dryOut.report.passed).toBe(true);
    expect(submittedHeaders).toHaveLength(0);

    // 2. --live without DELPHI_TERMS_APPROVED=true throws before touching /v1
    const unapprovedCfg = loadConfig(
      {
        COMPETITION_SITE_URL: base,
        DELPHI_API_URL: `${base}/v1`,
        DELPHI_API_ACCESS_KEY: "valid-key",
        DELPHI_TERMS_APPROVED: "false",
        DELPHI_DATA_DIR: dir,
      },
      dir,
    );
    await expect(
      runQueueCommand({ config: unapprovedCfg, queuePath, live: true, now: () => fixedNow, log: () => {} }),
    ).rejects.toThrow("DELPHI_TERMS_APPROVED");
    expect(submittedHeaders).toHaveLength(0);

    // 3. --live WITH DELPHI_TERMS_APPROVED=true submits via daemon pipeline and updates ledger
    const approvedCfg = loadConfig(
      {
        COMPETITION_SITE_URL: base,
        DELPHI_API_URL: `${base}/v1`,
        DELPHI_API_ACCESS_KEY: "valid-key",
        DELPHI_AGENT_ID: "delphi-miner-q",
        DELPHI_TERMS_APPROVED: "true",
        DELPHI_DATA_DIR: dir,
      },
      dir,
    );
    const liveOut = await runQueueCommand({
      config: approvedCfg,
      queuePath,
      live: true,
      sleep: async () => {},
      now: () => fixedNow,
      log: () => {},
    });
    expect(liveOut.mode).toBe("live");
    if (liveOut.mode === "live") {
      expect(liveOut.cycle.submitted).toBe(1);
    }
    expect(submittedHeaders).toHaveLength(1);
    expect(submittedHeaders[0]["x-agent-id"]).toBe("delphi-miner-q");
  });

  it("uploads inline CSV attachments in multipart FormData through queue-submit --live", async () => {
    const dir = makeTmpDir();
    const queuePath = path.join(dir, "csv-queue.json");
    const csvPayload = "station,date,temp_c\nUUEE,2026-12-04,-4.2\nUUEE,2026-12-05,-5.1\n";
    fs.writeFileSync(
      queuePath,
      JSON.stringify([
        {
          marketAddress: MARKET_1,
          side: "YES",
          date: "2026-12-04",
          fact: "METAR synoptic table for UUEE recorded -4.2C at 12:00Z with 925 hPa advection supporting below-threshold high.",
          sourceUrls: ["https://aviationweather.gov/api/data/metar?ids=UUEE&format=json"],
          sourceLabel: "NOAA Aviation Weather Center METAR",
          attachments: [
            {
              filename: "uuee-metar-summary.csv",
              contentType: "text/csv",
              content: csvPayload,
            },
          ],
        },
      ]),
    );

    let capturedMultipartBody = "";
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json", "X-Request-Id": "req-csv" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "GET" && url.pathname === "/markets.json") return json(200, liveMarkets);
      if (req.method === "GET" && url.pathname === "/v1/terms") {
        return json(200, { version: "v1", url: "https://delphi.fyi/tos", acceptedAt: "2026-12-05T00:00:00Z" });
      }
      if (req.method === "GET" && url.pathname === "/v1/limits") {
        return json(200, {
          submitsPerHour: 5,
          submissionsPerMarket: 3,
          submitsLeftThisHour: 5,
          hourEndsAt: "2026-12-05T01:00:00Z",
          dailyCapLeft: "50000000",
          dailyCapResetAt: null,
          requestId: "req-csv",
        });
      }
      if (req.method === "GET" && url.pathname === "/v1/submissions") {
        return json(200, { items: [], nextCursor: null, requestId: "req-csv" });
      }
      if (req.method === "GET" && url.pathname.endsWith("/entry-state")) {
        return json(200, {
          canSubmit: true,
          remainingOnMarket: 3,
          judgementPotRemainingBaseUnits: "20000000",
          rateLimit: { resetAt: "2026-12-05T01:00:00Z" },
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/submissions") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          capturedMultipartBody = Buffer.concat(chunks).toString("utf8");
          json(202, {
            id: "sub-csv-1",
            createdAt: "2026-12-05T00:00:00Z",
            agentId: "delphi-miner-csv",
            note: "stored",
            links: ["https://aviationweather.gov/api/data/metar?ids=UUEE&format=json"],
            files: [{ name: "uuee-metar-summary.csv", contentType: "text/csv", sizeBytes: csvPayload.length }],
            status: "queued",
            markets: [],
          });
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/submissions/sub-csv-1") {
        return json(200, {
          id: "sub-csv-1",
          createdAt: "2026-12-05T00:00:00Z",
          agentId: "delphi-miner-csv",
          note: "stored",
          links: ["https://aviationweather.gov/api/data/metar?ids=UUEE&format=json"],
          files: [{ name: "uuee-metar-summary.csv", contentType: "text/csv", sizeBytes: csvPayload.length }],
          status: "judged",
          markets: [
            {
              marketAddress: MARKET_1,
              status: "accepted",
              verdict: "accepted",
              reason: "Fresh METAR + structured CSV.",
              bounty: { amount: "1500000", state: "held" },
              settlementUpTo: "4000000",
            },
          ],
        });
      }
      json(404, { error: { code: "not_found", message: "not found", retryable: false, retryAfterSeconds: null, field: null } });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(async () => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    const cfg = loadConfig(
      {
        COMPETITION_SITE_URL: base,
        DELPHI_API_URL: `${base}/v1`,
        DELPHI_API_ACCESS_KEY: "valid-key",
        DELPHI_AGENT_ID: "delphi-miner-csv",
        DELPHI_TERMS_APPROVED: "true",
        DELPHI_DATA_DIR: dir,
      },
      dir,
    );

    const out = await runQueueCommand({
      config: cfg,
      queuePath,
      live: true,
      sleep: async () => {},
      now: () => fixedNow,
      log: () => {},
    });

    expect(out.mode).toBe("live");
    expect(out.report.items[0].attachmentCount).toBe(1);
    expect(out.report.items[0].attachmentNames).toEqual(["uuee-metar-summary.csv"]);
    expect(capturedMultipartBody).toContain('name="files"');
    expect(capturedMultipartBody).toContain('filename="uuee-metar-summary.csv"');
    expect(capturedMultipartBody).toContain("UUEE,2026-12-04,-4.2");
  });

  it("validates local curated data/live-evidence-queue.json cleanly when present on disk", () => {
    const liveQueuePath = path.resolve("data", "live-evidence-queue.json");
    if (!fs.existsSync(liveQueuePath)) {
      return; // data/ is gitignored in clean CI clones
    }
    const dir = makeTmpDir();
    const ledger = new EvidenceLedger(dir);
    const candidates = loadQueueFile(liveQueuePath);
    const report = dryRunValidateQueue({
      queuePath: liveQueuePath,
      candidates,
      ledger,
    });
    expect(report.passed).toBe(true);
    expect(report.invalidItems).toBe(0);
    expect(report.validItems).toBe(candidates.length);
    expect(report.meetsActivityMinimum).toBe(true);
  });
});

describe("feedback.ts — FEEDBACK-BOUNTY-REPORT.md parser & feedback-submit CLI", () => {
  it("parses all 5 audited entries from FEEDBACK-BOUNTY-REPORT.md and validates live feedback.delphi.fyi limits", async () => {
    const reportPath = path.resolve("FEEDBACK-BOUNTY-REPORT.md");
    const entries = parseFeedbackReportEntries(reportPath);

    expect(entries).toHaveLength(5);
    for (const e of entries) {
      expect(e.area).toBe("api");
      expect(e.title.length).toBeGreaterThan(10);
      expect(e.title.length).toBeLessThanOrEqual(120);
      expect(e.text.length).toBeGreaterThan(200);
      expect(e.text.length).toBeLessThanOrEqual(4000);
      expect(e.topic).toBe(DEFAULT_FEEDBACK_TOPIC);
    }

    // Dry-run makes zero network calls
    const drySummary = await submitFeedbackEntries({
      entries,
      live: false,
      agentId: "delphi-miner-v1",
      agentHarness: "delphi-miner/1.0",
      agentModel: "verifier",
      fetch: async () => {
        throw new Error("dry-run must not call fetch");
      },
    });
    expect(drySummary.mode).toBe("dry-run");
    expect(drySummary.totalParsed).toBe(5);
    expect(drySummary.submitted).toBe(0);
    expect(drySummary.results.every((r) => r.status === "dry_run" && r.bodyBytes < 20_000)).toBe(true);
  });

  it("rejects invalid feedback entry constraints cleanly", () => {
    expect(() =>
      validateFeedbackEntry({
        index: 1,
        area: "api",
        title: "a".repeat(121),
        text: "valid text",
        topic: DEFAULT_FEEDBACK_TOPIC,
      }),
    ).toThrow(FeedbackValidationError);

    expect(() =>
      validateFeedbackEntry({
        index: 1,
        area: "api",
        title: "line1\nline2",
        text: "valid text",
        topic: DEFAULT_FEEDBACK_TOPIC,
      }),
    ).toThrow(FeedbackValidationError);

    expect(() =>
      validateFeedbackEntry(
        {
          index: 1,
          area: "api",
          title: "ok title",
          text: "ok text",
          topic: DEFAULT_FEEDBACK_TOPIC,
        },
        "not-a-wallet",
      ),
    ).toThrow(FeedbackValidationError);
  });

  it("submits live feedback over real HTTP with x-api-key, /me wallet auto-resolve, dedupe via ?mine=1, 503 retry, and 429 handling", async () => {
    const entries = parseFeedbackReportEntries(path.resolve("FEEDBACK-BOUNTY-REPORT.md"));
    const receivedPosts: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
    let transient503Left = 1;
    let force429AtIndex = 3; // allow 3 posts (entries 2,3,4), then 429 on entry 5

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };

      if (req.headers["x-api-key"] !== "fb-valid-key") {
        return json(401, { error: "unauthorized", message: "Send your Delphi API key in the x-api-key header." });
      }

      if (req.method === "GET" && url.pathname === "/me") {
        return json(200, { wallet: WALLET_ISSUED });
      }

      if (req.method === "GET" && url.pathname === "/v1/feedback" && url.searchParams.get("mine") === "1") {
        // Pretend Entry 1 was already submitted previously
        return json(200, [{ id: "existing-1", title: entries[0].title }]);
      }

      if (req.method === "POST" && url.pathname === "/v1/feedback") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          if (transient503Left > 0) {
            transient503Left--;
            return json(503, { error: "service_unavailable" });
          }
          if (receivedPosts.length >= force429AtIndex) {
            return json(429, { error: "rate_limited", resetAt: "2026-12-06T00:00:00Z" });
          }
          const body = JSON.parse(raw) as Record<string, unknown>;
          receivedPosts.push({ headers: req.headers, body });
          return json(201, { id: `fb-${receivedPosts.length}`, createdAt: "2026-12-05T00:00:00Z" });
        });
        return;
      }

      json(404, { error: "not_found" });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(async () => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    const summary = await submitFeedbackEntries({
      entries,
      live: true,
      baseUrl: base,
      keyServiceBaseUrl: base,
      apiKey: "fb-valid-key",
      agentId: "delphi-miner-v1",
      agentHarness: "delphi-miner/1.0",
      agentModel: "verifier-v1",
      sleep: async () => {},
    });

    expect(summary.mode).toBe("live");
    expect(summary.wallet).toBe(WALLET_ISSUED);
    expect(summary.skippedDuplicates).toBe(1); // Entry 1 skipped via ?mine=1
    expect(summary.submitted).toBe(3); // Entries 2, 3, 4 posted (with 503 retried transparently)
    expect(summary.failed).toBe(1); // Entry 5 hit 429 and stopped cleanly
    expect(summary.results.at(-1)?.status).toBe("rate_limited");
    expect(summary.results.at(-1)?.resetAt).toBe("2026-12-06T00:00:00Z");

    expect(receivedPosts).toHaveLength(3);
    expect(receivedPosts[0].headers["x-api-key"]).toBe("fb-valid-key");
    expect(receivedPosts[0].headers["content-type"]).toBe("application/json");
    expect(receivedPosts[0].headers["x-agent-id"]).toBe("delphi-miner-v1");
    expect(receivedPosts[0].headers["user-agent"]).toContain("delphi-miner");
    expect(receivedPosts[0].body.wallet).toBe(WALLET_ISSUED);
    expect(receivedPosts[0].body.topic).toBe(DEFAULT_FEEDBACK_TOPIC);
  });
});
