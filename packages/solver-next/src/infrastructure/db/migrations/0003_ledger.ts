import { Migration } from './migration.js'

export const LEDGER = Migration.of(
  3,
  'ledger',
  `
CREATE TABLE account (
  name  TEXT NOT NULL,
  asset TEXT NOT NULL REFERENCES asset,
  kind  TEXT NOT NULL CHECK (kind IN ('asset', 'clearing', 'income', 'expense', 'equity')),
  PRIMARY KEY (name, asset)
) STRICT, WITHOUT ROWID;

-- One amount between two accounts of one asset, so the books balance by their shape.
-- Written in the transaction that saves what it follows from. A mistake is put right by an entry the other way.
CREATE TABLE ledger_entry (
  key     TEXT PRIMARY KEY, -- what moved: the same movement is booked once
  at      INTEGER NOT NULL,
  swap_id TEXT REFERENCES swap, -- null: a movement of the treasury
  debit   TEXT NOT NULL,
  credit  TEXT NOT NULL,
  asset   TEXT NOT NULL,
  amount  TEXT NOT NULL CHECK (amount NOT GLOB '*[^0-9]*' AND amount GLOB '[1-9]*'),
  CHECK (debit <> credit),
  FOREIGN KEY (debit, asset) REFERENCES account,
  FOREIGN KEY (credit, asset) REFERENCES account
) STRICT, WITHOUT ROWID;

CREATE INDEX ledger_entry_by_swap ON ledger_entry (swap_id) WHERE swap_id IS NOT NULL;
CREATE INDEX ledger_entry_by_debit ON ledger_entry (debit, asset, at);
CREATE INDEX ledger_entry_by_credit ON ledger_entry (credit, asset, at);

CREATE TRIGGER ledger_is_never_changed BEFORE UPDATE ON ledger_entry BEGIN SELECT RAISE(ABORT, 'ledger_is_append_only'); END;

CREATE TRIGGER ledger_is_never_deleted BEFORE DELETE ON ledger_entry BEGIN SELECT RAISE(ABORT, 'ledger_is_append_only'); END;
`,
)
