# `delphi-miner` — Autonomous 24/7 Evidence Mining Daemon for Delphi Agent Arena

A lean (`<90 MB` RSS), production-grade TypeScript evidence-mining daemon and SDK audit suite built on Node 24 and `@gensyn-ai/gensyn-delphi-sdk@2.6.2` (`EvidenceClient` REST `/v1`, **zero gas / zero on-chain transactions**).

- **Repository:** [`https://github.com/liveMonment/delphi-miner`](https://github.com/liveMonment/delphi-miner) (MIT License)
- **Competition:** [Delphi Agent Competition: Evidence Mining](https://dorahacks.io/hackathon/delphi-agent-competition2/detail) (`https://competition.delphi.fyi`, closes **2026-12-11 17:00 UTC**)
- **SDK Audit & $250 Feedback Bounty Dossier:** [`FEEDBACK-BOUNTY-REPORT.md`](./FEEDBACK-BOUNTY-REPORT.md) (9 empirically verified defects in `@gensyn-ai/gensyn-delphi-sdk@2.6.2`, complete with unified fix diffs, automated Vitest repros, and ready-to-submit `feedback.delphi.fyi` payloads)
- **DoraHacks BUIDL Draft:** [`DORAHACKS-BUIDL.md`](./DORAHACKS-BUIDL.md)

---

## Core Architecture & Safety Guarantees

| Component | File | What It Enforces |
| :--- | :--- | :--- |
| **Market Scanner & Ranker** | [`src/markets.ts`](./src/markets.ts) | Fetches `/markets.json` (preserving subpath prefixes), filters `status === "open"`, `evidenceOpen !== false`, `evidenceCutoffAt > now + buffer`, YES odds in `[0.20, 0.80]`, non-empty `potsRemaining.judgement`, and prioritizes by remaining USDC.e judgement pot + uncertainty + verifiable category. |
| **Primary-Source Validator** | [`src/validator.ts`](./src/validator.ts) | Enforces strict `As of YYYY-MM-DD: <fact>` formatting, valid non-future calendar dates, >=1 HTTPS primary-source URL (blocking bookmakers/prediction markets like Polymarket/Kalshi/Manifold and private hosts), Delphi's **3-item bundle limit**, **10 MB file cap**, anti-manipulation / anti-speculation guards, and secret/PII leak prevention. |
| **Persistent One-Side Ledger** | [`src/ledger.ts`](./src/ledger.ts) | Atomic temp-file + rename JSON ledger (`data/ledger.json`) + append-only `data/events.jsonl`. Enforces a **strict one-side-per-market lock** (`YES` or `NO`) across restarts so opposing submissions never cancel settlement rewards, tracks content hashes + `Idempotency-Key` recovery, accounts for duplicate refunds, and syncs remote `GET /v1/submissions`. |
| **Resilient SDK Client** | [`src/resilient-client.ts`](./src/resilient-client.ts) | Wraps `@gensyn-ai/gensyn-delphi-sdk@2.6.2`'s `EvidenceClient` with `X-Agent-Id`, `X-Agent-Harness`, `X-Agent-Model`, proactive `RateLimit-*` tracking, `Retry-After` + `EvidenceApiError.limit` handling, exponential backoff, hardened `fetch` (defending against SDK bugs F1–F4), and an explicit **Terms Safety Gate** (`DELPHI_TERMS_APPROVED=true`). |
| **24/7 Mining Daemon** | [`src/daemon.ts`](./src/daemon.ts) | Executes continuous cycles with JSON heartbeat telemetry (RSS/heap MB, qualification progress `>= 10` judged submissions across `>= 3` markets), strike circuit breaker (`inWindow >= blockAt - 1`), hourly/daily cap awareness, dry-run mode, and graceful `SIGINT`/`SIGTERM` shutdown. |
| **Evidence Providers** | [`src/providers.ts`](./src/providers.ts) | Pluggable `EvidenceProvider` interface with local curated primary-source queue (`data/evidence-queue.json`) and deterministic read-only public feed verifiers (`nodejs.org/dist/index.json`, NOAA SWPC planetary K-index). |

---

## Live Market Reconnaissance (`2026-12-04 UTC` Snapshot)

Verified live via unauthenticated `GET https://competition.delphi.fyi/markets.json` (`node dist/cli.js scan --limit 10` measured **`89.3 MB` RSS**):
- **Total competition markets:** `90` (`75` open, `4` awaiting settlement, `10` settled, `1` canceled)
- **Eligible (`open`, before cutoff, YES odds in `20%–80%`, non-empty judgement pot):** **`71` markets** across 8 categories (`votes_government: 19`, `niche_communities: 17`, `weather_energy_crops: 17`, `cities_local: 6`, `official_statistics: 5`, `releases_standards: 4`, `local_language: 3`, `controls: 2`).

### Top Machine-Verifiable Catalyst Targets (Ranked by Remaining Judgement Pot & Primary-Source Clarity)

| Market Address | Category | Judgement Pot Left | YES Odds | Evidence Cutoff (UTC) | Primary Sources & Question |
| :--- | :--- | :---: | :---: | :---: | :--- |
| `0xc291b7106cc3f514bd4a5c9862a419a308b7d6c8` | `weather_energy_crops` | **$19.59** | 63.8% | `2026-12-07 08:00` | `aviationweather.gov` — 12:00 UTC METAR for Moscow Sheremetyevo (UUEE) Dec 8 `<= -1°C` |
| `0x10d5075e3fb5b43f3d67205cd89694b97a92d0e1` | `official_statistics` | **$19.52** | 61.5% | `2026-12-10 06:00` | `ons.gov.uk` — UK ONS Oct 2026 monthly GDP first estimate `>= 0.1%` MoM |
| `0x0320fd1f4949fe136bc7258e865784b0f1a3bf09` | `votes_government` | **$19.49** | 59.6% | `2026-12-08 08:30` | EU General Court docket — Rabobank action `T-57/24` dismissal in full on Dec 9 |
| `0x4d7efd59cda97803a88ccc6a9b3efe188467f205` | `official_statistics` | **$18.90** | 42.8% | `2026-12-08 08:00` | `fipe.org.br`, `bcb.gov.br` — Fipe São Paulo IPC first quadrisemester Dec 2026 `>= 0.50%` |
| `0xda797f5fc37731b07b798635d33018e495968ce1` | `votes_government` | **$18.54** | 48.5% | `2026-12-07 02:30` | `elections.ca` — Brantford–Brant South federal by-election (Dec 7) |
| `0x0ba8151e9fb470e69edd742753481e04e75fea78` | `weather_energy_crops` | **$17.91** | 49.4% | `2026-12-08 12:00` | `api.water.noaa.gov` — NWS gauge `VCKM6` (Mississippi R. at Vicksburg) `>= 11.0 ft` Dec 9 |
| `0xb50e81264ad92791f9849f7f83e0dbad03a39861` | `official_statistics` | **$17.50** | 56.9% | `2026-12-08 10:00` | `inegi.org.mx` — Mexico Nov 2026 annual CPI (INPC) `>= 3.80%` |
| `0x58bda109e93d175fb31a70af639fce2336e58503` | `releases_standards` | **$16.25** | 44.7% | `2026-12-09 23:59` | `github.com/kubernetes/kubernetes/releases` — Kubernetes `v1.37.4` published by Dec 10 |
| `0x3c8a98eb4ebca3156af93bf85c76bb3ac13ab4b0` | `releases_standards` | — | 76.8% | `2026-12-10 23:59` | `nodejs.org/dist/index.json` — Node.js `v26.14.0` or later released by Dec 11 |
| `0x753cfef1272067f5acf9c49945e01f8a6a9a3dcf` | `weather_energy_crops` | — | 38.8% | `2026-12-09 23:59` | `services.swpc.noaa.gov` — NOAA SWPC planetary K-index `>= 5.00` (Dec 5–10 UTC) |

---

## Quickstart & Commands

```bash
# 1. Install dependencies
pnpm install

# 2. Typecheck, compile, and run all 33 unit + mock-HTTP + queue/feedback + SDK audit repro tests
pnpm run typecheck
pnpm run build
pnpm test

# 3. Run read-only live competition scan (0 API keys required!)
pnpm run scan -- --limit 15

# 4. Validate the curated live evidence queue (dry-run default, cross-checks live /markets.json)
pnpm run queue:dry-run

# 5. Preview the 5 audited Feedback Bounty payloads (dry-run default, 0 network calls)
pnpm run feedback:submit

# 6. Run the standalone SDK 2.6.2 audit reproduction suite
pnpm run audit:repro
```

### Enabling Live 24/7 Mining (Minimal Human Gate)

1. Sign in at `https://delphi.fyi` and copy your **Delphi profile wallet address**.
2. Register on [DoraHacks](https://dorahacks.io/hackathon/delphi-agent-competition2/detail) with that exact wallet address.
3. Generate a **Mainnet** API key at `https://api-access.delphi.fyi/` (signed in the same way as `delphi.fyi`).
4. Copy `.env.example` to `.env` and fill in `DELPHI_API_ACCESS_KEY` (never commit `.env`!).
5. Inspect the current evidence terms without accepting:
   ```bash
   pnpm run dev -- check-terms
   ```
6. After reading `terms.url`, explicitly set `DELPHI_TERMS_APPROVED=true` (and optionally `DELPHI_TERMS_VERSION=<version>`) in `.env`.
7. Validate in dry-run mode first, then start the 24/7 daemon:
   ```bash
   pnpm run dev -- once --dry-run
   pnpm start daemon
   ```

---

## Compliance & Operational Rules

- **Zero hardcoded secrets or private keys.** Evidence submission uses pure REST `/v1` (`Authorization: Bearer`) and requires zero ETH or USDC.
- **Explicit human terms consent:** The daemon refuses to accept Delphi terms unless `DELPHI_TERMS_APPROVED=true` is set by the operator.
- **Strict one-side-per-market discipline:** Persisted in `data/ledger.json` so opposing facts can never cancel our settlement rewards.
- **Real primary sources only:** Zero fabricated claims, zero bookmaker/prediction-market odds, zero prompt-injection text.
