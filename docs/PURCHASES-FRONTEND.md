# Purchases, game side (Stage 2)

How Emmy's Hustle connects to the purchases backend (`docs/PURCHASES.md`). Product: `emmy_starter_outfit`
(Emmy Starter Outfit, one-off, cosmetic). Vatar holds its price and name. Neither is in the game.

**Tested so far: with a faked Vatar SDK and a faked backend only. No real Vatar purchase has been made with
this code.** Section 4 is how to make the first one.

## 1. What was added

| File | What |
|---|---|
| `games/emmy-hustle/src/vatar/purchases.js` | The purchases service. Imports nothing. Does nothing until the game is inside Vatar. |
| `games/emmy-hustle/src/vatar/vatar.js` | The Stage 1 bridge, **additive only**: one constant (`PURCHASE_METHODS`) and one method, `purchaseApi()` (section 2). Nothing existing was changed. |
| `games/emmy-hustle/src/main.js` | Three small additions: one import, one guarded `purchases.start({ vatar })`, one development-only line. |
| `games/emmy-hustle/tests/vatarPurchases.test.js` | 89 tests of the service's rules (real bridge, faked SDK and backend). |
| `games/emmy-hustle/tests/vatarPurchasesBridge.test.js` | 19 integration tests: the real bridge and the very singletons `main.js` imports start the service. |
| `games/emmy-hustle/tests/vatarIntegration.test.js` | One narrow exemption: only `purchases.js` may contain `fetch(` (see section 6). |

Not touched: the rest of the bridge's behaviour (init, pause, resume, theme, session privacy), scenes, missions, controls, economy, the save system and its keys, art,
audio, `portal/`, the backend, the migration, `publish.json`, `package.json`.

## 2. How the service reaches Vatar

The service never sees the raw Vatar SDK object and never reads the bridge's own session. The bridge offers one
new method, `vatar.purchaseApi()`, which returns a frozen set of four functions (`session`, `purchase`, `purchases`,
`onPurchase`) or `null`. It is `null` unless **all** of these hold:

1. `init()` succeeded (the bridge status is `ready`),
2. the mode Vatar reported is `live` or `test` (anything else, or none, means purchases stay off),
3. this SDK has all four purchase methods.

The functions reach the SDK through the bridge when they are *called*, so after `stop()` they refuse. An SDK that
lacks the purchase methods still gets pause, resume and theme handling exactly as before: `purchaseApi()` is
separate from the bridge's own check of what it needs. `session()` hands a fresh token to its caller only. The bridge
does not keep it, log it or add it to `getState()`.

The service needs these members of the bridge: `onChange`, `getState`, `mode`, `purchaseApi`. If one is missing it
reports why (`no_bridge` or `bridge_incompatible`) and stays off. The integration tests fail with the member's name.

## 3. The flow

```
player asks to buy            purchases.buy()                          (nothing opens unless the game is inside Vatar)
  -> Vatar.purchase(id)       Vatar's own pay sheet; the player pays there, never in the game
  -> { purchaseId }           "paid" as far as Vatar's SDK is concerned. NOT enough to own anything.
  -> Vatar.session()          a fresh token, asked for before EVERY backend call
  -> POST /api/purchases/claim   { session, purchaseId }
  -> backend asks Vatar's server API, checks player / product / mode / price, grants once, marks delivered
  -> { ok: true, owned: true }   ONLY NOW does the game treat the product as owned
```

- **Duplicates.** `purchase()` resolving, `onPurchase` and `purchases()` can all report one payment. They all go
  through one `claim()`: a running claim is shared, a finished one is never asked again.
- **Interrupted payments.** At start-up (and when the game is told about a payment it was away for) the
  game asks `Vatar.purchases()` and confirms each purchase it lists. Nobody is charged by this.
- **No pay sheet unless the backend can confirm.** Before `Vatar.purchase()` is ever called, the backend must have
  answered an ownership read successfully (that proves it can verify this player in this mode). If it says
  `wrong_mode` (a live player on a test deployment, or the reverse), `misconfigured` or `session_invalid`, or cannot be
  reached, **nothing opens and nobody is charged**; the player is told so. Without this, a player could pay and the
  backend then refuse to confirm it.
- **Ownership.** At start-up, and when the player comes back to the game (at most every 10 minutes), the game
  asks `POST /api/purchases/owned { session }`. The backend's list *replaces* what the game believed, so a
  refunded product disappears. A failed read never removes anything.
- **Ownership is memory only.** Never written to the save (`saveSchema.js` says purchases never live there).
- **Errors.** Temporary ones (`unavailable`, `internal`) retry the *confirmation*, up to 3 times, after the
  `Retry-After` the backend sent (1 to 60 s) or 2 s, 5 s, 15 s. The player is never charged again: `purchase()`
  is only ever called because the player asked. After the retries run out, the next start-up lists the purchase
  again and tries afresh. Final ones (`session_invalid`, `wrong_mode`, `purchase_not_verified`, `refunded`,
  `manual_review`, `misconfigured`, and the rest) are not retried.
- **Outside Vatar** (a plain browser tab, no SDK, an SDK without purchase support): status `unavailable`, every call
  answers `sdk_unavailable`, no request is sent, the game plays exactly as before.

