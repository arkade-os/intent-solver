# PoC: composable bridge settlement (RFC #55)

Execution proof that an integrator can sell Arkade BTC for an external
stablecoin by composing the existing BTC→asset NIS with an independently
operated unwrap. The solver never holds EVM inventory. The user never
signs an external claim. No new Arkade contract is introduced, and the
HTLC profiles are unchanged.

This is not the production RFC implementation.

The same public pair can be served by two compositions:

1. Arkade BTC → NIS → USDC-CX → Typhoon unwrap → external USDC
2. Arkade BTC → Lightning HTLC → Lightning bridge → external USDC

The second route needs the solver's existing Lightning liquidity. It needs
no wrapped asset, no stablecoin inventory, and no EVM wallet on the solver.

## Architecture

```mermaid
sequenceDiagram
    participant User
    participant Client
    participant Solver
    participant Bridge
    participant Anvil

    User->>Client: quote BTC to external USDC, exact out
    Client->>Solver: composed quote request
    Solver->>Bridge: POST /unwrap
    Bridge-->>Solver: treasury, min amount, fees, expiry, signature
    Solver->>Solver: NIS quote BTC to wrapped asset, payout = treasury
    Solver-->>Client: composition envelope around the asset RFQ quote
    Client->>Bridge: GET /quote/{id} with pinned identity
    Client->>Client: derive NIS locally, receiveAddress = treasury
    User->>Client: accept
    Client->>Client: persist route and quote ids
    Client->>Solver: fund NIS with BTC
    Solver->>Bridge: fill NIS, pay wrapped asset to treasury
    Bridge->>Anvil: ERC-20 transfer of net USDC
    Client->>Anvil: verify receipt, token, sender, recipient, amount, confirmations
    Client-->>User: settled
```

Three isolated pieces live under `poc/bridge-settlement/`:

1. **Mock bridge** — Typhoon-like `POST /unwrap` and `GET /quote/{id}`.
   Own Arkade HD wallet, own Anvil account, unique treasury per quote.
2. **Adapter** — maps a local equivalence row (`bridge_id`, AssetId,
   chain, token) onto the mock HTTP API. No global registry.
3. **Composition** — solver quotes the unwrap then the existing asset
   RFQ; the client verifies, derives, funds, tracks.

The public pair is Arkade BTC → external USDC. The wrapped AssetId
appears only on the NIS hop.

## Example composed quote

```json
{
  "v": 1,
  "type": "composed_bridge_quote",
  "route_id": "9f3c…",
  "amount_side": "to",
  "public_from": "arkade:BTC",
  "public_to": "eip155:8453/erc20:0x5a67…",
  "from_amount": "1048",
  "to_amount": "1000",
  "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  "wrapped_asset_id": "<68 hex>",
  "hops": [
    {
      "kind": "nis",
      "pair": "arkade:BTC->arkade:<68 hex>",
      "receive_address": "tark1…treasury",
      "maker_public_key": "<user cancel key>",
      "to_amount": "1018"
    },
    {
      "kind": "bridge",
      "bridge_id": "mock-typhoon",
      "quote_id": "3f4c…",
      "deposit_target": "tark1…treasury",
      "ticker": "USDC-CX",
      "wrapped_amount": "1018",
      "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      "service_fee_bps": 30,
      "network_fee_amount": "15"
    }
  ]
}
```

`1018` wrapped units pay 30 bps (`3`) plus a 15-unit network fee and leave
`1000` net. Existing RFQ v1 messages are not extended; the envelope
wraps the NIS hop.

## Example integrator code

```ts
const quote = await solver.quote({
  amount: 1000n,
  amountSide: 'to',
  recipient,
  chain: 'base',
  token,
  makerPublicKey,
})
await acceptAndFund({
  wallet: userWallet,
  store,
  emulatorPubkey,
  verify: {
    quote,
    identity: pinnedBridge,
    adapter,
    expectedRecipient: recipient,
    expectedAssetId,
    expectedTicker: 'USDC-CX',
    expectedToken: token,
    expectedChain: 'base',
    makerPublicKey,
    fillMarginSeconds: 20,
  },
})
```

`acceptAndFund` re-fetches the bridge quote, checks the pinned
signature, derives the NIS with `createOffer({ receiveAddress })`,
persists the route, then funds. The user's key remains the cancel
signer; the treasury is only the payout script.

