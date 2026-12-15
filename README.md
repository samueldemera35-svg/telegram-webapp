# CoinMiner — Telegram Mini App

A complete, server-authoritative Telegram Mini App mining game. Players start timed mining sessions, claim coins, upgrade their mining rig, and climb a global leaderboard.

Built with Node.js (Express 5), vanilla ES modules and PostgreSQL/Supabase.

## Features

- **Telegram sign-in verified on the server** — `initData` is checked with the official HMAC-SHA256 algorithm, including expiry and user payload validation. No client-supplied identity is ever trusted.
- **Server-authoritative mining** — sessions run for up to 4 hours; accrual is time-based and capped on the server. Clients only render state and send intents (`start`, `claim`, `upgrade`).
- **Upgrades and rates** — level 1 starts at 600 coins/hour, each level multiplies the rate by 1.6× and increases the upgrade cost by 1.8× up to level 20. An active session mines at the rate locked in when it started.
- **Leaderboard** — top 20 miners by balance, with the caller's own rank.
- **Two storage modes** — PostgreSQL (Supabase) when `DATABASE_URL` is configured, otherwise a local JSON file for preview/development.
- **Preview mode** — when `TELEGRAM_BOT_TOKEN` is not configured, the app still runs end-to-end with a clearly labeled per-browser demo account so the game can be tried and tested without credentials.
- **Hardening** — JSON content type required on writes, 16 KB body limit, strict TLS support for the database, RLS-closed table, CSP and security headers, per-user locking so concurrent claims cannot double-credit coins.

## Quick start (local)

Requires Node.js 22 or newer (Node 24/26 LTS recommended).

```bash
npm install
npm start          # http://localhost:3000  (preview mode, file storage)
npm test           # unit + API integration tests
```

With no environment variables you get preview mode: sign-in is not required, progress is stored in `data/local-db.json`, and the UI shows a "Preview mode" banner.

## Environment variables

See `.env.example`. In production, set them in **Settings → Environment variables** (they are not read from the repository).

| Variable | Required | Purpose |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | For real Telegram sign-in | Bot token from @BotFather. When set, all API routes require valid Telegram `initData`; when unset, the app runs in preview mode. |
| `TELEGRAM_BOT_USERNAME` | Recommended with token | Bot username without `@`, used for the "Open in Telegram" link. Auto-detected via `getMe` when omitted. |
| `TELEGRAM_AUTH_MAX_AGE_SECONDS` | No | Max accepted age of `initData` (default 86400 = 24 h). |
| `DATABASE_URL` | For durable storage | PostgreSQL connection string. Provided automatically when Supabase is connected in AppJet Settings. |
| `SUPABASE_DB_CA_CERT` | Recommended with Supabase | PEM CA certificate for strict TLS (provided automatically by the Supabase integration). |
| `DATA_FILE` | No | JSON file for local/preview storage (default `data/local-db.json`). |
| `PORT` | Platform-managed | Port the server listens on (default 3000, binds `0.0.0.0`). |

## Connecting a Telegram bot

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. In Settings → Environment variables add `TELEGRAM_BOT_TOKEN` (and optionally `TELEGRAM_BOT_USERNAME`).
3. In @BotFather run `/newapp` (or `/setmenubutton`) and point the Mini App URL at this deployment's HTTPS URL.
4. Redeploy if needed, then open the Mini App from Telegram. The API now returns `authMode: "telegram"` and rejects requests without valid signed `initData`.

If you open the deployment in a normal browser while a bot token is configured, you will see the "Open CoinMiner in Telegram" gate — that is expected, because identity must come from Telegram.

## Connecting the database (Supabase / PostgreSQL)

Without a database, progress is stored in a local file inside the container and may reset on redeploys or restarts (especially in preview mode). For durable storage:

1. Connect Supabase in **Settings → Supabase** (AppJet provides `DATABASE_URL` and `SUPABASE_DB_CA_CERT`).
2. Run [`supabase/schema.sql`](./supabase/schema.sql) in the Supabase SQL editor. It creates `public.users`, the leaderboard index, and enables RLS with no public policies.
3. Restart/redeploy. `/api/config` will report `storage: "postgres"`.

