/** Every SQL statement the admin store runs, with its schema and the columns added on open. */

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS admin_override (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_action (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  action  TEXT NOT NULL,
  target  TEXT,
  params  TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail  TEXT
);
CREATE INDEX IF NOT EXISTS idx_admin_action_at ON admin_action(at);

CREATE TABLE IF NOT EXISTS operator_withdrawal (
  id          TEXT PRIMARY KEY,
  scope       TEXT NOT NULL,
  source      TEXT NOT NULL,
  address     TEXT NOT NULL,
  amount_sats TEXT NOT NULL,
  fee_sats    TEXT,
  reference   TEXT,
  state       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_operator_withdrawal_scope_at ON operator_withdrawal(scope, created_at);
CREATE INDEX IF NOT EXISTS idx_operator_withdrawal_pending ON operator_withdrawal(state) WHERE state IN ('sending', 'uncertain');

CREATE TABLE IF NOT EXISTS balance_checkpoint (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  complete INTEGER NOT NULL,
  snapshot TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_balance_checkpoint_scope ON balance_checkpoint(scope, complete, id);
CREATE INDEX IF NOT EXISTS idx_balance_checkpoint_latest ON balance_checkpoint(scope, id);

CREATE TABLE IF NOT EXISTS balance_report_checkpoint (
  scope TEXT PRIMARY KEY,
  checkpoint_id INTEGER NOT NULL
);

-- The asset markets this deployment trades, one row per PAIR.
--
-- Its own table rather than rows in admin_override, which is a scalar key/value
-- store: a market is a record of eleven fields, and getOverrides() hands
-- settings.ts a Record<string, string> it layers onto a Config field by field.
-- Packing a market into one JSON value would have to be special-cased out of
-- that path, and deleting ONE market is not "clearing a key" -- the two shapes
-- only look alike.
--
-- In THIS database rather than a sixth file, for the reason db/layout.ts gives
-- for the EVM tables: a table with no previous release has no file it already
-- has, so nothing can be stranded by putting it here, and a new suffixed path
-- would be another file for an operator to discover, back up and eventually
-- consolidate in service of a history it does not have. It lands in the
-- consolidated swap file or in the -admin one exactly as the two tables above
-- already do.
--
-- The key is DERIVED from the legs (see assetMarketConfig.assetMarketKey), so a
-- PRIMARY KEY on it is what makes one pair unrepresentable twice -- including
-- with its legs swapped, which would otherwise be two rows describing one market
-- with two different feeds.
CREATE TABLE IF NOT EXISTS admin_market (
  market_key      TEXT PRIMARY KEY,
  base            TEXT,
  quote           TEXT,
  base_decimals   INTEGER NOT NULL,
  quote_decimals  INTEGER NOT NULL,
  feed_url        TEXT NOT NULL,
  price_path      TEXT NOT NULL,
  sell_base_feed_url TEXT,
  sell_base_price_path TEXT,
  buy_base_feed_url TEXT,
  buy_base_price_path TEXT,
  public_feed_url TEXT,
  public_sell_base_feed_url TEXT,
  public_buy_base_feed_url TEXT,
  tolerance_bps   INTEGER NOT NULL,
  fee_bps         INTEGER NOT NULL,
  sell_base_fee_flat TEXT NOT NULL DEFAULT '0',
  buy_base_fee_flat  TEXT NOT NULL DEFAULT '0',
  sell_base_fee_bps  INTEGER,
  buy_base_fee_bps   INTEGER,
  sell_base_min   TEXT,
  sell_base_max   TEXT,
  buy_base_min    TEXT,
  buy_base_max    TEXT,
  enabled         INTEGER NOT NULL,
  symbol          TEXT,
  serves_offer    INTEGER NOT NULL DEFAULT 0,
  serves_rfq      INTEGER NOT NULL DEFAULT 1,
  rfq_sell_base   INTEGER NOT NULL DEFAULT 1,
  rfq_buy_base    INTEGER NOT NULL DEFAULT 1,
  carrier_mode    TEXT NOT NULL DEFAULT 'inherit',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- One row per swap the approval gate has held. HERE rather than a column on
-- each swap table: that is why the gate needs no migration on the money path.
-- A NULL approved_at is the pending state, which the gate reads directly.
-- amount is TEXT and asset_id NULL-for-BTC for the reason assetRfqSwaps.ts
-- gives: an asset's atomic units outrun SQLite's signed 64-bit INTEGER.
CREATE TABLE IF NOT EXISTS admin_swap_approval (
  swap_id      TEXT PRIMARY KEY,
  corridor     TEXT NOT NULL,
  asset_id     TEXT,
  amount       TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  approved_at  INTEGER
);

-- Scalar notifier state. Not a row in admin_override: getOverrides() hands
-- settings.ts a Record it layers onto Config. The balance-change key is no
-- longer written; the table stays so a database that has it still opens.
CREATE TABLE IF NOT EXISTS admin_notify_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- An operator's account of a stuck swap. The swap row stays stuck: that is the
-- incident record, and a note beside it does not rewrite it.
CREATE TABLE IF NOT EXISTS admin_stuck_resolution (
  corridor    TEXT NOT NULL,
  swap_id     TEXT NOT NULL,
  note        TEXT NOT NULL,
  resolved_at INTEGER NOT NULL,
  PRIMARY KEY (corridor, swap_id)
);

-- One-shot DATA migrations, by name. NOT a schema version: the ALTER loop below
-- is idempotent, so only a seed reading the ENVIRONMENT needs an explicit marker.
CREATE TABLE IF NOT EXISTS admin_migration (
  name TEXT PRIMARY KEY,
  at   INTEGER NOT NULL
);
`

// Exec'd AFTER migrate(): a table that shipped without `symbol` has no such
// column when SCHEMA runs. Partial, so an offer-only deployment's NULLs survive.
export const MIGRATED_SCHEMA = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_market_symbol ON admin_market(symbol) WHERE symbol IS NOT NULL;
UPDATE operator_withdrawal SET state = 'asset_sent' WHERE asset_id IS NOT NULL AND state = 'sent';
`

export const MIGRATIONS: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> = [
  [
    'admin_market',
    [
      ['sell_base_fee_flat', "TEXT NOT NULL DEFAULT '0'"],
      ['buy_base_fee_flat', "TEXT NOT NULL DEFAULT '0'"],
      ['sell_base_fee_bps', 'INTEGER'],
      ['buy_base_fee_bps', 'INTEGER'],
      ['sell_base_feed_url', 'TEXT'],
      ['sell_base_price_path', 'TEXT'],
      ['buy_base_feed_url', 'TEXT'],
      ['buy_base_price_path', 'TEXT'],
      ['public_feed_url', 'TEXT'],
      ['public_sell_base_feed_url', 'TEXT'],
      ['public_buy_base_feed_url', 'TEXT'],
      ['symbol', 'TEXT'],
      // What a row an OLDER binary inserted means on roll-forward: offers have
      // always needed declaring, RFQ has always served any enabled one-leg row.
      ['serves_offer', 'INTEGER NOT NULL DEFAULT 0'],
      ['serves_rfq', 'INTEGER NOT NULL DEFAULT 1'],
      ['rfq_sell_base', 'INTEGER NOT NULL DEFAULT 1'],
      ['rfq_buy_base', 'INTEGER NOT NULL DEFAULT 1'],
      ['carrier_mode', "TEXT NOT NULL DEFAULT 'inherit'"],
    ],
  ],
  ['admin_action', [['revision', 'TEXT']]],
  [
    'operator_withdrawal',
    [
      ['asset_id', 'TEXT'],
      ['asset_input', 'TEXT'],
      ['btc_input', 'TEXT'],
      ['selected_inputs', 'TEXT'],
    ],
  ],
]

export const withdrawalColumns = 'PRAGMA table_info(operator_withdrawal)'
export const addWithdrawalAssetAmount =
  'ALTER TABLE operator_withdrawal ADD COLUMN asset_amount TEXT CHECK ((asset_id IS NULL) = (asset_amount IS NULL))'

export const approvalColumns = "SELECT name FROM pragma_table_info('admin_swap_approval')"

export const dropApprovals = 'DROP TABLE admin_swap_approval'

export const migrationByName = 'SELECT name FROM admin_migration WHERE name = ?'

export const markMigrationDoneOnce = 'INSERT OR IGNORE INTO admin_migration (name, at) VALUES (?, ?)'

export const seedMarketServing =
  'UPDATE admin_market SET symbol = ?, serves_offer = ?, serves_rfq = ?, rfq_sell_base = ?, ' +
  'rfq_buy_base = ? WHERE market_key = ?'

export const markMigrationDone = 'INSERT INTO admin_migration (name, at) VALUES (?, ?)'

export const setMarketSymbol = 'UPDATE admin_market SET symbol = ? WHERE market_key = ?'

export const closeMarketRfq = 'UPDATE admin_market SET serves_rfq = 0 WHERE market_key = ?'

export const allOverrides = 'SELECT key, value FROM admin_override'

export const deleteOverride = 'DELETE FROM admin_override WHERE key = ?'

export const upsertOverride =
  'INSERT INTO admin_override (key, value, updated_at) VALUES (?, ?, ?) ' +
  'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'

export const clearMarketSymbol = 'UPDATE admin_market SET symbol = NULL WHERE market_key = ?'

export const revertMarketServing =
  'UPDATE admin_market SET symbol = ?, serves_offer = ?, serves_rfq = ?, rfq_sell_base = ?, ' +
  'rfq_buy_base = ?, updated_at = ? WHERE market_key = ?'

export const allMarkets = 'SELECT * FROM admin_market ORDER BY market_key'

export const marketByKey = 'SELECT * FROM admin_market WHERE market_key = ?'

export const upsertMarket =
  'INSERT INTO admin_market (market_key, base, quote, base_decimals, quote_decimals, feed_url, price_path, ' +
  'sell_base_feed_url, sell_base_price_path, buy_base_feed_url, buy_base_price_path, ' +
  'public_feed_url, public_sell_base_feed_url, public_buy_base_feed_url, ' +
  'tolerance_bps, fee_bps, sell_base_fee_flat, buy_base_fee_flat, sell_base_fee_bps, buy_base_fee_bps, ' +
  'sell_base_min, sell_base_max, buy_base_min, buy_base_max, enabled, symbol, serves_offer, serves_rfq, ' +
  'rfq_sell_base, rfq_buy_base, carrier_mode, created_at, updated_at) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
  'ON CONFLICT(market_key) DO UPDATE SET base = excluded.base, quote = excluded.quote, ' +
  'base_decimals = excluded.base_decimals, quote_decimals = excluded.quote_decimals, ' +
  'feed_url = excluded.feed_url, price_path = excluded.price_path, ' +
  'sell_base_feed_url = excluded.sell_base_feed_url, sell_base_price_path = excluded.sell_base_price_path, ' +
  'buy_base_feed_url = excluded.buy_base_feed_url, buy_base_price_path = excluded.buy_base_price_path, ' +
  'public_feed_url = CASE WHEN ? THEN excluded.public_feed_url ' +
  'WHEN admin_market.feed_url = excluded.feed_url THEN admin_market.public_feed_url END, ' +
  'public_sell_base_feed_url = CASE WHEN ? THEN excluded.public_sell_base_feed_url ' +
  'WHEN admin_market.sell_base_feed_url = excluded.sell_base_feed_url THEN admin_market.public_sell_base_feed_url END, ' +
  'public_buy_base_feed_url = CASE WHEN ? THEN excluded.public_buy_base_feed_url ' +
  'WHEN admin_market.buy_base_feed_url = excluded.buy_base_feed_url THEN admin_market.public_buy_base_feed_url END, ' +
  'tolerance_bps = excluded.tolerance_bps, fee_bps = excluded.fee_bps, ' +
  'sell_base_fee_flat = excluded.sell_base_fee_flat, buy_base_fee_flat = excluded.buy_base_fee_flat, ' +
  'sell_base_fee_bps = excluded.sell_base_fee_bps, buy_base_fee_bps = excluded.buy_base_fee_bps, ' +
  'sell_base_min = excluded.sell_base_min, sell_base_max = excluded.sell_base_max, ' +
  'buy_base_min = excluded.buy_base_min, buy_base_max = excluded.buy_base_max, ' +
  'symbol = excluded.symbol, serves_offer = excluded.serves_offer, serves_rfq = excluded.serves_rfq, ' +
  'rfq_sell_base = excluded.rfq_sell_base, rfq_buy_base = excluded.rfq_buy_base, ' +
  'carrier_mode = excluded.carrier_mode, ' +
  'enabled = excluded.enabled, updated_at = excluded.updated_at'

export const deleteMarket = 'DELETE FROM admin_market WHERE market_key = ?'

export const insertBalanceCheckpoint =
  'INSERT INTO balance_checkpoint (scope, complete, snapshot) SELECT ?, ?, ? ' +
  'WHERE ? IS NULL OR (SELECT MAX(id) FROM balance_checkpoint WHERE scope = ? AND complete = 1) IS ? RETURNING id'

export const latestCompleteBalanceCheckpoint =
  'SELECT id, snapshot FROM balance_checkpoint WHERE scope = ? AND complete = 1 ORDER BY id DESC LIMIT 1'

export const completeBalanceCheckpointsBetween =
  'SELECT id, snapshot FROM balance_checkpoint WHERE scope = ? AND complete = 1 AND id > ? AND id < ? ORDER BY id LIMIT ?'

export const latestBalanceCheckpoint =
  'SELECT id, snapshot FROM balance_checkpoint WHERE scope = ? ORDER BY id DESC LIMIT 1'

export const previousBalanceReportCheckpoint =
  'SELECT c.id, c.snapshot FROM balance_checkpoint c JOIN balance_report_checkpoint r ' +
  'ON c.id = r.checkpoint_id AND c.scope = r.scope WHERE r.scope = ?'

export const markBalanceReportCheckpoint =
  'INSERT INTO balance_report_checkpoint (scope, checkpoint_id) ' +
  'SELECT scope, id FROM balance_checkpoint WHERE id = ? AND complete = 1 ' +
  'ON CONFLICT(scope) DO UPDATE SET checkpoint_id = excluded.checkpoint_id ' +
  'WHERE excluded.checkpoint_id > balance_report_checkpoint.checkpoint_id'

export const listBalanceCheckpoints =
  'SELECT id, snapshot FROM balance_checkpoint WHERE scope = ? ORDER BY id DESC LIMIT ?'

export const insertAction =
  'INSERT INTO admin_action (at, action, target, params, outcome, detail, revision) VALUES (?, ?, ?, ?, ?, ?, ?)'

export const insertOperatorWithdrawal =
  'INSERT INTO operator_withdrawal (id, scope, source, address, amount_sats, asset_id, asset_amount, state, created_at, updated_at) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'

export const operatorWithdrawalById = 'SELECT * FROM operator_withdrawal WHERE id = ?'

// The network and provider key in balanceCheckpointScope identify the wallet across rail changes.
const pendingWalletWithdrawals = `
  SELECT w.* FROM operator_withdrawal AS w, (SELECT ? AS scope) AS target
  WHERE w.state IN ('sending', 'uncertain')
    AND (w.scope = target.scope OR CASE WHEN json_valid(w.scope) AND json_valid(target.scope) THEN
      json_extract(w.scope, '$[1]') = json_extract(target.scope, '$[1]') AND
      json_extract(w.scope, '$[3]') = json_extract(target.scope, '$[3]')
    END)`

export const pendingWithdrawalInputs = `
  SELECT coin.value AS outpoint FROM (${pendingWalletWithdrawals}) AS w,
       json_each(COALESCE(w.selected_inputs, json_array(COALESCE(w.asset_input, w.btc_input)))) AS coin
  WHERE coin.value IS NOT NULL`

export const transitionOperatorWithdrawal = `
  UPDATE operator_withdrawal SET state = ?, fee_sats = ?, reference = ?, asset_input = ?, btc_input = ?,
    selected_inputs = COALESCE(?, selected_inputs), updated_at = ?
  WHERE id = ? AND state = ? AND NOT EXISTS (
    SELECT 1 FROM (${pendingWithdrawalInputs}) WHERE outpoint IN (SELECT value FROM json_each(?))
  )`

export const listOperatorWithdrawals =
  "SELECT * FROM operator_withdrawal WHERE scope = ? AND (created_at >= ? OR state IN ('sending', 'uncertain')) " +
  'ORDER BY created_at, id'

export const reconciliationWithdrawals = `
  SELECT * FROM operator_withdrawal WHERE scope = ? AND created_at >= ?
  UNION ${pendingWalletWithdrawals}
  ORDER BY created_at, id`

export const insertApprovalRequest =
  'INSERT INTO admin_swap_approval (swap_id, corridor, asset_id, amount, requested_at, approved_at) ' +
  'VALUES (?, ?, ?, ?, ?, NULL) ON CONFLICT(swap_id) DO NOTHING'

export const approveSwap = 'UPDATE admin_swap_approval SET approved_at = ? WHERE swap_id = ?'

export const swapApprovedAt = 'SELECT approved_at FROM admin_swap_approval WHERE swap_id = ?'

export const notifyStateByKey = 'SELECT value FROM admin_notify_state WHERE key = ?'

export const upsertNotifyState =
  'INSERT INTO admin_notify_state (key, value, updated_at) VALUES (?, ?, ?) ' +
  'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'

export const pendingApprovals =
  'SELECT * FROM admin_swap_approval WHERE approved_at IS NULL ORDER BY requested_at, swap_id'

export const upsertStuckResolution =
  'INSERT INTO admin_stuck_resolution (corridor, swap_id, note, resolved_at) VALUES (?, ?, ?, ?) ' +
  'ON CONFLICT(corridor, swap_id) DO UPDATE SET note = excluded.note, resolved_at = excluded.resolved_at'

export const stuckResolutions = 'SELECT corridor, swap_id, note, resolved_at FROM admin_stuck_resolution'

export const listActions = 'SELECT * FROM admin_action ORDER BY at DESC, id DESC LIMIT ?'
