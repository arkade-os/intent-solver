/** Every SQL statement the asset RFQ swap store runs. */

const COLUMNS = `
  id               TEXT PRIMARY KEY,
  state            TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  rfq_id           TEXT NOT NULL,
  pair             TEXT NOT NULL,
  from_asset_id    TEXT,
  from_amount      TEXT NOT NULL,
  from_decimals    INTEGER,
  from_flat_fee    TEXT,
  to_asset_id      TEXT,
  to_amount        TEXT NOT NULL,
  to_decimals      INTEGER,
  to_spread        TEXT,
  maker_pk_script  TEXT NOT NULL,
  maker_public_key TEXT NOT NULL,
  offer_pk_script  TEXT NOT NULL,
  offer_address    TEXT NOT NULL,
  solver_pubkey    TEXT NOT NULL,
  valid_until      INTEGER NOT NULL,
  deposit_txid     TEXT,
  deposit_vout     INTEGER,
  fill_txid        TEXT,
  failure_reason   TEXT,
  quote_implied_mantissa TEXT,
  quote_implied_scale    INTEGER,
  quote_gives_base       INTEGER,
  fill_price_mantissa    TEXT,
  fill_price_scale       INTEGER,
  carrier_terms          TEXT,
  carrier_attempt        TEXT,
  fill_phase             TEXT,
  contract_version       TEXT,
  emulator_pubkey        TEXT
`

export const schema = (holdsOfferScriptStates: string): string => `
CREATE TABLE IF NOT EXISTS asset_rfq_swap (${COLUMNS});
CREATE INDEX IF NOT EXISTS idx_asset_rfq_swap_state ON asset_rfq_swap(state);

-- § 4.5's natural key. The atomic class has no payment hash, and the spec says
-- so outright: "a profile without one — the atomic class today — is identified
-- by rfq_id alone". UNIQUE across ALL states, not merely the live ones: a
-- reused rfq_id is a conflict whatever became of the first negotiation, which
-- is the rule the two send legs already enforce by looking the id up.
CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_rfq_swap_rfq_id ON asset_rfq_swap(rfq_id);

-- Two LIVE rows must never watch one offer address. Identical terms derive an
-- identical covenant (§ 7.2), so two negotiations can legitimately land on the
-- same script — and a single deposit there would then have two rows claiming
-- it, of which at most one fill can succeed. Partial, so a lapsed or stuck
-- negotiation does not block a later legitimate one at the same address.
CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_rfq_swap_live_offer
  ON asset_rfq_swap(offer_pk_script) WHERE state IN (${holdsOfferScriptStates});

CREATE TABLE IF NOT EXISTS asset_rfq_swap_event (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  swap_id    TEXT NOT NULL REFERENCES asset_rfq_swap(id),
  at         INTEGER NOT NULL,
  from_state TEXT,
  to_state   TEXT NOT NULL,
  detail     TEXT
);
CREATE INDEX IF NOT EXISTS idx_asset_rfq_swap_event_swap ON asset_rfq_swap_event(swap_id);
`

export const tableInfo = `PRAGMA table_info(asset_rfq_swap)`

export const ADDED_COLUMNS: readonly (readonly [column: string, type: string])[] = [
  ['quote_implied_mantissa', 'TEXT'],
  ['quote_implied_scale', 'INTEGER'],
  ['quote_gives_base', 'INTEGER'],
  ['from_decimals', 'INTEGER'],
  ['from_flat_fee', 'TEXT'],
  ['to_decimals', 'INTEGER'],
  ['to_spread', 'TEXT'],
  ['fill_price_mantissa', 'TEXT'],
  ['fill_price_scale', 'INTEGER'],
  ['carrier_terms', 'TEXT'],
  ['carrier_attempt', 'TEXT'],
  ['fill_phase', 'TEXT'],
  ['contract_version', 'TEXT'],
  ['emulator_pubkey', 'TEXT'],
]

export const legacyDirectedQuote = (contractVersion: string): string => `contract_version = '${contractVersion}'`

export const createLegacyDirectedOfferIndex = (legacyDirected: string): string =>
  `CREATE INDEX IF NOT EXISTS idx_asset_rfq_swap_legacy_directed_offer
      ON asset_rfq_swap(offer_pk_script) WHERE ${legacyDirected}`