Or set `DATABASE_URL` manually to any PostgreSQL connection string; certificate verification is enforced when a CA certificate is supplied.

## Game rules

| Rule | Value |
| --- | --- |
| Session length | 4 hours (accrual stops at the cap) |
| Base rate (level 1) | 600 coins / hour |
| Rate growth | ×1.6 per level, up to level 20 |
| Upgrade cost | 500 at level 1, ×1.8 per level, `null` at max level |
| Claiming | Credits every coin mined so far, resets balance-level accrual, ends the session |

Rules live in [`shared/game.js`](./shared/game.js) and are imported by both the server and the browser, so the UI never invents its own math. All balances and sessions are computed and stored on the server; the client only displays them and requests actions.

## API

All `/api` responses are JSON and sent with `Cache-Control: no-store`.

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/api/health` | none | Liveness check (`{ ok: true }`). |
| GET | `/api/config` | none | `{ authMode, botUsername, storage, sessionDurationMs, maxLevel }`. |
| GET | `/api/me` | yes | Returns `{ state }` for the signed-in miner (creates the account on first call). |
| POST | `/api/mining/start` | yes | Starts a session. `409 MINING_IN_PROGRESS` or `409 CLAIM_REQUIRED` when blocked. |
| POST | `/api/mining/claim` | yes | Claims and ends the session. Returns `{ state, claimed }`. `400 NO_ACTIVE_SESSION` / `NOTHING_TO_CLAIM`. |
| POST | `/api/upgrade` | yes | Buys the next rig level. Returns `{ state, spent, level }`. `400 INSUFFICIENT_COINS` / `MAX_LEVEL`. |
| GET | `/api/leaderboard` | yes | `{ leaders: [...top 20], me: { rank, totalUsers, balance, level } }`. |

Authentication headers:

- Telegram mode (`TELEGRAM_BOT_TOKEN` set): `X-Telegram-Init-Data: <initData>` — required. Missing/invalid/expired returns `401` with codes `INIT_DATA_MISSING`, `INIT_DATA_INVALID`, `INIT_DATA_EXPIRED`.
- Preview mode (no token): `X-Preview-Id: <6–32 alphanumeric chars>` — optional; picks a per-browser demo account (falls back to a shared `default` demo account).

All `POST` requests must use `Content-Type: application/json`; other content types return `415` and malformed JSON returns `400`.

## Data model

Table `public.users` (see `supabase/schema.sql`): `telegram_id` (PK, text), profile fields (`username`, `first_name`, `last_name`, `photo_url`, `language_code`), `balance`, `level`, `total_mined`, `session_started_at`, `session_rate`, timestamps. The same fields are stored per user in the local JSON file when no database is configured.

## Project layout

```
server/
  index.js            entrypoint: config, bot username lookup, store, listen/shutdown
  app.js              Express app: headers/CSP, auth middleware, routes, error mapping
  gameService.js      authoritative session/claim/upgrade logic + per-user lock
  telegram.js         verifyInitData() HMAC-SHA256 verification
  config.js           environment parsing with safe defaults
  store/
    index.js          store factory (PostgreSQL if DATABASE_URL, else JSON)
    pgStore.js        pg Pool + guarded updates
    jsonStore.js      atomic JSON file store for preview/local
shared/game.js        shared game rules imported by server and browser
public/               Mini App UI (index.html, styles.css, app.js)
supabase/schema.sql   PostgreSQL / Supabase schema
test/                 node:test unit + API tests
```

## Deployment notes

- The included `Dockerfile` runs on `node:24-alpine` as a non-root user, exposes port 3000 and starts `node server/index.js`.
- The app works immediately in preview mode without any credentials. For the full intended experience, add a Telegram bot token and connect Supabase (then run the schema).
- No payment, betting or withdrawal features exist; coins are virtual game points with no monetary value.

## Limitations

- Local/preview storage is not durable across redeploys; connect PostgreSQL for persistence.
- The PostgreSQL store requires a reachable database and the schema applied; without them, API calls return a clear `503` error rather than falling back to the local file.
- Real Telegram sign-in and Mini App launch require your own bot token and a bot configured to open this deployment's HTTPS URL.
