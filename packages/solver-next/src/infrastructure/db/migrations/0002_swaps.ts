import { Migration } from './migration.js'

export const SWAPS = Migration.of(
  2,
  'swaps',
  `
-- Its state is not kept: the outcome where there is one, else what its two legs say together.
CREATE TABLE swap (
  id           TEXT PRIMARY KEY,
  revision     INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL,
  valid_until  INTEGER,
  amount_mode  TEXT NOT NULL CHECK (amount_mode IN ('exactIn', 'exactOut')),
  rfq_id       TEXT,
  payment_hash TEXT CHECK (length(payment_hash) = 64), -- null: both legs move in one transaction
  preimage     TEXT CHECK (length(preimage) = 64),
  outcome      TEXT CHECK (outcome IN ('refused', 'lost', 'stuck')),
  reason       TEXT CHECK (json_valid(reason)),
  outcome_at   INTEGER,
  wake_at      INTEGER, -- null: nothing left to do
  CHECK ((outcome IS NULL) = (reason IS NULL) AND (outcome IS NULL) = (outcome_at IS NULL)),
  CHECK (preimage IS NULL OR payment_hash IS NOT NULL)
) STRICT, WITHOUT ROWID;

CREATE TABLE swap_leg (
  swap_id         TEXT NOT NULL REFERENCES swap,
  side            TEXT NOT NULL CHECK (side IN ('from', 'to')),
  contract        TEXT NOT NULL CHECK (contract IN ('vhtlc', 'lightning', 'onchain-htlc', 'asset_swap', 'asset_swap_payout')),
  asset           TEXT NOT NULL REFERENCES asset,
  amount          TEXT NOT NULL CHECK (amount NOT GLOB '*[^0-9]*' AND amount GLOB '[1-9]*'),
  fee             TEXT CHECK (fee NOT GLOB '*[^0-9]*'),
  state           TEXT NOT NULL CHECK (state IN ('pending', 'locking', 'locked', 'claiming', 'claimed', 'refunding', 'refunded')),
  since           INTEGER NOT NULL,
  refund_opens_at INTEGER,
  PRIMARY KEY (swap_id, side)
) STRICT, WITHOUT ROWID;

CREATE TABLE leg_vhtlc (
  swap_id                 TEXT NOT NULL,
  side                    TEXT NOT NULL,
  version                 TEXT,
  pk_script               TEXT NOT NULL, -- as given out: it must outlive the code that made it
  sender_key              TEXT NOT NULL,
  receiver_key            TEXT NOT NULL,
  operator_key            TEXT NOT NULL,
  emulator_key            TEXT,
  client_refund_key       TEXT,
  refund_script           TEXT,
  receiver_script         TEXT,
  refund_locktime         INTEGER NOT NULL,
  claim_delay             INTEGER NOT NULL,
  refund_delay            INTEGER NOT NULL,
  unilateral_refund_delay INTEGER NOT NULL,
  is_non_interactive      INTEGER NOT NULL CHECK (is_non_interactive IN (0, 1)),
  claim_packet            TEXT,
  quoted_refund_opens_at  INTEGER,
  PRIMARY KEY (swap_id, side),
  CHECK (claim_packet IS NULL OR side = 'to'),
  CHECK (quoted_refund_opens_at IS NULL OR side = 'from'),
  FOREIGN KEY (swap_id, side) REFERENCES swap_leg
) STRICT, WITHOUT ROWID;

CREATE TABLE leg_hold_invoice (
  swap_id         TEXT NOT NULL,
  side            TEXT NOT NULL CHECK (side = 'from'),
  invoice         TEXT NOT NULL,
  issued_by       TEXT, -- our node and wallet
  hold_expires_at INTEGER,
  PRIMARY KEY (swap_id, side),
  FOREIGN KEY (swap_id, side) REFERENCES swap_leg
) STRICT, WITHOUT ROWID;

CREATE TABLE leg_invoice_payment (
  swap_id            TEXT NOT NULL,
  side               TEXT NOT NULL CHECK (side = 'to'),
  invoice            TEXT NOT NULL,
  idempotency_key    TEXT NOT NULL UNIQUE, -- one for every attempt
  quoted_routing_fee TEXT,
  fee_handle         TEXT,
  PRIMARY KEY (swap_id, side),
  FOREIGN KEY (swap_id, side) REFERENCES swap_leg
) STRICT, WITHOUT ROWID;

CREATE TABLE leg_onchain_htlc (
  swap_id           TEXT NOT NULL,
  side              TEXT NOT NULL,
  pk_script         TEXT NOT NULL,
  claim_key         TEXT NOT NULL,
  refund_key        TEXT NOT NULL,
  refund_locktime   INTEGER NOT NULL,
  refund_csv_delay  INTEGER,
  min_confirmations INTEGER NOT NULL,
  PRIMARY KEY (swap_id, side),
  FOREIGN KEY (swap_id, side) REFERENCES swap_leg
) STRICT, WITHOUT ROWID;

-- The payout leg has no contract of its own: it is an output to maker_script in the transaction that takes the offer.
CREATE TABLE leg_asset_swap (
  swap_id      TEXT NOT NULL,
  side         TEXT NOT NULL CHECK (side = 'from'),
  version      TEXT,
  pk_script    TEXT NOT NULL,
  maker_script TEXT NOT NULL,
  maker_key    TEXT NOT NULL,
  solver_key   TEXT NOT NULL,
  emulator_key TEXT,
  quoted_price TEXT,
  filled_price TEXT,
  PRIMARY KEY (swap_id, side),
  FOREIGN KEY (swap_id, side) REFERENCES swap_leg
) STRICT, WITHOUT ROWID;

CREATE TABLE leg_output (
  txid             TEXT NOT NULL,
  vout             INTEGER NOT NULL,
  swap_id          TEXT NOT NULL,
  side             TEXT NOT NULL,
  amount           TEXT NOT NULL CHECK (amount NOT GLOB '*[^0-9]*' AND amount GLOB '[1-9]*'),
  batch_expires_at INTEGER,
  confirmed_at     INTEGER,
  PRIMARY KEY (txid, vout), -- one leg of one swap, ever
  FOREIGN KEY (swap_id, side) REFERENCES swap_leg
) STRICT, WITHOUT ROWID;

-- Written before anything is sent.
CREATE TABLE attempt (
  swap_id    TEXT NOT NULL,
  side       TEXT NOT NULL,
  action     TEXT NOT NULL CHECK (action IN ('lock', 'claim', 'refund')),
  number     INTEGER NOT NULL CHECK (number > 0),
  started_at INTEGER NOT NULL,
  sent_from  TEXT,
  raw_tx     TEXT, -- signed, and sent again as it is
  fee_rate   REAL,
  reference  TEXT,
  result     TEXT NOT NULL DEFAULT 'unknown' CHECK (result IN ('unknown', 'not_sent', 'sent', 'returned')),
  PRIMARY KEY (swap_id, side, action, number),
  CHECK (result <> 'sent' OR reference IS NOT NULL),
  CHECK (sent_from IS NULL OR (raw_tx IS NULL AND fee_rate IS NULL)), -- a payment, or a transaction
  FOREIGN KEY (swap_id, side) REFERENCES swap_leg
) STRICT, WITHOUT ROWID;

-- What a leg or the outcome was before. What it is now stands on the swap alone.
CREATE TABLE swap_history (
  swap_id TEXT NOT NULL REFERENCES swap,
  number  INTEGER NOT NULL,
  subject TEXT NOT NULL CHECK (subject IN ('from', 'to', 'outcome')),
  was     TEXT NOT NULL,
  reason  TEXT,
  since   INTEGER NOT NULL,
  PRIMARY KEY (swap_id, number)
) STRICT, WITHOUT ROWID;

CREATE UNIQUE INDEX swap_live_hash ON swap (payment_hash) WHERE outcome IS NOT 'refused';
CREATE INDEX swap_by_hash ON swap (payment_hash) WHERE payment_hash IS NOT NULL;
CREATE INDEX swap_by_rfq ON swap (rfq_id) WHERE rfq_id IS NOT NULL;
CREATE INDEX swap_due ON swap (wake_at) WHERE wake_at IS NOT NULL;
CREATE INDEX swap_stuck ON swap (outcome_at) WHERE outcome = 'stuck';
CREATE INDEX swap_by_time ON swap (created_at, id);
CREATE INDEX leg_vhtlc_by_script ON leg_vhtlc (pk_script);
CREATE INDEX leg_asset_swap_by_script ON leg_asset_swap (pk_script);
CREATE INDEX leg_output_by_leg ON leg_output (swap_id, side);
CREATE INDEX attempt_by_reference ON attempt (reference) WHERE reference IS NOT NULL;

CREATE TRIGGER payout_needs_its_deposit BEFORE INSERT ON attempt WHEN NEW.side = 'to' AND NEW.action = 'lock'
BEGIN
  SELECT RAISE(ABORT, 'swap_is_over') WHERE EXISTS (SELECT 1 FROM swap WHERE id = NEW.swap_id AND outcome IS NOT NULL);
  SELECT RAISE(ABORT, 'deposit_already_handed_back')
   WHERE EXISTS (SELECT 1 FROM attempt WHERE swap_id = NEW.swap_id AND side = 'from' AND action = 'refund' AND result <> 'not_sent');
END;

CREATE TRIGGER deposit_waits_for_the_payout BEFORE INSERT ON attempt WHEN NEW.side = 'from' AND NEW.action = 'refund'
BEGIN
  SELECT RAISE(ABORT, 'payout_may_be_out')
   WHERE (SELECT state FROM swap_leg WHERE swap_id = NEW.swap_id AND side = 'to') <> 'refunded'
     AND EXISTS (SELECT 1 FROM attempt WHERE swap_id = NEW.swap_id AND side = 'to' AND action = 'lock'
                    AND result IN ('unknown', 'sent'));
END;

CREATE TRIGGER attempt_learns_its_result_once BEFORE UPDATE OF result ON attempt
WHEN NEW.result <> OLD.result AND NOT (OLD.result = 'unknown' OR (OLD.result = 'sent' AND NEW.result = 'returned'))
BEGIN SELECT RAISE(ABORT, 'attempt_already_ended'); END;

CREATE TRIGGER attempt_is_never_deleted BEFORE DELETE ON attempt BEGIN SELECT RAISE(ABORT, 'attempt_is_kept'); END;

CREATE TRIGGER leg_keeps_its_history AFTER UPDATE OF state ON swap_leg WHEN NEW.state <> OLD.state
BEGIN
  INSERT INTO swap_history SELECT OLD.swap_id, count(*) + 1, OLD.side, OLD.state, NULL, OLD.since FROM swap_history WHERE swap_id = OLD.swap_id;
END;

CREATE TRIGGER outcome_keeps_its_history AFTER UPDATE OF outcome, reason ON swap
WHEN OLD.outcome IS NOT NULL AND (NEW.outcome IS NOT OLD.outcome OR NEW.reason IS NOT OLD.reason)
BEGIN
  INSERT INTO swap_history SELECT OLD.id, count(*) + 1, 'outcome', OLD.outcome, OLD.reason, OLD.outcome_at FROM swap_history WHERE swap_id = OLD.id;
END;
`,
)