export const recordFillMark = `UPDATE asset_rfq_swap SET fill_price_mantissa = ?, fill_price_scale = ?
      WHERE id = ? AND fill_price_mantissa IS NULL`

export const insertQuote = `INSERT INTO asset_rfq_swap (
         id, state, created_at, updated_at, rfq_id, pair, from_asset_id, from_amount,
         from_decimals, from_flat_fee, to_asset_id, to_amount, to_decimals, to_spread,
         maker_pk_script, maker_public_key, offer_pk_script,
         offer_address, solver_pubkey, valid_until, deposit_txid, deposit_vout, fill_txid, failure_reason,
         quote_implied_mantissa, quote_implied_scale, quote_gives_base, carrier_terms, contract_version, emulator_pubkey
       ) VALUES (?, 'quoted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?)`

export const byId = `SELECT * FROM asset_rfq_swap WHERE id = ?`

export const liveByOfferScript = (holdsOfferScriptStates: string): string =>
  `SELECT * FROM asset_rfq_swap WHERE offer_pk_script = ? AND state IN (${holdsOfferScriptStates})`

export const heldByLiveNegotiation = (liveStates: string): string =>
  `SELECT 1 AS held FROM asset_rfq_swap WHERE offer_pk_script = ? AND state IN (${liveStates})`

export const hasLegacyDirectedQuote = (legacyDirected: string): string =>
  `SELECT 1 FROM asset_rfq_swap WHERE offer_pk_script = ? AND ${legacyDirected} LIMIT 1`

export const committedSats = (outgoingStates: string, byPair: boolean): string =>
  `SELECT to_amount FROM asset_rfq_swap WHERE state IN (${outgoingStates}) AND to_asset_id IS NULL` +
  (byPair ? ' AND pair = ?' : '')

export const ledgerRows = (byPair: boolean): string =>
  `SELECT * FROM asset_rfq_swap WHERE updated_at >= ? AND updated_at < ?` +
  (byPair ? ' AND pair = ?' : '') +
  ` ORDER BY updated_at DESC LIMIT ?`

export const revertFilling = `UPDATE asset_rfq_swap SET state = 'funded', fill_phase = NULL, updated_at = ?
       WHERE id = ? AND state = 'filling' AND fill_phase = ?`

// The proof's outpoint in the WHERE: funded -> filling rewrites the deposit, and D1 has no lock.
export const revertSubmittingDirectFill = `UPDATE asset_rfq_swap SET state = 'funded', fill_phase = NULL, updated_at = ?
       WHERE id = ? AND state = 'filling' AND fill_phase = 'submitting'
       AND deposit_txid = ? AND deposit_vout = ? AND offer_pk_script = ?`

export const phaseIsSubmitting = `fill_phase = 'submitting'`

export const markSubmitting = `UPDATE asset_rfq_swap SET fill_phase = 'submitting', updated_at = ?
       WHERE id = ? AND state = 'filling' AND fill_phase = 'selecting'`

export const parkStuckDirectFill = `UPDATE asset_rfq_swap SET failure_reason = ?, updated_at = ?
       WHERE id = ? AND state = 'stuck' AND fill_phase = 'submitting' AND fill_txid IS NULL AND carrier_attempt IS NULL
       AND deposit_txid = ? AND deposit_vout = ? AND offer_pk_script = ?
       AND substr(COALESCE(failure_reason, ''), 1, ?) <> ?`

// Guarded HERE, not only in TypeScript: repairing and declining to repair must be one write.
// `substr` over `COALESCE`, never `LIKE` — that is case-insensitive and reads `_` as a wildcard.
export const repairStuckDirectFill = `UPDATE asset_rfq_swap SET state = 'funded', fill_phase = NULL,
       failure_reason = NULL, updated_at = ?
       WHERE id = ? AND state = 'stuck' AND fill_txid IS NULL AND carrier_attempt IS NULL
       AND deposit_txid = ? AND deposit_vout = ? AND offer_pk_script = ?
       AND substr(COALESCE(failure_reason, ''), 1, ?) <> ?`

export const resolveDirectFill = `UPDATE asset_rfq_swap SET state = ?, updated_at = ?, fill_txid = ?, failure_reason = ?
       WHERE id = ? AND state = ? AND deposit_txid = ? AND deposit_vout = ? AND offer_pk_script = ?
       AND fill_txid IS ? AND failure_reason IS ? AND carrier_attempt IS NULL`

