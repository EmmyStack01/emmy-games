# Purchases backend (Vatar Games) — Stage 1

Server side only. The game frontend, save system, gameplay, art and audio are **not** touched by this
stage. Nothing here is deployed or configured until you do the dashboard steps below.

Product: `emmy_starter_outfit` · Emmy Starter Outfit · ₦100 · one-off, non-consumable.
All product facts live in one place: `functions/_lib/config.js`.

## How it works

The game never says "paid". The backend decides, using only Vatar's documented server API
(https://lagoslife.app/developers/docs): `POST /session/verify`, `GET /purchases/{id}` and
`POST /purchases/{id}/deliver`, each with `Authorization: Bearer <secret>`.

| Endpoint | Body | What it does |
|---|---|---|
| `POST /api/purchases/claim` | `{ session, purchaseId }` | Verifies the session, reads the purchase from Vatar, checks it is **paid**, belongs to **this player**, is `emmy_starter_outfit`, is in **this mode** and is exactly **NGN 100**; records it in D1 (grant + audit event, atomically), then tells Vatar it was delivered. Safe to call any number of times, concurrently. |
| `POST /api/purchases/owned` | `{ session }` | Returns `{ ok, owned: [productId, …] }` for the verified player only. Re-reads a granted purchase from Vatar when it was last confirmed more than 1 hour ago, and revokes it if Vatar explicitly says it was refunded. |

Replies are `{ ok: true, … }` or `{ ok: false, error }`. Error codes: `bad_request`, `bad_origin`,
`method_not_allowed`, `unsupported_media_type`, `too_large`, `session_invalid`, `session_expired`,
`wrong_mode`, `purchase_not_verified`, `refunded`, `wrong_product`, `amount_mismatch`, `manual_review`,
`unavailable` (retry), `misconfigured`, `internal`. Responses never contain secrets, session tokens,
player ids or amounts. `unavailable` carries a `Retry-After` of 1 to 60 seconds when Vatar rate-limited the
request (5 seconds if Vatar gave none or an unreadable value) or sent a valid one itself; otherwise none.
`misconfigured` is only used when Vatar says our own secret is wrong (`bad_secret`), or the environment is
incomplete; any other 401 from Vatar is treated as an invalid session or an unavailable purchase check.

### Rules enforced

- Grant only after Vatar confirms paid/delivered for this player, product, mode and exact price.
- One purchase = one row (`PRIMARY KEY (mode, purchase_id)`); D1 also refuses a second active grant of a
  one-off to the same player (`purchases_one_active_grant`).
- Grant is written **before** Vatar is told "delivered". If delivery fails, ownership stays and the next
  claim retries (Vatar says deliver is safe to repeat).
- A second paid purchase of an owned one-off is stored as `review` (`duplicate_paid`): **not granted, not
  delivered**. A paid purchase after a refund is held the same way (`repurchase_after_refund`) until
  Vatar clarifies repurchase (`ALLOW_REPURCHASE_AFTER_REFUND` in config, default `false`).
- Revocation only on an **explicit** refund from Vatar (status `refunded`, or the documented `409
  refunded`). Outages, rate limits, 404s and odd replies never change ownership. `revoked` is terminal.
- Purchase changes and audit events are one atomic `db.batch()`.

## Environment (set in the Cloudflare dashboard — not in Git)

| Name | Kind | Preview (test) | Production (live) |
|---|---|---|---|
| `VATAR_SECRET` | **Secret** (encrypted) | your existing `vtr_test_…` secret | `vtr_live_…` — **not needed yet** |
| `VATAR_EXPECT_MODE` | Plain variable | `test` | `live` |
| `DB` | D1 binding | test database | live database |

Every endpoint answers `503 misconfigured` and does **no work** if the secret is missing or is not a
`vtr_test_`/`vtr_live_` secret, if `VATAR_EXPECT_MODE` is missing or disagrees with the secret, or if
`DB` is not bound. Never use `VITE_`-prefixed variables for anything Vatar.

### One-time dashboard steps (yours — nothing here is done for you)

1. Create a D1 database for test (suggested name `emmy-purchases-test`).
2. Apply `migrations/0001_purchases.sql` to it (dashboard D1 console, or
   `npx wrangler@4.0.0 d1 migrations apply emmy-purchases-test --remote`).
3. Pages project → Settings → Bindings: add D1 binding `DB` → that database, for **Preview**.
4. Pages project → Settings → Variables and Secrets (Preview): add secret `VATAR_SECRET`, variable
   `VATAR_EXPECT_MODE=test`.
5. **Redeploy** the Preview deployment: Cloudflare applies new bindings, variables and secrets only to a
   new deployment (its docs say so for bindings).
6. Later, for live: a separate live database, its migration, the Production values above, and a redeploy.

No Wrangler configuration file is used. Dashboard bindings are the single source of truth for now. (A
config file would let bindings and local migrations live in Git, but once present Cloudflare treats it as
the source of truth for the project and the dashboard fields stop being editable. Say if you want it.)

## Local development and testing

Requirements: Node 22+ (the tests use Node's built-in `node:sqlite`, which prints an experimental
warning). The root project still has **no dependencies**.

```
npm test                     # everything at the repo root, including the purchase tests
npm run test:purchases       # only the purchase backend tests
npm run test:d1-compat       # the same D1 scenarios against REAL local D1 (Wrangler 4.0.0, pinned)
npm run test:pages-routes    # the real Pages dev server over functions/: routes exist, _lib is not routed
npm run test:d1-compat -- --dry-run   # (and test:pages-routes -- --dry-run) show what would run
```

The pinned Wrangler version lives in one file, `scripts/wrangler-version.mjs`.

- The purchase tests run the real handlers, verification logic and SQL (real migration on SQLite) with a
  **fake Vatar** that follows only the documented contract. They prove how *our* code reacts to that
  contract, not how Vatar behaves.
- `test:d1-compat` and `test:pages-routes` need network once (to fetch the pinned Wrangler). Both are
  local only: no login, no remote database, no secrets, no Vatar calls. `test:d1-compat` writes a
  throw-away config in a temporary folder and deletes it; `test:pages-routes` passes the D1 binding and
  variable as command-line flags, so no configuration file is needed either.
- Both share `scripts/wrangler-runner.mjs`, which: quotes arguments for Windows `cmd.exe` so a path with spaces
  stays one argument (tested as text only, not yet run on Windows), gives every step a time limit, gives every readiness and
  probe request its own short limit, runs a watchdog over the whole check, stops Wrangler's whole process tree
  on timeout, failure or Ctrl+C, deletes its temporary folder, and prints on failure: the step, the command,
  the last output (secret-shaped text removed) and a plain-language hint. Defaults: version check 180 s,
  migration 120 s, server start 120 s, each request 10 s, scenarios 120 s, whole check 600 s. Raise them with
  `EMMY_CHECK_PROBE_MS`, `EMMY_CHECK_APPLY_MS`, `EMMY_CHECK_READY_MS`, `EMMY_CHECK_REQUEST_MS`,
  `EMMY_CHECK_RUN_MS` and `EMMY_CHECK_TOTAL_MS` (whole milliseconds), for example on a slow first download:
  `set EMMY_CHECK_PROBE_MS=600000` then `npm run test:d1-compat`.
- If a check cannot get started, run `npx wrangler@4.0.0 --version` by hand first until it prints a version
  (the first run downloads Wrangler and its runtime), then rerun the check.
- `tests/purchases/checkScripts.test.mjs` runs both scripts against a fake `npx` to prove the time limits,
  cleanup and failure reports. It is skipped on Windows. It proves nothing about real Wrangler.
- Manual end-to-end against the real Vatar sandbox needs a Pages **Preview** deployment with the dashboard
  steps above (the sandbox draft must point at an HTTPS address Vatar can reach). A local
  `.dev.vars` file would hold `VATAR_SECRET` — it is gitignored; never commit it.

## Operating notes

Purchases waiting for a person (paid but held):

```sql
SELECT mode, purchase_id, player_id, review_reason, created_at FROM purchases WHERE state = 'review';
```

They are not delivered, so Vatar keeps listing them in `purchases()` and each claim answers
`manual_review` without further Vatar calls. Resolve by refunding in Vatar's dashboard.

Delivery still pending (ownership already granted):

```sql
SELECT purchase_id, delivery_attempts FROM purchases WHERE state = 'granted' AND delivered_at IS NULL;
```

Unexpected server errors are logged as one JSON line, `unexpected_error`, with only `errorClass` and a
`category`, never the error text, a stack, a request body, a session token or a secret. Categories:
`migration_missing` (the migration was not applied to this database), `unique_violation`,
`constraint_violation`, `database` (any other D1 or SQLite error), `timeout`, `type_error`, `unknown`. The
client only ever sees `{ ok: false, error: "internal" }`. Do not rely on Cloudflare keeping Function logs (check
its current logging options for Pages Functions), so the audit trail you can rely on is the `purchase_events`
table.

## Not documented by Vatar (do not rely on any of this until Vatar confirms)

- No refund webhook and no server endpoint listing purchases: refunds are found by re-reading each
  known purchase (hourly, at ownership lookup).
- Whether a *delivered* purchase later reads as `refunded`, and how a sandbox refund is triggered.
- Whether `GET` reports a refund as status `refunded` or as `409 refunded` (both are handled).
- Repurchase after a refund; the exact purchase-id and session-token formats; whether purchase ids are
  unique across test and live (rows are keyed by mode as well).
- Whether a sandbox draft may point at a Pages preview address.

## For the later frontend stage (not done here)

Sessions last 15 minutes: call `Vatar.session()` for a fresh token for each server call (the current
`vatar.js` keeps only the token from `init()`), and extend the SDK check to include `session`,
`purchase`, `purchases` and `onPurchase`.