## 4. The first real test: the Vatar sandbox against the Preview deployment

Needs, from you (nothing here was done for you):

1. A **new Preview deployment that contains this frontend**. The backend deployment alone does not have it.
2. The product `emmy_starter_outfit` created in the Vatar dashboard (one-off, ₦100).
3. The sandbox draft pointing at the Preview game address, e.g. `https://6b917392.emmy-games.pages.dev/emmy-hustle/`
   (use the address of the NEW deployment). Whether a draft's address can be changed freely is not in Vatar's docs.
4. The Preview environment still has the test secret, `VATAR_EXPECT_MODE=test` and the D1 binding (it already does).

Then open `/developers/sandbox/<draft>`. There is no purchase button in the game yet (section 5), so use the browser
console. In Chrome's DevTools, set the console's context selector (it says "top") to the game's frame, then:

| Run | Expect |
|---|---|
| `__emmyPurchases.getState()` | `status: "ready"`, `mode: "test"`, `purchasable: true`, `owned: []`, `ownershipLoaded: true` |
| `await __emmyPurchases.buy()` | Vatar's pay sheet opens. Choose **Pay (test)**. Result `{ ok: true, productId: "emmy_starter_outfit" }` |
| `__emmyPurchases.getState().owned` | `["emmy_starter_outfit"]` |
| reload the game, then `getState()` | still owned (restored from the backend, not from the browser) |
| `await __emmyPurchases.buy()` again | `{ ok: false, code: "already_owned" }`, no pay sheet |

Also try **Fail (test)** (expect `payment_failed`, nothing owned) and closing the sheet (expect `cancelled`).
`window.__emmyPurchases` is a small frozen set of functions (`buy`, `getState`, `owns`, `getOwned`, `refreshOwnership`,
`recover`, `onChange`), not the service: neither the bridge, the Vatar API nor any token can be reached through it. It
exists only in the sandbox (test mode) and in development builds, never in live mode.

Check on the backend side, in D1: `SELECT * FROM purchases;` shows one `granted` row with `delivered_at` set, and
`SELECT * FROM purchase_events;` shows `granted` then `delivered`. In the Vatar dashboard the integration checklist
should tick: a test purchase made, a purchase verified by your server, one marked delivered.

If something fails, send me the result of `getState()` and the failing result object. Neither ever contains a
session token or a purchase id.

## 5. What this does NOT do, and what you need to decide

- **The game has no outfit.** There is no outfit art, no equip logic, no inventory and no shop screen in the
  game, and I did not invent any. After this stage the game *knows* whether the player owns the outfit
  (`purchases.owns("emmy_starter_outfit")`, `purchases.onChange(...)`) but nothing visible changes.
- **There is no purchase button.** Adding one needs a design decision (where, how it looks, what it says, what it
  shows when owned) and the art. Until the outfit exists, do not give players a way to pay for it: in live mode
  a paid outfit that changes nothing is a real problem. The console hook is available in the sandbox only.
- When you decide, a button only has to call `purchases.buy()` and show `result.message`
  (`messageFor(code)` has a plain-language text for every code; none contains a token or an id). A `result`
  with `ok: false` and `paid: true` means the money moved but the confirmation is pending: tell the player not to
  pay again (the messages already do).

## 6. Notes for whoever maintains this

- `vatarIntegration.test.js` forbids `fetch(` in every `src/**/*.js` file, to stop anything loading the SDK. The
  only change is an exemption for `purchases.js`, with stricter checks on it: exactly one `fetch(` call and no web
  address at all, only the two same-origin paths.
- Do not set a `mode` on the request (a test guards it): the backend only accepts requests whose `Origin` is its
  own site, and a `same-origin` request under a no-referrer policy can be sent with `Origin: null`.
- Vatar's per-player limits: `session()` 10 a minute, `purchases()` 20 a minute, `purchase()` one every 3 seconds.
  The service is built to stay far under them (shared requests, no loops).
- The backend decides everything. The game never needs, stores or logs a Vatar secret: it only ever holds the
  15-minute session Vatar hands it, sends it to the backend and forgets it.

## 7. Not documented by Vatar, or not tested

- Real pay-sheet behaviour, `onPurchase` timing after a trip to the payment page, and what a refund looks like
  in the sandbox. Vatar's docs describe none of the last. Refund removal is tested against the backend's
  documented behaviour only.
- Which error codes `Vatar.session()` can raise. The docs list codes for the SDK as a whole; the service maps
  the plausible ones (`rate_limited`, `timeout`, `signed_out`, `not_framed`, `off`, `error`) and treats the rest as a
  temporary failure.
- Whether a purchase the backend holds for `manual_review` stays in `Vatar.purchases()` (it should, because it is
  never marked delivered). The game then asks about it at every start; it costs one cheap request.
- **Compatibility with your own `vatar.js`.** The integration tests demonstrate that the purchase service starts on the
  bridge in the 3 December ZIP. If your project's `vatar.js` has changed since, run
  `tests/vatarPurchasesBridge.test.js`: its first group names any member the service needs that the bridge lacks.
- The full game build (`npm run build`) was not run where this was made.