export const carrierAttemptById = `SELECT carrier_attempt FROM asset_rfq_swap WHERE id = ?`

export const activeCarrierAttempt = `SELECT 1 FROM asset_rfq_swap
       WHERE id = ? AND state = 'filling' AND carrier_attempt = ?`

export const forSweep = (liveStates: string): string =>
  `SELECT * FROM asset_rfq_swap WHERE state IN (${liveStates}) OR (
       state = 'stuck' AND fill_txid IS NULL AND carrier_attempt IS NOT NULL
       AND substr(failure_reason, 1, ?) = ?
       AND CASE WHEN json_valid(carrier_terms) THEN json_extract(carrier_terms, '$.mode') END = 'recycle_receiver'
       AND CASE WHEN json_valid(carrier_attempt) THEN json_extract(carrier_attempt, '$.phase') END IN ('submitting', 'cancelling')
     ) ORDER BY created_at`

export const resolveParkedCarrier = `UPDATE asset_rfq_swap
       SET state = ?, updated_at = ?, fill_txid = ?, failure_reason = ?, carrier_attempt = ?
       WHERE id = ? AND state = 'stuck' AND fill_txid IS NULL AND failure_reason = ? AND carrier_attempt = ?`

export const carrierNotSettled = `CASE WHEN json_valid(carrier_attempt)
       THEN json_extract(carrier_attempt, '$.phase') END IS NOT 'settled'`

export const prepareCarrierAttempt = `UPDATE asset_rfq_swap SET carrier_attempt = ?
       WHERE id = ? AND state = 'filling' AND carrier_attempt IS NULL`

export const casCarrierAttempt = `UPDATE asset_rfq_swap SET carrier_attempt = ?
       WHERE id = ? AND state = 'filling' AND carrier_attempt = ?`

export const refuseCarrierAttempt = `UPDATE asset_rfq_swap SET carrier_attempt = ?, state = 'refused', failure_reason = ?, updated_at = ?
       WHERE id = ? AND state = 'filling' AND carrier_attempt = ?`

export const refuseUnattemptedCarrierFill = `UPDATE asset_rfq_swap SET state = 'refused', failure_reason = ?, updated_at = ?
       WHERE id = ? AND state = 'filling' AND carrier_attempt IS NULL`

// The decoder's per-phase fields (not unknown keys or unsafe numbers), so boot refuses what it would.
// One `json_valid` CASE guards it all: `json_extract` throws on text that is not JSON.
const attemptIsResolved = `CASE WHEN json_valid(carrier_attempt) THEN
       json_type(carrier_attempt, '$.v') = 'integer' AND json_extract(carrier_attempt, '$.v') = 1
       AND json_type(carrier_attempt, '$.snapshot') = 'object'
       AND CASE json_extract(carrier_attempt, '$.phase')
       WHEN 'not_submitted' THEN state = 'refused'
       AND COALESCE(json_type(carrier_attempt, '$.binding'), 'object') = 'object'
       AND json_type(carrier_attempt, '$.fill_txid') IS NULL
       WHEN 'cancelled' THEN state = 'refused'
       AND json_type(carrier_attempt, '$.binding') = 'object'
       AND json_type(carrier_attempt, '$.fill_txid') IS NULL
       WHEN 'settled' THEN (state = 'filled' OR (state = 'stuck' AND fill_txid = json_extract(carrier_attempt, '$.fill_txid')))
       AND json_type(carrier_attempt, '$.binding') = 'object'
       AND json_type(carrier_attempt, '$.fill_txid') = 'text'
       AND length(json_extract(carrier_attempt, '$.fill_txid')) = 64
       AND length(CAST(json_extract(carrier_attempt, '$.fill_txid') AS BLOB)) = 64
       AND json_extract(carrier_attempt, '$.fill_txid') NOT GLOB '*[^0-9a-f]*'
       ELSE 0 END END`

export const unresolvedCarrierAttempts = `SELECT * FROM asset_rfq_swap WHERE carrier_attempt IS NOT NULL
       AND NOT COALESCE(${attemptIsResolved}, 0)
       ORDER BY created_at ASC, id ASC`
