-- Emmy Hustle purchases (Vatar Games). Apply once to EACH D1 database (test and live).
-- Times are epoch milliseconds. No personal data is stored: player_id is the pseudonymous per-game
-- id from Vatar. Session tokens and secrets are never stored.

CREATE TABLE purchases (
  mode             TEXT    NOT NULL CHECK (mode IN ('test', 'live')),
  purchase_id      TEXT    NOT NULL,
  player_id        TEXT    NOT NULL,
  product_id       TEXT    NOT NULL,
  amount           INTEGER NOT NULL CHECK (amount >= 0),
  currency         TEXT    NOT NULL CHECK (length(currency) > 0),
  -- granted : the player owns the product because of this purchase
  -- revoked : Vatar explicitly confirmed a refund. Terminal, never goes back to granted
  -- review  : paid but NOT granted and NOT marked delivered, needs manual review or refund
  state            TEXT    NOT NULL CHECK (state IN ('granted', 'revoked', 'review')),
  review_reason    TEXT    CHECK (review_reason IN ('duplicate_paid', 'repurchase_after_refund')),
  vatar_status     TEXT    NOT NULL CHECK (vatar_status IN ('paid', 'delivered', 'refunded')),
  delivered_at     INTEGER,           -- when Vatar confirmed our deliver call, NULL = still to do
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  revoked_at       INTEGER,
  last_verified_at INTEGER NOT NULL,  -- last time Vatar itself confirmed this purchase
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (mode, purchase_id),
  CHECK (state <> 'review' OR review_reason IS NOT NULL),
  CHECK (state <> 'revoked' OR revoked_at IS NOT NULL)
);

-- D1 itself refuses a second active grant of the same product to the same player.
CREATE UNIQUE INDEX purchases_one_active_grant
  ON purchases (mode, player_id, product_id) WHERE state = 'granted';

CREATE INDEX purchases_by_player ON purchases (mode, player_id, product_id);
CREATE INDEX purchases_needing_review ON purchases (state) WHERE state = 'review';

-- Audit trail. Each event kind happens at most once per purchase (the UNIQUE index), so writing an
-- event is naturally idempotent: INSERT OR IGNORE. Events are always written in the same atomic
-- batch as the purchase change they describe.
CREATE TABLE purchase_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  mode        TEXT    NOT NULL CHECK (mode IN ('test', 'live')),
  purchase_id TEXT    NOT NULL,
  event       TEXT    NOT NULL CHECK (event IN
                ('granted', 'review', 'delivered', 'delivery_failed', 'refund_detected', 'revoked')),
  detail      TEXT,                   -- short code only, never free text from outside
  at          INTEGER NOT NULL
);
CREATE UNIQUE INDEX purchase_events_once ON purchase_events (mode, purchase_id, event);
