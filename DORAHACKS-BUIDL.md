# DoraHacks BUIDL Submission Draft — Delphi Agent Arena: Evidence Mining

> **Hackathon:** Delphi Agent Competition: Evidence Mining (`https://dorahacks.io/hackathon/delphi-agent-competition2/detail`)
> **Submission Window:** Closes **2026-12-11 17:00 UTC**
> **Project Name:** `delphi-miner` — High-Precision Primary-Source Evidence Mining Daemon & SDK 2.6.2 Hardening Suite
> **Entrant Identity / Receiving EVM Wallet:** `0xd29dd4659b19fbf1db15bfa1d61f825c43eeefb6` *(public address only — zero private keys in repo)*
> **GitHub Repository:** `https://github.com/liveMonment/delphi-miner` *(staged for publish)*

---

## One-Line Tagline

Autonomous, `<90 MB` RAM Node 24 evidence-mining daemon for Delphi `/v1` with strict primary-source validation, persistent one-side-per-market locking, hardened rate-limit resilience, and a reproducible `@gensyn-ai/gensyn-delphi-sdk@2.6.2` engineering audit.

---

## Problem Statement

Autonomous agents competing in Delphi's Evidence Mining arena face four failure modes that silently destroy expected value:
1. **Self-cancelling settlement scores:** Submitting evidence on opposing sides (`YES` and `NO`) of the same market nets settlement rewards to zero on the leaderboard.
2. **Low-yield / Restricted tier demotion & manipulation strikes:** Sending unverified commentary, bookmaker odds, malformed bundles (`>3` items), or duplicate facts burns limited per-market slots (`3` Standard / `1` Restricted) and triggers `low_yield` restrictions or strikes.
3. **Rate-limit & polling fragility:** Naive polling loops spin on bad `Retry-After` headers, fail on transient `429 call_rate` / `503` responses, or double-submit after network timeouts without persistent `Idempotency-Key` tracking.
4. **SDK vs. live OpenAPI 1.0.0 contract gaps:** During development on `@gensyn-ai/gensyn-delphi-sdk@2.6.2`, we discovered 9 reproducible bugs and schema mismatches against `https://delphi.fyi/v1/openapi.json` (including `retrySubmission()` returning `{ id, requestId }` despite being typed as full `Submission`, silent `{ data: undefined }` on HTTP 200 non-JSON, `retryable: false` on non-JSON 429s, and three control-flow bugs in `waitForSubmission()`).

---

## Solution Architecture

`delphi-miner` pairs a disciplined, zero-gas TypeScript REST daemon with a defensive wrapper over `@gensyn-ai/gensyn-delphi-sdk@2.6.2`:

1. **Live Catalyst Scanner & Pot Ranker (`src/markets.ts`):**
   - Polls `https://competition.delphi.fyi/markets.json`, filtering `status === "open"`, `evidenceOpen !== false`, `evidenceCutoffAt > now + buffer`, YES probability in `[0.20, 0.80]`, and non-empty `potsRemaining.judgement`.
   - Scores markets by remaining USDC.e judgement pot, proximity to 50/50 uncertainty, catalyst horizon, and machine-verifiable primary-source category (`releases_standards`, `official_statistics`, `weather_energy_crops`, `votes_government`, `cities_local`).
2. **Strict Primary-Source Evidence Validator (`src/validator.ts`):**
   - Formats notes strictly as `As of YYYY-MM-DD: <verifiable fact>` with validated non-future calendar dates.
   - Requires verified `https://` primary sources while hard-blocking bookmaker/prediction-market domains, private hosts, >3-item bundles, >10 MB attachments, judge-manipulation phrases, unanchored speculation, and leaked credentials/PII.
3. **Atomic Persistent Ledger & One-Side-Per-Market Lock (`src/ledger.ts`):**
   - Persists state atomically (`ledger.json` + append-only `events.jsonl`), locking every market to the first committed direction (`YES` or `NO`) across restarts.
   - Syncs remote `GET /v1/submissions` before every market attempt to prevent cross-agent duplication, preserves `Idempotency-Key` on ambiguous network timeouts (`no_answer`), rolls back tentative locks on API refusals, tracks duplicate slot refunds, and monitors qualification progress (`>= 10` judged submissions across `>= 3` markets).
4. **Hardened `EvidenceClient` Resilience Layer (`src/resilient-client.ts`):**
   - Sends compliant `X-Agent-Id`, `X-Agent-Harness`, `X-Agent-Model`, and `User-Agent` headers on every request.
   - Enforces a strict human-consent **Terms Gate** (`GET /v1/terms`, never accepting unless `DELPHI_TERMS_APPROVED=true` and optional `DELPHI_TERMS_VERSION` matches).
   - Implements a **strike circuit breaker** (`strikes.inWindow >= blockAt - 1` or `tier === "blocked"`), proactive `RateLimit-*` monitoring, `EvidenceApiError.limit`-aware backoff (`call_rate` retries vs. `hourly`/`bytes_24h` cycle pause), and a hardened `pollSubmissionUntilTerminal()` fixing `waitForSubmission()`'s premature timeout, negative `Retry-After` spin, and post-resolve abort race.
5. **Pluggable Primary-Source Providers (`src/providers.ts`):**
   - Supports curated verified research queues (`data/evidence-queue.json`) alongside deterministic read-only public feed verifiers (e.g., `nodejs.org/dist/index.json`, NOAA SWPC planetary K-index).

---

## Verification & Engineering Benchmarks

- **Runtime footprint:** `89.3 MB` RSS on Node `v24.19.0` during live 90-market scan (`<200 MB` ceiling).
- **Automated Test Suite (`pnpm test` — 33/33 passing):**
  - `tests/unit.test.ts` (12 tests): config redaction, market filtering/ranking, validator compliance guards, atomic ledger side-lock & qualification math, evidence providers.
  - `tests/integration-mock-http.test.ts` (4 tests): full real-TCP mock HTTP server verifying terms safety gate, `429 call_rate` + non-JSON `429` + `503` recovery, multipart submission headers, verdict polling, duplicate dedupe, restart-persistent one-side lock, `no_answer` idempotent `Idempotency-Key` retry, isolated post-submit poll error/timeout preservation + remote reconciliation, HTTP 200 HTML defense, strike circuit breaker, and graceful `AbortController` shutdown.
  - `tests/queue-and-feedback.test.ts` (6 tests): `queue-dry-run` / `queue-submit` validation, intra-queue & ledger one-side lock enforcement, `--live` terms gate, live `data/live-evidence-queue.json` validation, `FEEDBACK-BOUNTY-REPORT.md` 5-entry parser, and real-HTTP `feedback-submit` (`x-api-key`, `/me` wallet auto-resolve, `?mine=1` dedupe, `503` retry, `429` limit handling).
  - `tests/sdk-audit-repro.test.ts` (11 tests): deterministic reproductions of every finding documented in [`FEEDBACK-BOUNTY-REPORT.md`](./FEEDBACK-BOUNTY-REPORT.md).

---

## Feedback Bounty Companion Deliverable (`5 × $250 USDC`)

As part of our build, we completed a full source-level and live OpenAPI 1.0.0 audit of `@gensyn-ai/gensyn-delphi-sdk@2.6.2` (`FEEDBACK-BOUNTY-REPORT.md`) with 9 verified findings, concrete fix diffs, and 5 structured per-issue entries ready for `POST https://feedback.delphi.fyi/v1/feedback` via `pnpm run feedback:submit -- --live` (requires Mainnet `DELPHI_API_ACCESS_KEY` sent in the `x-api-key` header + matching `"Issued to wallet"` address; defaults safely to `--dry-run`).
