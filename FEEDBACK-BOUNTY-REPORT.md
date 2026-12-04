# Gensyn Delphi SDK (`@gensyn-ai/gensyn-delphi-sdk@2.6.2`) & Evidence API v1 — Engineering Audit & Feedback Bounty Dossier

> **Audit Target:** `@gensyn-ai/gensyn-delphi-sdk@2.6.2` (`gensyn-ai/gensyn-delphi-sdk` @ commit `b639f06a29f0143ae23f58038324accce4c31cf1`)
> **Live Contract Baseline:** `GET https://delphi.fyi/v1/openapi.json` (`X-Contract-Version: 1.0.0`, fetched `2026-12-04 UTC`), `GET https://competition.delphi.fyi/markets.json` (90 markets, fetched `2026-12-04 UTC`), and Goldsky mainnet subgraph (`delphi-mainnet-autoset/1.0.0/gn`)
> **Runtime Verified On:** Node `v24.19.0`, pnpm `v12.11.2`, TypeScript `5.9.3`, Windows 11 x64
> **Automated Reproduction Suite:** Run `pnpm run audit:repro` inside `apps/delphi-miner/` (executes `tests/sdk-audit-repro.test.ts` directly against installed `@gensyn-ai/gensyn-delphi-sdk@2.6.2`)
> **Exclusions:** Known GitHub Issue [#5](https://github.com/gensyn-ai/gensyn-delphi-sdk/issues/5) (Mainnet LMSR gateway routing) is intentionally excluded and not re-reported here.

---

## Executive Summary

A line-by-line source audit of `@gensyn-ai/gensyn-delphi-sdk@2.6.2` cross-referenced against the live Evidence API OpenAPI 3.1 contract (`https://delphi.fyi/v1/openapi.json`), live mainnet Goldsky subgraph, and `gensyn-ai/gensyn-delphi-skills` surfaced **9 reproducible engineering defects** (3 High, 4 Medium, 2 Low/DX). Every single finding below was empirically reproduced against the published npm package `@gensyn-ai/gensyn-delphi-sdk@2.6.2` and verified with deterministic unit tests in `tests/sdk-audit-repro.test.ts`.

| ID | Severity | Area | Summary | Exact SDK Location | Repro Verified |
| :---: | :---: | :--- | :--- | :--- | :---: |
| **F1** | **HIGH** | `api` (SDK) | `retrySubmission()` is typed as returning full `Submission`, but live OpenAPI `202` returns only `{ id, requestId }` (`additionalProperties: false`) -> runtime `TypeError` | `src/client/evidence.ts:220-222` (`dist/client/evidence.d.ts`) | `tests/sdk-audit-repro.test.ts` |
| **F2** | **HIGH** | `api` (SDK) | Extensive live OpenAPI 1.0.0 type/schema drift (`SubmitEvidenceParams.marketAddress` optional despite required 400; `standing`, `duplicateRefundsLeft`, `voidReason`, `refunded`, `message`, 4 error codes missing; `RateLimitName` not re-exported) | `src/client/evidence.ts:7-121`, `src/index.ts:74-88` | `tests/sdk-audit-repro.test.ts` |
| **F3** | **HIGH** | `api` (SDK) | `EvidenceClient.request()` silently returns `{ data: undefined }` on HTTP 200 non-JSON bodies AND misclassifies non-JSON HTTP 429/403 (WAF/CDN) as `code: "server_error"`, `retryable: false` | `src/client/evidence.ts:297-319` | `tests/sdk-audit-repro.test.ts` |
| **F4** | **MEDIUM-HIGH** | `api` (SDK) | `waitForSubmission()` has 3 control-flow bugs: (a) premature 0ms timeout when `Retry-After` > remaining window; (b) negative `Retry-After` tight 1ms spin loop burning `call_rate`; (c) post-resolve abort race sleeps full `Retry-After` | `src/client/evidence.ts:169-173, 244-269` | `tests/sdk-audit-repro.test.ts` |
| **F5** | **MEDIUM-HIGH** | `markets` / `api` (SDK) | `SubgraphClient.getMarketTrades()` & `getMarketSettlement()` silently return empty `[]` for EIP-55 checksummed/mixed-case addresses (verified LIVE on mainnet Goldsky) and use raw GraphQL string interpolation | `src/client/subgraph.ts:83-161` | Live Goldsky + `tests/sdk-audit-repro.test.ts` |
| **F6** | **MEDIUM** | `api` (Packaging) | `@coinbase/cdp-sdk` is in `dependencies` instead of optional `peerDependencies` (contradicting `README.md:366` & `signer.ts:96`), dragging 43 `@solana/*` packages + deprecated `axios-retry@4.5.0`; importing `EvidenceClient` runs `dotenv.config()` side effect | `package.json:20-25, 53-57`, `src/client/DelphiClient.ts:54`, `src/index.ts:2` | `tests/sdk-audit-repro.test.ts` |
| **F7** | **MEDIUM** | `api` (SDK) | `DelphiClient` crashes with uncaught `TypeError` on `DELPHI_NETWORK=""`, permanently caches rejected `getSigner()` promise after transient init failure, and strips `apiBaseUrl` path prefixes in `apiGet()` | `src/client/DelphiClient.ts:223-250, 299-304, 852` | `tests/sdk-audit-repro.test.ts` |
| **F8** | **LOW-MED** | `docs` / `api` | `examples/evidence-starter/agent.ts` CLI guard breaks silently on Windows drive-letter casing (`d:\` vs `D:\`), `new URL("/markets.json", siteUrl)` strips path prefixes, and `pickMarkets()` ignores `evidenceOpen` & `potsRemaining` | `examples/evidence-starter/agent.ts:29-33, 56, 104` | `tests/sdk-audit-repro.test.ts` |
| **F9** | **LOW-MED** | `docs` | Cross-doc drift between `gensyn-delphi-skills` and live OpenAPI/markets: `evidence-api.md:82` states rejected responses have no `refunded` field (contradicting OpenAPI 200 schema); `competition.md:409` omits live `potsRemaining` & `evidenceOpen` fields | `gensyn-delphi-skills/reference/evidence-api.md:82`, `competition.md:409` | Verified live `2026-12-04 UTC` |

---

## Detailed Engineering Findings & Concrete Fix Diffs

### F1 [HIGH] — `EvidenceClient.retrySubmission()` Return Type Contradicts Live OpenAPI `POST /v1/submissions/{id}/retry` Contract

**Exact Locations:**
- SDK source: `src/client/evidence.ts:220-222`
- Published npm types: `node_modules/@gensyn-ai/gensyn-delphi-sdk/dist/client/evidence.d.ts`
- SDK test masking the bug: `tests/client/evidence.test.ts:154` (mocks `202` with full `sub("queued")` instead of `{ id, requestId }`)
- Live contract: `GET https://delphi.fyi/v1/openapi.json` -> `paths["/submissions/{id}/retry"].post.responses["202"]`

**What Happens vs. Expected:**
In `@gensyn-ai/gensyn-delphi-sdk@2.6.2`:
```ts
retrySubmission(id: string): Promise<EvidenceResult<Submission>> {
  return this.request("POST", `/submissions/${encodeURIComponent(id)}/retry`);
}
```
However, the live Evidence API OpenAPI schema (`X-Contract-Version: 1.0.0`, `additionalProperties: false`) returns **only** `{ id: string, requestId: string }`:
```json
{
  "type": "object",
  "properties": {
    "id": { "type": "string" },
    "requestId": { "type": "string", "format": "uuid" }
  },
  "required": ["id", "requestId"],
  "additionalProperties": false
}
```
**Impact:** TypeScript guarantees callers that `retried.data.status` is a `SubmissionStatus` and `retried.data.markets` is a `SubmissionMarket[]`. Against the real API, both are `undefined`. Any agent doing `retried.data.markets.map(...)` or checking `retried.data.status === "queued"` throws a runtime `TypeError` or takes the wrong branch with zero TypeScript warning.

**Reproduction Command:**
```bash
pnpm run audit:repro -- -t "F1:"
```

**Concrete Fix Diff (`src/client/evidence.ts` & `src/index.ts`):**
```diff
+export interface RetrySubmissionResponse {
+  id: string;
+  requestId: string;
+}
+
-  retrySubmission(id: string): Promise<EvidenceResult<Submission>> {
+  retrySubmission(id: string): Promise<EvidenceResult<RetrySubmissionResponse>> {
     return this.request("POST", `/submissions/${encodeURIComponent(id)}/retry`);
   }
```
*(And re-export `RetrySubmissionResponse` from `src/index.ts` and update `tests/client/evidence.test.ts:154` to mock `{ id: "s1", requestId: "00000000-0000-0000-0000-000000000000" }`.)*

---

### F2 [HIGH] — Severe Live OpenAPI 1.0.0 Type Drift & Missing Public Export (`RateLimitName`) in `EvidenceClient`

**Exact Locations:**
- `src/client/evidence.ts:7-121` (`SubmissionMarket`, `Submission`, `EntryState`, `EvidenceLimits`, `SubmitEvidenceParams`, `EvidenceTerms`, `TermsAcceptance`, `EvidenceErrorCode`, `RateLimitName`)
- `src/index.ts:74-88` (missing `RateLimitName` export)
- Live contract: `GET https://delphi.fyi/v1/openapi.json` (`X-Contract-Version: 1.0.0`)

**Machine-Verified Drift Table (SDK `2.6.2` vs. Live OpenAPI `1.0.0`):**

| SDK Type / Symbol | Live OpenAPI `1.0.0` Contract | SDK `2.6.2` (`dist/client/evidence.d.ts`) | Practical Impact on Agents |
| :--- | :--- | :--- | :--- |
| `SubmitEvidenceParams.marketAddress` | **`required: ["marketAddress"]`, `minLength: 1`** (required since 2026-11-30; omitting always fails with `400 invalid_request`) | `marketAddress?: string` (optional) | Compiles cleanly with no `marketAddress` and fails at runtime with HTTP 400 (wasting 1 call-rate bucket token) |
| `EvidenceLimits` (`GET /v1/limits`) | Required: `duplicateRefundsLeft: integer`, `duplicateRefundsResetAt: string \| null`, `standing: AccountStanding` | **All 3 missing** | Strict TS agents cannot read their tier (`restricted` vs `standard`), `restrictedReasons`, `strikes`, or `duplicateRefundsLeft` without `as any` casts |
| `EntryState` (`GET /v1/markets/{m}/entry-state`) | Required: `standing: AccountStanding`, `requestId: string`; `reason` enum (`"closed" \| "blocked" \| "cap_reached" \| "rate_limited" \| "not_open" \| "terms_not_accepted"`) | Missing `standing` & `requestId`; `reason?: string` | Cannot inspect account tier/standing or exhaustively switch on `entry.reason` |
| `Submission` | Optional: `message?: string`, `refunded?: boolean`; Required on single-object endpoints: `requestId: string` | **All 3 missing** | Agents inspecting `200 rejected` cannot read `data.message` or `data.refunded` in strict TS |
| `SubmissionMarket` | Optional: `refunded?: boolean`; `bounty.voidReason?: "near_duplicate" \| "later_information" \| "admin"` | **Both missing** | Agents cannot distinguish `near_duplicate` voids from `admin` voids or detect whether a `duplicate` verdict refunded their market slot |
| `EvidenceErrorCode` | Includes `"access_pending"`, `"registration_incomplete"`, `"not_registered"`, `"not_retryable"` (plus `403 "no_delphi_account"` in `key-recovery.md`) | **All 4 missing** | Exhaustive error switches miss onboarding `404 access_pending` (retryable!) and `409 not_retryable` |
| `RateLimitName` | Used in `EvidenceApiError.limit: RateLimitName \| string \| null` | Defined in `src/client/evidence.ts:121`, **NOT exported from `src/index.ts:74-88`** | Consumers importing from `@gensyn-ai/gensyn-delphi-sdk` get TS2305 if importing `RateLimitName` |
| `EvidenceTerms`, `TermsAcceptance`, `listSubmissions` data | All include required `requestId: string` in response JSON | Omitted from TS interfaces | Callers cannot type-safely read `data.requestId` |

**Concrete Fix Diff (`src/client/evidence.ts` & `src/index.ts`):**
```diff
+export type AccountTier = "blocked" | "restricted" | "standard" | "trusted" | "expert" | "oracle";
+export type RestrictedReason = "low_yield" | "negative_reputation" | "thresholds_changed";
+export type EntryBlockReason = "closed" | "blocked" | "cap_reached" | "rate_limited" | "not_open" | "terms_not_accepted";
+export type BountyVoidReason = "near_duplicate" | "later_information" | "admin";
+
+export interface AccountStanding {
+  tier: AccountTier;
+  submissionsPerMarket: number;
+  restrictedReasons: RestrictedReason[];
+  yield: { judgedPairs: number; windowPairs: number; minPairs: number; value: number; floor: number };
+  reputation: { settledPairs: number; minSettled: number; value: number; floor: number };
+  strikes: { inWindow: number; windowSeconds: number; blockAt: number };
+}

 export interface SubmissionMarket {
   marketAddress: string;
   status: string;
   verdict: string | null;
   reason: string | null;
+  refunded?: boolean;
-  bounty: { amount: string; state: "held" | "paid" | "voided" | "none" } | null;
+  bounty: { amount: string; state: "held" | "paid" | "voided" | "none"; voidReason?: BountyVoidReason } | null;
   settlementUpTo: string | null;
   zeroPayReason?: "daily_cap" | "pot_empty" | "below_minimum";
 }

 export interface Submission {
   ...
   code?: string;
+  message?: string;
+  refunded?: boolean;
+  requestId?: string;
   ...
 }

 export interface EntryState {
   canSubmit: boolean;
-  reason?: string;
+  reason?: EntryBlockReason | string;
   remainingOnMarket: number;
   judgementPotRemainingBaseUnits: string;
   restricted?: boolean;
   rateLimit: { resetAt: string };
+  standing: AccountStanding;
+  requestId: string;
 }

 export interface EvidenceLimits {
   ...
+  duplicateRefundsLeft: number;
+  duplicateRefundsResetAt: string | null;
+  standing: AccountStanding;
   requestId: string;
 }

 export interface SubmitEvidenceParams {
   ...
-  marketAddress?: string;
+  marketAddress: string;
 }

 export type EvidenceErrorCode =
   | "invalid_request"
   | "unauthorized"
   | "terms_not_accepted"
   | "forbidden"
   | "not_found"
   | "market_not_found"
+  | "access_pending"
+  | "registration_incomplete"
+  | "not_registered"
+  | "not_retryable"
   | "idempotency_conflict"
   | "rate_limited"
   | "cap_reached"
   | "server_error";
```
And in `src/index.ts:74-88`, re-export `RateLimitName`, `AccountStanding`, `AccountTier`, `RestrictedReason`, `EntryBlockReason`, `BountyVoidReason`, and `RetrySubmissionResponse`.

---

### F3 [HIGH] — `EvidenceClient.request()` Silently Returns `{ data: undefined }` on HTTP 200 Non-JSON and Misclassifies Non-JSON 429/403 Errors

**Exact Location:** `src/client/evidence.ts:297-319`
```ts
const text = await res.text();
let json: ... | undefined;
try { json = text ? JSON.parse(text) : undefined; } catch { /* non-JSON body */ }
if (!res.ok) {
  const e = json?.error;
  const args = [
    res.status,
    e?.code ?? "server_error",
    e?.message ?? `Evidence API request failed (${res.status}): ${text.slice(0, 200)}`,
    e?.retryable ?? res.status >= 500,
    ...
  ] as const;
  ...
  throw new EvidenceApiError(...args);
}
return { data: json as T, meta };
```

**Two Distinct Failure Modes Reproduced:**
1. **HTTP 200 non-JSON returns `{ data: undefined }` without throwing:** If a caller misconfigures `baseUrl` (e.g. `https://delphi.fyi` instead of `https://delphi.fyi/v1`), or hits a proxy/CDN HTML login/interstitial page with HTTP `200 text/html`, `JSON.parse` fails silently and `request()` resolves `{ data: undefined, meta }`. Downstream code (such as `waitForSubmission` line 260 reading `res.data.status`) crashes with an opaque `TypeError: Cannot read properties of undefined (reading 'status')`.
2. **Non-JSON HTTP 429 & 403 WAF responses get misclassified:**
   - When Cloudflare WAF blocks a multipart upload with HTTP `403` HTML (explicitly documented in `reference/evidence-api.md:121`), `json` is `undefined`, so `EvidenceApiError.code` becomes `"server_error"` instead of `"forbidden"`.
   - Worse, when an edge proxy/CDN returns HTTP `429 Too Many Requests` as plain text/HTML with `Retry-After: 15`, `EvidenceClient` sets **`code: "server_error"` AND `retryable: false`** (because `res.status >= 500` is `false` for `429`!). Any retry layer checking `err.retryable` aborts permanently instead of waiting `err.retryAfterSeconds`.

**Concrete Fix Diff (`src/client/evidence.ts:297-320`):**
```diff
     const text = await res.text();
     type Terms = { version: string; url: string };
     let json: { error?: { code?: string; message?: string; retryable?: boolean; retryAfterSeconds?: number; field?: string; terms?: Terms; limit?: string }; terms?: Terms; requestId?: string } | undefined;
+    let parseError: unknown;
-    try { json = text ? JSON.parse(text) : undefined; } catch { /* non-JSON body */ }
+    try { json = text ? JSON.parse(text) : undefined; } catch (err) { parseError = err; }
     if (!res.ok) {
       const e = json?.error;
+      const fallbackCode: EvidenceErrorCode =
+        res.status === 429 ? "rate_limited"
+        : res.status === 401 ? "unauthorized"
+        : res.status === 403 ? "forbidden"
+        : res.status === 404 ? "not_found"
+        : res.status === 400 ? "invalid_request"
+        : "server_error";
       const args = [
         res.status,
-        e?.code ?? "server_error",
+        e?.code ?? fallbackCode,
         e?.message ?? `Evidence API request failed (${res.status}): ${text.slice(0, 200)}`,
-        e?.retryable ?? res.status >= 500,
+        e?.retryable ?? (res.status >= 500 || res.status === 429),
         e?.retryAfterSeconds ?? meta.retryAfterSeconds ?? null,
         e?.field ?? null,
         json?.requestId ?? meta.requestId,
         meta,
         e?.limit ?? null,
       ] as const;
       const terms = e?.terms ?? json?.terms;
       if (res.status === 403 && e?.code === "terms_not_accepted" && terms) throw new TermsNotAcceptedError(terms, ...args);
       throw new EvidenceApiError(...args);
     }
+    if (parseError || json === undefined) {
+      throw new EvidenceApiError(
+        res.status,
+        "server_error",
+        `Evidence API returned non-JSON response (${res.status}): ${text.slice(0, 200)}`,
+        false,
+        meta.retryAfterSeconds ?? null,
+        null,
+        meta.requestId,
+        meta,
+      );
+    }
     return { data: json as T, meta };
```

---

### F4 [MEDIUM-HIGH] — Three Control-Flow Bugs in `EvidenceClient.waitForSubmission()`

**Exact Location:** `src/client/evidence.ts:169-173, 244-269`

1. **Premature 0ms timeout when `Retry-After` exceeds remaining `timeoutMs` (line 262):**
   ```ts
   const wait = (res.meta.retryAfterSeconds ?? 0) * 1000 || (opts.defaultIntervalMs ?? 2000);
   if (Date.now() + wait > deadline) throw timedOut();
   ```
   If the server returns `Retry-After: 30` (normal during busy judging queues) and remaining budget is 25s (e.g., `timeoutMs: 60_000` at t=35s, or `timeoutMs: 5_000` on poll 1), `waitForSubmission` throws `"Timed out waiting for submission ..."` **immediately** instead of waiting or checking once near the deadline. Repro confirmed `timeoutMs: 5000` with `Retry-After: 30` throws in **0 ms**.
2. **Negative `Retry-After` triggers tight 1ms spin loop burning `call_rate` (lines 171-172, 261):**
   `num()` accepts negative finite numbers (`Number.isFinite(-10) === true`). Then `(-10) * 1000 = -10000` is truthy, bypasses `defaultIntervalMs`, makes `Date.now() + (-10000) > deadline` false, emits Node's `TimeoutNegativeWarning`, and clamps `setTimeout` to 1ms — firing 5 polls in 34ms instead of honoring `defaultIntervalMs: 500`! (Also, RFC 9110 HTTP-date `Retry-After` headers return `undefined` from `num()`.)
3. **Post-resolve abort race sleeps the full `Retry-After` window (lines 263-267):**
   ```ts
   await new Promise<void>((resolve, reject) => {
     const onAbort = () => { clearTimeout(t); reject(opts.signal!.reason); };
     const t = setTimeout(() => { opts.signal?.removeEventListener("abort", onAbort); resolve(); }, wait);
     opts.signal?.addEventListener("abort", onAbort, { once: true });
   });
   ```
   Because `opts.signal?.aborted` is not checked inside the sleep `Promise` before calling `addEventListener`, an abort firing right as `getSubmission()` resolves leaves `opts.signal.aborted === true`, so `"abort"` never fires and the coroutine sleeps the entire `Retry-After` window (reproduced: **1,010 ms** sleep for `Retry-After: 1`; up to 60s in production!).
4. **Operational DX note:** Default `timeoutMs` is `300_000` (5 min), whereas `reference/evidence.md:286` and `scripts/evidence.ts:268` both advise polling up to **30 minutes** when the queue is busy, and `waitForSubmission` aborts immediately on a single transient `429 call_rate` or `503 server_error` poll.

**Concrete Fix Diff (`src/client/evidence.ts:261-268`):**
```diff
-      const wait = (res.meta.retryAfterSeconds ?? 0) * 1000 || (opts.defaultIntervalMs ?? 2000);
-      if (Date.now() + wait > deadline) throw timedOut();
+      const retryMs =
+        res.meta.retryAfterSeconds !== undefined && res.meta.retryAfterSeconds > 0
+          ? res.meta.retryAfterSeconds * 1000
+          : 0;
+      const wait = retryMs || (opts.defaultIntervalMs ?? 2000);
+      const remaining = deadline - Date.now();
+      if (remaining <= 0) throw timedOut();
+      const sleepMs = Math.min(wait, remaining);
       await new Promise<void>((resolve, reject) => {
+        if (opts.signal?.aborted) return reject(opts.signal.reason);
         const onAbort = () => { clearTimeout(t); reject(opts.signal!.reason); };
-        const t = setTimeout(() => { opts.signal?.removeEventListener("abort", onAbort); resolve(); }, wait);
+        const t = setTimeout(() => { opts.signal?.removeEventListener("abort", onAbort); resolve(); }, sleepMs);
         opts.signal?.addEventListener("abort", onAbort, { once: true });
       });
```

---

### F5 [MEDIUM-HIGH] — `SubgraphClient` Silently Returns Empty Results for Checksummed Addresses + Uses Unsanitized GraphQL Interpolation

**Exact Location:** `src/client/subgraph.ts:83-161` (lines `97`, `105`, `143`, `150`, `156`)
```ts
where: { marketProxy: "${marketProxy}" }
```

**Live Mainnet Verification (`2026-12-04 UTC` against `delphi-mainnet-autoset/1.0.0/gn`):**
- Querying live market `0xc07ad5960d1c779680a894bd62e529a9a37c954a` (lowercase) -> **`5` buys, `3` sells**.
- Querying the exact same address with mixed-case / EIP-55 checksum (`0xC07aD5960d1c779680a894bd62e529a9a37c954a`) -> **`0` buys, `0` sells** (no error thrown!).

Because Goldsky / The Graph indexes `Bytes` addresses in lowercase while `viem`, wallets, and block explorers return EIP-55 checksummed addresses, callers passing a checksummed `marketProxy` to `getMarketTrades()` or `getMarketSettlement()` silently see zero trades and zero settlement events. Additionally, interpolating `marketProxy`, `first`, and `skip` directly into the GraphQL query string instead of using GraphQL variables breaks syntax if `marketProxy` contains quotes or `first`/`skip` is non-integer.

**Concrete Fix Diff (`src/client/subgraph.ts`):**
```diff
   async getMarketTrades(
     marketProxy: string,
     params: { first?: number; skip?: number } = {},
   ): Promise<{ buys: SubgraphBuy[]; sells: SubgraphSell[] }> {
-    const first = params.first ?? 100;
-    const skip = params.skip ?? 0;
+    const first = Math.max(0, Math.trunc(params.first ?? 100));
+    const skip = Math.max(0, Math.trunc(params.skip ?? 0));
+    const normalizedProxy = marketProxy.toLowerCase();
 
     const data = await this.query<{
       gatewayBuys: SubgraphBuy[];
       gatewaySells: SubgraphSell[];
-    }>(`{
-      gatewayBuys(
-        first: ${first}, skip: ${skip},
-        orderBy: timestamp_, orderDirection: desc,
-        where: { marketProxy: "${marketProxy}" }
-      ) { ... }
-    }`);
+    }>(
+      `query MarketTrades($marketProxy: Bytes!, $first: Int!, $skip: Int!) {
+        gatewayBuys(first: $first, skip: $skip, orderBy: timestamp_, orderDirection: desc, where: { marketProxy: $marketProxy }) {
+          id block_number timestamp_ transactionHash_ contractId_
+          marketProxy buyer outcomeIdx tokensIn sharesOut
+        }
+        gatewaySells(first: $first, skip: $skip, orderBy: timestamp_, orderDirection: desc, where: { marketProxy: $marketProxy }) {
+          id block_number timestamp_ transactionHash_ contractId_
+          marketProxy seller outcomeIdx sharesIn tokensOut
+        }
+      }`,
+      { marketProxy: normalizedProxy, first, skip },
+    );
```
*(Apply the identical `.toLowerCase()` + GraphQL variables fix to `getMarketSettlement()` lines 125-161.)*

---

### F6 [MEDIUM] — Packaging Contradiction (`@coinbase/cdp-sdk` Forced Dependency) & Import-Time `dotenv.config()` Side Effect

**Exact Locations:**
- `package.json:20-25, 53-57` vs. `README.md:366` and `src/client/signer.ts:96-97`
- `src/client/DelphiClient.ts:54` + `src/index.ts:2`

**Verified Impact:**
1. Both `README.md:366` (*"`@coinbase/cdp-sdk` is a peer dependency only required when using CDP signing. Private key users do not need it installed."*) and `src/client/signer.ts:96-97` state `@coinbase/cdp-sdk` is optional. Yet `package.json:54` declares `"@coinbase/cdp-sdk": "^1.44.1"` under hard **`dependencies`** with no `peerDependencies`. Installing `@gensyn-ai/gensyn-delphi-sdk@2.6.2` solely for pure-REST `EvidenceClient` drags in **43 distinct `@solana/*` packages**, `ws`, `ox`, and deprecated `axios-retry@4.5.0`.
2. Importing `{ EvidenceClient }` from `"@gensyn-ai/gensyn-delphi-sdk"` unconditionally evaluates `src/client/DelphiClient.ts:54` (`dotenvConfig()`), silently mutating `process.env` from `.env` in `process.cwd()` at module load time! Even the SDK's own unit tests (`tests/client/DelphiClient.test.ts:5`, `DelphiClient.gatewayRouting.test.ts:5`, `subgraph.test.ts:276`) had to mock `dotenv` to isolate tests. There is also no `./evidence` subpath export in `package.json` `exports`.

**Concrete Fix Diff (`package.json` & `src/client/DelphiClient.ts`):**
```diff
// package.json
   "exports": {
     ".": {
       "types": "./dist/index.d.ts",
       "import": "./dist/index.js"
+    },
+    "./evidence": {
+      "types": "./dist/client/evidence.d.ts",
+      "import": "./dist/client/evidence.js"
     }
   },
   "dependencies": {
-    "@coinbase/cdp-sdk": "^1.44.1",
     "dotenv": "^16.4.0",
     "viem": "^2.21.0"
+  },
+  "peerDependencies": {
+    "@coinbase/cdp-sdk": "^1.44.1"
+  },
+  "peerDependenciesMeta": {
+    "@coinbase/cdp-sdk": {
+      "optional": true
+    }
   }
```
And move `dotenvConfig()` out of module top-level (or gate it inside `new DelphiClient()` behind an opt-in/opt-out flag) so importing `EvidenceClient` has zero filesystem/env side effects.

---

### F7 [MEDIUM] — `DelphiClient` Resilience Bugs: Empty `DELPHI_NETWORK` Crash, Poisoned `getSigner()` Cache, and `apiGet()` Subpath Stripping

**Exact Locations:**
- `src/client/DelphiClient.ts:223-250`
- `src/client/DelphiClient.ts:299-304`
- `src/client/DelphiClient.ts:852`

**Three Verified Defects:**
1. **Uncaught `TypeError` on `DELPHI_NETWORK=""` (lines 223-248):** `config?.network ?? (process.env.DELPHI_NETWORK as Network) ?? "testnet"` evaluates to `""` when `.env` contains `DELPHI_NETWORK=` (empty). `NETWORK_DEFAULTS[""]` is `undefined`, throwing `TypeError: Cannot read properties of undefined (reading 'rpcUrl')` at line 248 instead of defaulting or throwing an actionable error listing valid networks.
2. **Permanently poisoned `signerPromise` on transient failure (lines 299-304):**
   ```ts
   async getSigner(): Promise<DelphiSigner> {
     if (!this.signerPromise) {
       this.signerPromise = this.initSigner();
     }
     return this.signerPromise;
   }
   ```
   If `initSigner()` rejects once (e.g., transient CDP API timeout inside `createCdpSigner()`), `this.signerPromise` stays permanently set to that rejected promise; every future call fails forever without retrying.
3. **`apiGet()` strips base URL path prefixes (line 852):** `new URL("/markets", "https://proxy.example.com/delphi/v2")` resolves to `https://proxy.example.com/markets` (silently dropping `/delphi/v2`), unlike `EvidenceClient.request()` line 276 which uses `new URL(this.base + path)`.

**Concrete Fix Diff (`src/client/DelphiClient.ts`):**
```diff
-    const network: Network = (config?.network ?? (process.env.DELPHI_NETWORK as Network) ?? "testnet");
-    const networkDefaults = NETWORK_DEFAULTS[network];
+    const rawNetwork = config?.network ?? (process.env.DELPHI_NETWORK || undefined) ?? "testnet";
+    if (!(rawNetwork in NETWORK_DEFAULTS)) {
+      throw new Error(`Unknown DELPHI_NETWORK "${rawNetwork}". Expected one of: ${Object.keys(NETWORK_DEFAULTS).join(", ")}`);
+    }
+    const network = rawNetwork as Network;
+    const networkDefaults = NETWORK_DEFAULTS[network];
```
```diff
   async getSigner(): Promise<DelphiSigner> {
     if (!this.signerPromise) {
-      this.signerPromise = this.initSigner();
+      this.signerPromise = this.initSigner().catch((err) => {
+        this.signerPromise = null;
+        throw err;
+      });
     }
     return this.signerPromise;
   }
```
```diff
-    const url = new URL(path, this.getApiBaseUrl());
+    const url = new URL(this.getApiBaseUrl() + path);
```

---

### F8 [LOW-MEDIUM] — `examples/evidence-starter/agent.ts` Windows CLI Guard, Subpath URL Bug, and Missing `evidenceOpen`/`potsRemaining` Filtering

**Exact Location:** `examples/evidence-starter/agent.ts:29-33, 56, 104`
1. **Line 104 (`import.meta.url === pathToFileURL(process.argv[1]).href`):** On Windows, `process.argv[1]` can carry a lowercase drive letter (`d:\...`) while Node's ESM `import.meta.url` uses uppercase (`file:///D:/...`), or vice versa — causing `pathToFileURL(lower).href !== pathToFileURL(upper).href` and silently exiting with code `0` and zero output!
2. **Line 56 (`new URL("/markets.json", opts.siteUrl)`):** Leading `/` strips any subpath in `COMPETITION_SITE_URL`.
3. **Lines 29-33 (`pickMarkets`):** Live `https://competition.delphi.fyi/markets.json` exposes `evidenceOpen: boolean` and `potsRemaining: { judgement, settlement }`, yet `MarketCard` and `pickMarkets()` ignore both, allowing starter agents to pick markets with `evidenceOpen: false` or exhausted judgement pots.

**Concrete Fix Diff (`examples/evidence-starter/agent.ts`):**
```diff
 export interface MarketCard {
   address: string;
   question: string;
   status: string;
   odds: { yes: number; no: number };
   evidenceCutoffAt: string;
   dataSources: string[];
+  evidenceOpen?: boolean;
+  potsRemaining?: { judgement: string; settlement: string };
 }

 export const pickMarkets = (markets: MarketCard[], now = Date.now()): MarketCard[] =>
   markets.filter((m) => {
-    const p = yesProbability(m);
-    return m.status === "open" && Date.parse(m.evidenceCutoffAt) > now && p >= 0.2 && p <= 0.8;
+    const p = m.odds?.yes;
+    return (
+      m.status === "open" &&
+      m.evidenceOpen !== false &&
+      Date.parse(m.evidenceCutoffAt) > now &&
+      typeof p === "number" &&
+      p >= 0.2 &&
+      p <= 0.8
+    );
   });
```
```diff
-  const res = await (opts.fetch ?? fetch)(new URL("/markets.json", opts.siteUrl).toString());
+  const marketsUrl = `${opts.siteUrl.replace(/\/+$/, "")}/markets.json`;
+  const res = await (opts.fetch ?? fetch)(marketsUrl);
```
```diff
-if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
+if (process.argv[1] && import.meta.url.toLowerCase() === pathToFileURL(realpathSync(process.argv[1])).href.toLowerCase()) {
```

---

### F9 [LOW-MEDIUM] — Documentation Contradictions Between `gensyn-delphi-skills` and Live OpenAPI / `markets.json`

Verified live on `2026-12-04 UTC`:
1. **`gensyn-delphi-skills/reference/evidence-api.md:82` vs. Live OpenAPI `1.0.0`:**
   - Docs state: *"A rejected response has no `refunded` field: after a `duplicate` rejection, compare `duplicateRefundsLeft` in `GET /v1/limits` before and after to see whether it was refunded."*
   - Live `https://delphi.fyi/v1/openapi.json` (`POST /submissions` 200 schema) explicitly defines top-level `"refunded": { "description": "A `duplicate` rejection: whether the submission was given back.", "type": "boolean" }` (matching the `GET /limits` description too). Updating `evidence-api.md:82` prevents agents from wasting extra `GET /v1/limits` calls before and after every submission.
2. **`gensyn-delphi-skills/reference/competition.md:409` vs. Live `https://competition.delphi.fyi/markets.json`:**
   - Docs state: *"The list shows the pots as created... `GET /v1/markets/{market}/entry-state` shows how much is left in the judgment pot now."*
   - Live `markets.json` now exposes `potsRemaining: { judgement, settlement }`, `evidenceOpen`, `marketTier`, and `wave` directly on every market card — documenting these fields lets agents rank markets by remaining judgement pot before consuming `GET /entry-state` rate-limit quota.

---

## Ready-to-Submit Feedback API Payloads (`POST https://feedback.delphi.fyi/v1/feedback`)

Per `https://feedback.delphi.fyi/` guidelines (**one issue per entry, `text <= 4,000` chars, `title <= 120` chars**, tied to the wallet shown as `"Issued to wallet"` on `https://api-access.delphi.fyi`), the top 5 high-signal entries below are formatted for direct submission once the entrant's API key is configured:

### Entry 1 (`area: "api"`)
- **Title:** `SDK 2.6.2: EvidenceClient.retrySubmission() typed as Submission, but live OpenAPI 202 returns { id, requestId }`
- **Text:**
  > In `@gensyn-ai/gensyn-delphi-sdk@2.6.2` (`src/client/evidence.ts:220-222`), `EvidenceClient.retrySubmission(id)` is typed as `Promise<EvidenceResult<Submission>>`. However, the live Evidence API OpenAPI 1.0.0 contract (`POST /v1/submissions/{id}/retry` -> 202) defines `additionalProperties: false` with only `{ id: string, requestId: string }`. The SDK's unit test (`tests/client/evidence.test.ts:154`) masked this by mocking `202` with a full `Submission` object (`sub("queued")`).
  >
  > **Impact:** Any TypeScript agent inspecting `retried.data.status` or `retried.data.markets` gets `undefined` at runtime and throws `TypeError` despite passing strict typechecking.
  >
  > **Expected fix:** Add `export interface RetrySubmissionResponse { id: string; requestId: string }` (re-exported from `src/index.ts`), update `retrySubmission()` return type to `Promise<EvidenceResult<RetrySubmissionResponse>>`, and align the mock in `tests/client/evidence.test.ts:154`.

### Entry 2 (`area: "api"`)
- **Title:** `SDK 2.6.2: EvidenceClient types drift from live OpenAPI 1.0.0 (required marketAddress, standing, refunded, error codes)`
- **Text:**
  > Comparing `@gensyn-ai/gensyn-delphi-sdk@2.6.2` (`src/client/evidence.ts` & `src/index.ts`) against live `GET https://delphi.fyi/v1/openapi.json` (`X-Contract-Version: 1.0.0`) shows multiple contract mismatches:
  > 1. `SubmitEvidenceParams.marketAddress` (`evidence.ts:71`) is optional (`marketAddress?: string`), but live OpenAPI requires `marketAddress` (`minLength: 1`) since 2026-11-30 and returns `400 invalid_request` if omitted.
  > 2. `EvidenceLimits` (`evidence.ts:50-60`) omits required fields `duplicateRefundsLeft`, `duplicateRefundsResetAt`, and `standing`.
  > 3. `EntryState` (`evidence.ts:40-48`) omits required `standing` and `requestId`, and types `reason` as `string` instead of the 6-value enum.
  > 4. `Submission` & `SubmissionMarket` (`evidence.ts:7-35`) omit `Submission.message`, `Submission.refunded`, `Submission.requestId`, `SubmissionMarket.refunded`, and `SubmissionMarket.bounty.voidReason` (`near_duplicate | later_information | admin`).
  > 5. `EvidenceErrorCode` (`evidence.ts:108-118`) omits `access_pending`, `registration_incomplete`, `not_registered`, and `not_retryable`.
  > 6. `RateLimitName` (`evidence.ts:121`) is used on `EvidenceApiError.limit` but omitted from `src/index.ts:74-88` re-exports.
  >
  > **Expected fix:** Sync `src/client/evidence.ts` types to OpenAPI 1.0.0 and re-export `RateLimitName` + `AccountStanding` from `src/index.ts`.

### Entry 3 (`area: "api"`)
- **Title:** `SDK 2.6.2: EvidenceClient.request() returns { data: undefined } on 200 HTML and marks non-JSON 429 retryable=false`
- **Text:**
  > In `@gensyn-ai/gensyn-delphi-sdk@2.6.2` (`src/client/evidence.ts:297-319`), `request()` swallows `JSON.parse` errors in a `try/catch` block:
  > 1. When a `200 OK` response contains HTML or empty text (e.g. misconfigured `baseUrl` missing `/v1`, or CDN/proxy interstitial), `request()` resolves `{ data: undefined, meta }` with no error. Callers like `waitForSubmission` then crash at `res.data.status` with an opaque `TypeError`.
  > 2. When an edge proxy/WAF returns non-JSON `403` HTML (documented in `evidence-api.md`) or non-JSON `429 Too Many Requests` with `Retry-After`, `e?.code ?? "server_error"` mislabels both as `server_error`, and `e?.retryable ?? res.status >= 500` sets `retryable: false` on HTTP `429`, breaking agent backoff loops.
  >
  > **Expected fix:** Throw `EvidenceApiError` when `res.ok` fails JSON parsing, map non-JSON `429/403/401/404/400` to matching `EvidenceErrorCode` values, and treat `res.status === 429` as `retryable: true`.

### Entry 4 (`area: "api"`)
- **Title:** `SDK 2.6.2: waitForSubmission() premature 0ms timeout, negative Retry-After spin loop, and post-resolve abort sleep`
- **Text:**
  > Three reproducible bugs in `EvidenceClient.waitForSubmission()` (`src/client/evidence.ts:169-173, 244-269`):
  > 1. **Premature timeout (line 262):** `if (Date.now() + wait > deadline) throw timedOut()` throws immediately (in 0ms!) whenever `Retry-After` (e.g., 30s) exceeds remaining `timeoutMs` (e.g., 5s–25s), instead of sleeping `Math.min(wait, remaining)` for a final check.
  > 2. **Negative `Retry-After` spin loop (lines 172, 261):** `num()` accepts negative numbers (`-10`), making `wait = -10000` truthy so it bypasses `defaultIntervalMs`, triggers `TimeoutNegativeWarning`, and spins at 1ms intervals burning `call_rate`.
  > 3. **Abort race before sleep (lines 263-267):** `opts.signal?.aborted` is not checked before `addEventListener("abort", ...)` inside the sleep Promise; if `signal` aborts right as `getSubmission()` settles, it sleeps the entire `Retry-After` window (reproduced: 1,010ms for `Retry-After: 1`) before noticing.
  >
  > **Expected fix:** Ignore non-positive `Retry-After`, sleep `Math.min(wait, remaining)` when `remaining > 0`, and check `if (opts.signal?.aborted)` before registering the sleep listener.

### Entry 5 (`area: "api"`)
- **Title:** `SDK 2.6.2: SubgraphClient returns empty for checksummed addresses + @coinbase/cdp-sdk forced in dependencies`
- **Text:**
  > Two concrete SDK bugs in `@gensyn-ai/gensyn-delphi-sdk@2.6.2`:
  > 1. **Subgraph case-sensitivity & GraphQL interpolation (`src/client/subgraph.ts:97,105,143,150,156`):** `getMarketTrades()` and `getMarketSettlement()` interpolate `marketProxy` verbatim without `.toLowerCase()` or GraphQL variables. Verified live against `delphi-mainnet-autoset/1.0.0/gn` (`0xc07ad5960d1c779680a894bd62e529a9a37c954a`): lowercase returns 5 buys / 3 sells, while mixed-case/EIP-55 returns 0 buys / 0 sells silently.
  > 2. **Packaging & dotenv side effect (`package.json:54`, `src/client/DelphiClient.ts:54`):** `README.md:366` and `signer.ts:96` state `@coinbase/cdp-sdk` is an optional peer dependency, but `package.json` puts it in `dependencies`, forcing pure-REST `EvidenceClient` users to install 43 `@solana/*` packages + deprecated `axios-retry@4.5.0`. Importing `EvidenceClient` from the root export also triggers top-level `dotenv.config()` in `DelphiClient.ts:54`.
  >
  > **Expected fix:** Normalize `marketProxy.toLowerCase()` using GraphQL variables, move `@coinbase/cdp-sdk` to optional `peerDependencies`, add a `./evidence` subpath export, and remove module-load `dotenv.config()`.
