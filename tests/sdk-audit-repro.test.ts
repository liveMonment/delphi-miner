import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  DelphiClient,
  EvidenceApiError,
  EvidenceClient,
  SubgraphClient,
} from "@gensyn-ai/gensyn-delphi-sdk";

const SDK_ROOT = path.resolve("node_modules/@gensyn-ai/gensyn-delphi-sdk");

describe("SDK 2.6.2 Audit Reproductions (FEEDBACK-BOUNTY-REPORT.md)", () => {
  it("F1: retrySubmission() is typed as Submission, but OpenAPI 202 returns only { id, requestId }", async () => {
    const dts = fs.readFileSync(path.join(SDK_ROOT, "dist/client/evidence.d.ts"), "utf8");
    // Published .d.ts declares Submission as the return payload
    expect(dts).toContain("retrySubmission(id: string): Promise<EvidenceResult<Submission>>;");

    // Against an OpenAPI-compliant 202 response (`{ id, requestId }`, additionalProperties: false),
    // `data.status` and `data.markets` are undefined at runtime despite TypeScript's guarantee!
    const client = new EvidenceClient({
      baseUrl: "https://delphi.fyi/v1",
      apiKey: "test-key",
      fetch: async () =>
        new Response(
          JSON.stringify({ id: "sub-123", requestId: "00000000-0000-0000-0000-000000000000" }),
          { status: 202, headers: { "content-type": "application/json", Location: "/v1/submissions/sub-123" } },
        ),
    });

    const { data } = await client.retrySubmission("sub-123");
    expect(data.id).toBe("sub-123");
    // Runtime mismatch vs Submission type:
    expect(data.status).toBeUndefined();
    expect(data.markets).toBeUndefined();
    expect(() => data.markets.map((m) => m.marketAddress)).toThrow(TypeError);
  });

  it("F2: OpenAPI 1.0.0 schema drift & missing RateLimitName root export in dist/*.d.ts", () => {
    const evidenceDts = fs.readFileSync(path.join(SDK_ROOT, "dist/client/evidence.d.ts"), "utf8");
    const indexDts = fs.readFileSync(path.join(SDK_ROOT, "dist/index.d.ts"), "utf8");

    // 1. marketAddress is still optional in SubmitEvidenceParams despite required 400 in OpenAPI 1.0.0
    expect(evidenceDts).toContain("marketAddress?: string;");
    // 2. RateLimitName is defined in evidence.d.ts but omitted from root index.d.ts exports
    expect(evidenceDts).toContain("export type RateLimitName =");
    expect(indexDts).not.toContain("RateLimitName");
    // 3. Required live OpenAPI 1.0.0 fields missing from SDK types
    expect(evidenceDts).not.toContain("standing");
    expect(evidenceDts).not.toContain("duplicateRefundsLeft");
    expect(evidenceDts).not.toContain("duplicateRefundsResetAt");
    expect(evidenceDts).not.toContain("voidReason");
    expect(evidenceDts).not.toContain("refunded");
    // 4. Live OpenAPI 1.0.0 error codes missing from EvidenceErrorCode
    expect(evidenceDts).not.toContain('"access_pending"');
    expect(evidenceDts).not.toContain('"registration_incomplete"');
    expect(evidenceDts).not.toContain('"not_registered"');
    expect(evidenceDts).not.toContain('"not_retryable"');
  });

  it("F3a: EvidenceClient.request() silently returns { data: undefined } on HTTP 200 HTML response", async () => {
    const client = new EvidenceClient({
      baseUrl: "https://delphi.fyi",
      apiKey: "test-key",
      fetch: async () =>
        new Response("<!doctype html><html><body>Delphi</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    });

    const result = await client.getTerms();
    expect(result.data).toBeUndefined();
    // Downstream callers like waitForSubmission immediately hit TypeError reading res.data.status:
    await expect(client.waitForSubmission("s1", { timeoutMs: 1000 })).rejects.toThrow(TypeError);
  });

  it("F3b: EvidenceClient.request() misclassifies non-JSON HTTP 429 & 403 WAF errors", async () => {
    const client429 = new EvidenceClient({
      baseUrl: "https://delphi.fyi/v1",
      apiKey: "test-key",
      fetch: async () =>
        new Response("Too Many Requests", {
          status: 429,
          headers: { "content-type": "text/plain", "Retry-After": "15" },
        }),
    });

    const err429 = await client429.getTerms().catch((e) => e);
    expect(err429).toBeInstanceOf(EvidenceApiError);
    expect(err429.status).toBe(429);
    // Bug: misclassified as server_error with retryable=false despite HTTP 429 + Retry-After: 15!
    expect(err429.code).toBe("server_error");
    expect(err429.retryable).toBe(false);
    expect(err429.retryAfterSeconds).toBe(15);

    const client403 = new EvidenceClient({
      baseUrl: "https://delphi.fyi/v1",
      apiKey: "test-key",
      fetch: async () =>
        new Response("<html><body>Cloudflare WAF block</body></html>", {
          status: 403,
          headers: { "content-type": "text/html" },
        }),
    });

    const err403 = await client403.getTerms().catch((e) => e);
    expect(err403).toBeInstanceOf(EvidenceApiError);
    expect(err403.status).toBe(403);
    // Bug: WAF 403 HTML misclassified as server_error instead of forbidden
    expect(err403.code).toBe("server_error");
  });

  it("F4a: waitForSubmission() throws premature timeout in <50ms when Retry-After exceeds timeoutMs", async () => {
    const client = new EvidenceClient({
      baseUrl: "https://delphi.fyi/v1",
      apiKey: "test-key",
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "s1",
            createdAt: "2026-12-04T00:00:00Z",
            agentId: null,
            note: null,
            links: [],
            files: [],
            status: "queued",
            markets: [],
          }),
          { status: 200, headers: { "content-type": "application/json", "Retry-After": "30" } },
        ),
    });

    const start = Date.now();
    await expect(client.waitForSubmission("s1", { timeoutMs: 5_000 })).rejects.toThrow(
      "Timed out waiting for submission s1",
    );
    // Bug: threw immediately instead of waiting up to 5,000ms
    expect(Date.now() - start).toBeLessThan(200);
  });

  it("F4b: waitForSubmission() spins in a 1ms loop on negative Retry-After bypassing defaultIntervalMs", async () => {
    let calls = 0;
    const client = new EvidenceClient({
      baseUrl: "https://delphi.fyi/v1",
      apiKey: "test-key",
      fetch: async () => {
        calls++;
        const status = calls >= 4 ? "judged" : "queued";
        return new Response(
          JSON.stringify({
            id: "s1",
            createdAt: "2026-12-04T00:00:00Z",
            agentId: null,
            note: null,
            links: [],
            files: [],
            status,
            markets: [],
          }),
          { status: 200, headers: { "content-type": "application/json", "Retry-After": "-10" } },
        );
      },
    });

    const start = Date.now();
    const res = await client.waitForSubmission("s1", { timeoutMs: 5_000, defaultIntervalMs: 500 });
    expect(res.data.status).toBe("judged");
    expect(calls).toBe(4);
    // Bug: 3 sleeps should have taken >= 1,500ms (defaultIntervalMs=500), instead spun in <250ms!
    expect(Date.now() - start).toBeLessThan(250);
  });

  it("F4c: waitForSubmission() sleeps full Retry-After when signal aborts immediately after getSubmission settles", async () => {
    const ac = new AbortController();
    let resolveText!: (v: string) => void;
    const fakeResp = {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json", "Retry-After": "1" }),
      text: () => new Promise<string>((r) => { resolveText = r; }),
    } as unknown as Response;

    const client = new EvidenceClient({
      baseUrl: "https://delphi.fyi/v1",
      apiKey: "test-key",
      fetch: async () => fakeResp,
    });
    const origGetSub = client.getSubmission.bind(client);
    client.getSubmission = (id, sig) => {
      const p = origGetSub(id, sig);
      p.then(() => ac.abort(new Error("post-resolve-abort")));
      return p;
    };

    const start = Date.now();
    const waitP = client.waitForSubmission("s1", { timeoutMs: 10_000, signal: ac.signal });
    await Promise.resolve();
    resolveText(
      JSON.stringify({
        id: "s1",
        createdAt: "2026-12-04T00:00:00Z",
        agentId: null,
        note: null,
        links: [],
        files: [],
        status: "queued",
        markets: [],
      }),
    );

    await expect(waitP).rejects.toThrow("post-resolve-abort");
    // Bug: slept ~1,000ms (the entire Retry-After) instead of rejecting immediately!
    expect(Date.now() - start).toBeGreaterThanOrEqual(850);
  });

  it("F5: SubgraphClient does not lowercase marketProxy and interpolates raw strings into GraphQL", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { gatewayBuys: [], gatewaySells: [] } }), { status: 200 }),
    );
    try {
      const sg = new SubgraphClient("https://subgraph.test/gn");
      const mixedCase = "0xC07aD5960d1c779680a894bd62e529a9a37c954a";
      await sg.getMarketTrades(mixedCase, { first: 5 });

      const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      const payload = JSON.parse(init.body as string) as { query: string; variables?: unknown };
      // Bug: uppercase characters preserved verbatim (Goldsky indexes lowercase Bytes) & no GraphQL variables
      expect(payload.query).toContain(`marketProxy: "${mixedCase}"`);
      expect(payload.variables).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("F6: @coinbase/cdp-sdk is a hard dependency and importing EvidenceClient runs dotenv.config()", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(SDK_ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      exports?: Record<string, unknown>;
    };
    const readme = fs.readFileSync(path.join(SDK_ROOT, "README.md"), "utf8");

    expect(readme).toContain("`@coinbase/cdp-sdk` is a peer dependency");
    expect(pkg.dependencies?.["@coinbase/cdp-sdk"]).toBeDefined();
    expect(pkg.peerDependencies?.["@coinbase/cdp-sdk"]).toBeUndefined();
    expect(pkg.exports?.["./evidence"]).toBeUndefined();

    // Verify top-level dotenv.config() side effect on import of EvidenceClient alone
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-dotenv-repro-"));
    try {
      fs.writeFileSync(path.join(tmpDir, ".env"), "DELPHI_REPRO_CANARY=loaded_at_import\n");
      const sdkEntryUrl = pathToFileURL(path.join(SDK_ROOT, "dist/index.js")).href;
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { EvidenceClient } from "${sdkEntryUrl}"; console.log(process.env.DELPHI_REPRO_CANARY + ":" + typeof EvidenceClient);`,
        ],
        { cwd: tmpDir, encoding: "utf8" },
      );
      expect(out.trim()).toBe("loaded_at_import:function");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("F7: DelphiClient crashes on empty DELPHI_NETWORK, caches rejected getSigner(), and strips apiBaseUrl subpath", async () => {
    const prevNetwork = process.env.DELPHI_NETWORK;
    try {
      process.env.DELPHI_NETWORK = "";
      expect(() => new DelphiClient()).toThrow(TypeError);
    } finally {
      if (prevNetwork === undefined) delete process.env.DELPHI_NETWORK;
      else process.env.DELPHI_NETWORK = prevNetwork;
    }

    // Permanently poisoned signerPromise cache
    const dc = new DelphiClient({ network: "testnet", signerType: "private_key" });
    await expect(dc.getSigner()).rejects.toThrow("Requires privateKey");
    (dc as unknown as { privateKey: `0x${string}` }).privateKey =
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    // Even after fixing the transient failure, getSigner() still rejects with the cached promise!
    await expect(dc.getSigner()).rejects.toThrow("Requires privateKey");

    // apiGet subpath stripping
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ markets: [] }), { status: 200 }),
    );
    try {
      const apiClient = new DelphiClient({
        network: "mainnet",
        apiBaseUrl: "https://proxy.example.com/delphi/v2",
        apiKey: "k",
      });
      await apiClient.listMarkets();
      expect(fetchSpy.mock.calls[0][0]).toBe("https://proxy.example.com/markets");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("F8: Windows pathToFileURL drive-letter casing breaks strict equality used by evidence-starter", () => {
    if (process.platform === "win32") {
      const lower = pathToFileURL("d:\\example\\agent.ts").href;
      const upper = pathToFileURL("D:\\example\\agent.ts").href;
      expect(lower).not.toBe(upper);
    } else {
      expect(new URL("/markets.json", "https://site.test/arena").toString()).toBe(
        "https://site.test/markets.json",
      );
    }
    // Cross-platform subpath stripping in `new URL("/markets.json", siteUrl)`
    expect(new URL("/markets.json", "https://site.test/arena/").toString()).toBe(
      "https://site.test/markets.json",
    );
  });
});
