import { Migration } from './migration.js'

export const MARKETS = Migration.of(
  1,
  'markets',
  `
CREATE TABLE asset (
  id       TEXT PRIMARY KEY,
  decimals INTEGER
) STRICT, WITHOUT ROWID;

CREATE TABLE market (
  base          TEXT NOT NULL REFERENCES asset,
  quote         TEXT NOT NULL REFERENCES asset,
  symbol        TEXT UNIQUE,
  is_enabled    INTEGER NOT NULL CHECK (is_enabled IN (0, 1)),
  tolerance_bps INTEGER NOT NULL,
  carrier_mode  TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (base, quote)
) STRICT, WITHOUT ROWID;

CREATE TABLE market_side (
  base            TEXT NOT NULL,
  quote           TEXT NOT NULL,
  client_gives    TEXT NOT NULL CHECK (client_gives IN ('base', 'quote')),
  is_enabled      INTEGER NOT NULL CHECK (is_enabled IN (0, 1)),
  feed_url        TEXT NOT NULL,
  price_path      TEXT NOT NULL,
  public_feed_url TEXT,
  fee_flat        TEXT NOT NULL,
  fee_bps         INTEGER NOT NULL,
  min_amount      TEXT,
  max_amount      TEXT,
  PRIMARY KEY (base, quote, client_gives),
  FOREIGN KEY (base, quote) REFERENCES market
) STRICT, WITHOUT ROWID;
`,
)