## Trust boundaries and failure modes

- NIS fill is atomic on Arkade. Cross-chain settlement is the ERC-20
  receipt, checked independently of the solver and of the bridge's
  status field.
- The client authenticates the deposit instruction against a pinned
  mock identity and a live `GET /quote/{id}`. Production needs the
  same independent check; a solver-supplied treasury is not enough.
- Route id, NIS rfq id and bridge quote id are persisted before
  funding. A second fund is refused. A second payout is refused.
- An unfilled NIS is cancelled by the user. A filled NIS cannot be
  rolled back. Bridge failure after fill leaves the route
  `unresolved` and does not claim a BTC refund.
- A missing EVM receipt is `unknown`, not failure.
- The mock does not refund a short or late deposit
  (`refunds_short_deposit: false`). The quote must not promise a
  refund the bridge will not make.

## Differences from the real Typhoon API

The mock follows [Typhoon's OpenAPI](https://api.arkadewrap.com/docs/openapi.json)
for `/unwrap` and `/quote/{id}`: unique treasury, `min_amount`,
percentage fee, fixed network fee, millisecond expiry, status
lifecycle.

It is stronger, or simply different, in these ways:

| Mock                                                                     | Typhoon today                     |
| ------------------------------------------------------------------------ | --------------------------------- |
| Signs the deposit instruction with a pinned key                          | Quotes are unsigned HTTP          |
| Returns `wrapped_asset_id`                                               | Names a ticker only               |
| Accepts optional `net_out` / `amount` so exact-out can size `min_amount` | Amount is chosen by the depositor |
| Holds the wrapped asset after payout                                     | Unwrap burns the wrapped asset    |
| Test hooks to expire a quote or fail a payout                            | No such controls                  |
| Anvil ERC-20 stands in for Base USDC                                     | Real destination chain            |

Integer fee math matches the documented Typhoon payout:
`deposit − floor(deposit × bps / 10_000) − network_fee`.

## Lightning-funded composition

```mermaid
sequenceDiagram
    participant User
    participant Client
    participant Solver
    participant Bridge
    participant Lightning
    participant Anvil

    User->>Client: quote BTC to external USDC, exact in
    Client->>Solver: composed quote request
    Solver->>Bridge: getRoutes, createBridge
    Bridge-->>Solver: BOLT11 invoice, order id, expected and minimum output
    Solver->>Solver: existing Lightning-send RFQ for that invoice
    Solver-->>Client: composed quote
    Client->>Client: verify pinned payout binding and decode the invoice
    User->>Client: fund the Arkade HTLC
    Solver->>Lightning: pay the bridge invoice
    Lightning-->>Solver: preimage
    Solver->>Solver: claim the Arkade HTLC
    Bridge->>Anvil: deliver USDC
    Client->>Anvil: verify token, sender, recipient, amount
    Client-->>User: settled
```

Example Lightning-funded quote:

```json
{
  "composition": "lightning_bridge",
  "public_from": "arkade:BTC",
  "public_to": "eip155:8453/erc20:0x5a67…",
  "amount_side": "from",
  "from_amount": "5000",
  "to_amount": "49500",
  "expected_out": "49500",
  "min_out": "49252",
  "output_guarantee": "minimum",
  "hops": [
    { "kind": "lightning_htlc", "payment_hash": "…", "amount_sats": "5000" },
    {
      "kind": "bridge",
      "funding_kind": "lightning",
      "bridge_id": "lightning-bridge",
      "execution_provider": "swap-provider",
      "order_id": "…",
      "recipient": "0x90F7…"
    }
  ]
}
```

The Lightning bridge client does not guarantee exact output. A destination amount is
converted to sats, given an overpayment buffer, and quoted exact-in. The
adapter rejects `amountSide: "to"` instead of advertising an exact payout.
The quote exposes input sats, expected output, minimum output, fees, the
price expiry, and the invoice expiry.

A Lightning preimage proves the bridge invoice was paid. It does not prove
USDC delivery. After the HTLC is claimed, a missing receipt stays `unknown`
and a failed bridge delivery stays `unresolved`. A bridge refund is
`refunded`. None of those outcomes reports an Arkade BTC refund.

The mock signs the payout binding with a pinned key. A BOLT11 signature
alone does not authenticate the recipient, token, chain, or refund
destination. The production Lightning bridge needs an equivalent independent binding, or
the client must read those fields from an authenticated status response
before treating delivery as approved.

|                                       | NIS + Typhoon                  | Lightning + invoice bridge        |
| ------------------------------------- | ------------------------------ | --------------------------------- |
| Solver liquidity                      | Arkade BTC and wrapped USDC-CX | Arkade BTC and Lightning outbound |
| Solver EVM wallet                     | No                             | No                                |
| User external claim                   | No                             | No                                |
| Funding instruction                   | Arkade treasury address        | BOLT11 invoice                    |
| Output guarantee in this PoC          | Exact, after integer fees      | Minimum, not exact                |
| Failure before the first hop fills    | User cancels and recovers BTC  | Send corridor refunds the HTLC    |
| Failure after the first hop completes | Route stays unresolved         | Route stays unresolved            |

Another bridge plugs in by implementing `BridgePreparation`: return a
funding instruction, persist any private status token, and expose delivery
status. The composition layer does not name a particular execution provider.

The mock follows `getRoutes`, `createBridge`, and `getBridgeStatus`. It
differs from the production Lightning bridge in these ways:

| Mock                                      | Lightning bridge                     |
| ----------------------------------------- | ------------------------------------ |
| Regtest BOLT11 from the counterparty node | Mainnet Lightning invoice            |
| Signs the payout binding                  | Status token authorizes status reads |
| Anvil ERC-20                              | Base or another supported chain      |
| Fixed mock rate and minimum               | Provider quote, fees, and slippage   |

## Recommended RFC #55 amendments

- Let a composed quote name either an NIS hop or a Lightning HTLC hop
  before the bridge hop.
- Bind a Lightning-funded bridge to the invoice payment hash, amount,
  recipient, asset, chain, provider, both expiries, and refund destination.
- Keep wrapped-asset equivalence only on routes that use a wrapped asset.
- Distinguish exact, minimum, and estimated output guarantees.
- Treat preimage receipt and external delivery as separate evidence.

## Production changes RFC #55 still needs

- A composed quote on the RFQ wire: hop list or equivalent, binding
  `bridge_id`, wrapped AssetId and amount, deposit program, external
  recipient, fees, expiry and refund policy.
- An equivalence registry for AssetId ↔ external token. Tickers stay
  labels.
- Swap SDK: verify hop fields, set `assetPayment.receiveAddress` to
  the deposit program, treat NIS fill as intermediate, watch the
  external receipt.
- Solver: per-bridge adapters, quote lifetime vs NIS fill window,
  persistence of both quote ids.
- Confirmation policy per external rail.
- Pin the ERC-20 Transfer sender to the bridge payout account, not only the recipient.
- Sum every live deposit at the treasury before deciding the unwrap amount.
- Persist route reservations with an atomic store if more than one process can fund.
- Replace the local Anvil keys and the repeated-byte mock identity before any non-regtest deployment.

## Run

Setup: arkade-regtest with the `emulator` profile and seconds-typed
delays, Anvil on `:8545`, a funded solver wallet, a minted asset.

```bash
# stack
(cd ../arkade-regtest && node regtest.mjs start --profile emulator)
# anvil (or node scripts/e2e-stack.mjs)
./node_modules/.bin/anvil --host 127.0.0.1 --port 8545

# wallet
node --experimental-eventsource --env-file=.env.regtest scripts/regtest-fund.mjs ../arkade-regtest 0.05
node --experimental-eventsource --env-file=.env.regtest scripts/regtest-mint-asset.mjs 1000000 USDCCX
node --experimental-eventsource --env-file=.env.regtest scripts/regtest-settle.mjs

# demonstration, including the failure-mode suite
E2E_ENV_FILE=.env.regtest node scripts/bridge-settlement-demo.mjs
```

The NIS e2e file is the integration test for the wrapped-asset route.
The Lightning route needs the `lightning` profile and `.env.regtest.lnd`:

```bash
(cd ../arkade-regtest && node regtest.mjs start --profile emulator --profile lightning)
E2E_ENV_FILE=.env.regtest.lnd pnpm test:e2e bridgeLightning.e2e.test.ts
```
