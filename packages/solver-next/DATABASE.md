# The database

Drawn from the migrations by `schema.test.ts`; not edited by hand.

## A swap and what moved

The state of a swap is not a column: it is the outcome, or else what the two legs say together.

```mermaid
erDiagram
  swap {
    TEXT id PK
    INTEGER revision
    INTEGER created_at
    INTEGER valid_until "optional"
    TEXT amount_mode
    TEXT rfq_id "optional"
    TEXT payment_hash "optional"
    TEXT preimage "optional"
    TEXT outcome "optional"
    TEXT reason "optional"
    INTEGER outcome_at "optional"
    INTEGER wake_at "optional"
  }
  swap_leg {
    TEXT swap_id PK, FK
    TEXT side PK
    TEXT contract
    TEXT asset FK
    TEXT amount
    TEXT fee "optional"
    TEXT state
    INTEGER since
    INTEGER refund_opens_at "optional"
  }
  swap ||--o{ swap_leg : swap_id
  attempt {
    TEXT swap_id PK, FK
    TEXT side PK, FK
    TEXT action PK
    INTEGER number PK
    INTEGER started_at
    TEXT sent_from "optional"
    TEXT raw_tx "optional"
    REAL fee_rate "optional"
    TEXT reference "optional"
    TEXT result
  }
  swap_leg ||--o{ attempt : side
  leg_output {
    TEXT txid PK
    INTEGER vout PK
    TEXT swap_id FK
    TEXT side FK
    TEXT amount
    INTEGER batch_expires_at "optional"
    INTEGER confirmed_at "optional"
  }
  swap_leg ||--o{ leg_output : side
  swap_history {
    TEXT swap_id PK, FK
    INTEGER number PK
    TEXT subject
    TEXT was
    TEXT reason "optional"
    INTEGER since
  }
  swap ||--o{ swap_history : swap_id
```

## The terms of a leg

One table for each kind of contract. A leg has a row in the one its contract names.

```mermaid
erDiagram
  swap_leg {
    TEXT swap_id PK, FK
    TEXT side PK
    TEXT contract
    TEXT asset FK
    TEXT amount
    TEXT fee "optional"
    TEXT state
    INTEGER since
    INTEGER refund_opens_at "optional"
  }
  leg_vhtlc {
    TEXT swap_id PK, FK
    TEXT side PK, FK
    TEXT version "optional"
    TEXT pk_script
    TEXT sender_key
    TEXT receiver_key
    TEXT operator_key
    TEXT emulator_key "optional"
    TEXT client_refund_key "optional"
    TEXT refund_script "optional"
    TEXT receiver_script "optional"
    INTEGER refund_locktime
    INTEGER claim_delay
    INTEGER refund_delay
    INTEGER unilateral_refund_delay
    INTEGER is_non_interactive
    TEXT claim_packet "optional"
    INTEGER quoted_refund_opens_at "optional"
  }
  swap_leg ||--o{ leg_vhtlc : side
  leg_hold_invoice {
    TEXT swap_id PK, FK
    TEXT side PK, FK
    TEXT invoice
    TEXT issued_by "optional"
    INTEGER hold_expires_at "optional"
  }
  swap_leg ||--o{ leg_hold_invoice : side
  leg_invoice_payment {
    TEXT swap_id PK, FK
    TEXT side PK, FK
    TEXT invoice
    TEXT idempotency_key
    TEXT quoted_routing_fee "optional"
    TEXT fee_handle "optional"
  }
  swap_leg ||--o{ leg_invoice_payment : side
  leg_onchain_htlc {
    TEXT swap_id PK, FK
    TEXT side PK, FK
    TEXT pk_script
    TEXT claim_key
    TEXT refund_key
    INTEGER refund_locktime
    INTEGER refund_csv_delay "optional"
    INTEGER min_confirmations
  }
  swap_leg ||--o{ leg_onchain_htlc : side
  leg_asset_swap {
    TEXT swap_id PK, FK
    TEXT side PK, FK
    TEXT version "optional"
    TEXT pk_script
    TEXT maker_script
    TEXT maker_key
    TEXT solver_key
    TEXT emulator_key "optional"
    TEXT quoted_price "optional"
    TEXT filled_price "optional"
  }
  swap_leg ||--o{ leg_asset_swap : side
```

## The ledger

An entry moves one amount between two accounts of the same asset, and is never edited.

```mermaid
erDiagram
  ledger_entry {
    TEXT key PK
    INTEGER at
    TEXT swap_id FK "optional"
    TEXT debit FK
    TEXT credit FK
    TEXT asset FK
    TEXT amount
  }
  account ||--o{ ledger_entry : asset
  account ||--o{ ledger_entry : asset
  account {
    TEXT name PK
    TEXT asset PK, FK
    TEXT kind
  }
```

## Markets

What is for sale, and the price and limits each way.

```mermaid
erDiagram
  asset {
    TEXT id PK
    INTEGER decimals "optional"
  }
  market {
    TEXT base PK, FK
    TEXT quote PK, FK
    TEXT symbol "optional"
    INTEGER is_enabled
    INTEGER tolerance_bps
    TEXT carrier_mode
    INTEGER created_at
    INTEGER updated_at
  }
  asset ||--o{ market : quote
  asset ||--o{ market : base
  market_side {
    TEXT base PK, FK
    TEXT quote PK, FK
    TEXT client_gives PK
    INTEGER is_enabled
    TEXT feed_url
    TEXT price_path
    TEXT public_feed_url "optional"
    TEXT fee_flat
    INTEGER fee_bps
    TEXT min_amount "optional"
    TEXT max_amount "optional"
  }
  market ||--o{ market_side : quote
```
