# intent-solver

Reference solver for [Arkade Intents](https://docs.arkadeos.com/intents). One process quotes and fills Lightning, onchain BTC, Arkade-asset, and optional ERC-20 swaps. MIT licensed — see [LICENSE](LICENSE). Version on this tree: `0.9.0`.

Changing this repository: read [AGENTS.md](AGENTS.md) first. Product availability for wallets lives on the [Implementation Status](https://docs.arkadeos.com/intents/reference/implementation-status) page. This README describes the solver in this tree.

## What this solver serves

A route is a directed pair. Clients may send the short form (`arkade:BTC->lightning:BTC`) or the CAIP-19 form (`arkade:bitcoin/slip44:0->bolt11:bitcoin/slip44:0`). Both resolve to the same corridor. See `packages/solver-core/src/core/rfqPairs.ts`.

| Pair | Settlement | Served when | Notes |
| --- | --- | --- | --- |
| `arkade:BTC->lightning:BTC` | paired HTLCs | the corridor block is present and `rails.lightning.backend` is set | Client funds Arkade; solver pays the BOLT11 and claims with the preimage |
| `lightning:BTC->arkade:BTC` | paired HTLCs | same | Solver holds the Lightning payment, funds Arkade; client claims. On advertised mainnet delay, quotes refuse unless the exit delay is shortened or `rails.lightning.receiveAcceptUnilateralGap` is set |
| `arkade:BTC->onchain:BTC` | paired HTLCs | same | Client funds Arkade; solver funds an L1 HTLC; client claims onchain |
| `onchain:BTC->arkade:BTC` | — | never | Removed. `docs/rfq-protocol.md` § 7.1.4 |
| Arkade asset RFQ (`BTC/<asset>` or two Arkade assets) | one Arkade swap contract | a console/`markets` row with RFQ on | Default path for asset markets. Solver is the taker |
| Arkade asset offers (packet path) | one Arkade swap contract | `offers.markets` names a pair | Deprecated. RFQ is the path this repo extends |
| `arkade:BTC-><label>` and reverse, per listed `erc20` | Arkade lockup + EVM HTLC | `assets` lists the token and `rails.evm.<chain>.rpcUrl` is set | Off unless a token is listed. One EVM chain per process |

Public docs (reviewed 2026-12-03) list Lightning send/receive and onchain send as available on mainnet, asset exchange as available on mutinynet (BTC/USDT), and published requests as Lightning-send bidding only. This solver bids open RFQ on every pair its signed card advertises when `relay.openRfqMaxBidsPerMinute` is positive. ERC-20 corridors exist here and are absent from that status page.

All served routes speak RFQ `v: 1`. Directed quotes go over HTTP (`POST /v1/swap`) or the outbound relay. Production relay dialect is Nostr: kind `24859` directed, `24860` open, card kind `38859`. Those kinds are provisional. `relay.protocol: "dev"` is the mock-broker framing for tests.

Default `rfq.contractVersions` when the field is unset: `lightning-send-v2`, `lightning-receive-v2`, `onchain-send-v2`, `asset-swap-directed-nonce`, `asset-swap-directed`, `asset-swap-directed-nonce-v2`, `evm-send-v1`, `evm-receive-v1`, `unified-htlc-v1`. Lightning and onchain send both serve `unified-htlc-v1`. An explicit list replaces the defaults. Current wallets ask for `unified-htlc-v1` and `asset-swap-directed-nonce-v2`.

## Invariants

These are load-bearing. They have no config switch.

- The client derives the settlement script and funds only that derivation. A solver-returned address is compare-only. On mismatch the client refuses to fund.
- A quote binds amounts, solver key, timeouts, and the funding window. Funding is acceptance.
- After funding, the contract decides claim and refund. Relay or HTTP status is a hint.
- The swap row is the truth. Each step commits intent before the irreversible side effect and is safe to re-run after a crash.
- Exposing actions re-check their gates immediately before they run: invoice still live, lockup covers the amount, claim window still open, funding observed before the quote's funding deadline, checkpoint txid matches the locally built checkpoint, claim key still the configured provider key, aggregate exposure under `limits.maxExposedSats`.
- `solver-core` takes `now` and returns a decision. Clock reads, sockets, and databases stay outside that package.
- Covenant refunds pay only the client's address. After the deadline anyone can push them. Collaborative refund still needs the Arkade server and the emulator.
- The Lightning receive preimage stays with the client. An optional claim packet is sealed to a claim service the client chooses; the solver stamps it into funding without decrypting it.

Timing constants, margins, and why each value exists: [`docs/deadlines.md`](docs/deadlines.md). Source of the numbers: the files named in that page.

## Layout

pnpm workspace. Thirteen packages under `packages/`. Root holds scripts, shared tooling, and one `test/` tree.

```
packages/solver-core/           decision logic, ports, BOLT11 decode, pair mapping
packages/solver-arkade/         Arkade wallet, covenant scripts, float, lockup funding
packages/solver-db/             better-sqlite3 SqlDriver (native binding)
packages/solver-rails/          L1 HTLC script and spends
packages/solver-rails-esplora/  Esplora chain reads
packages/solver-rails-lnd/      LND rail: Lightning port and onchain port, one wallet
packages/solver-rails-fake/     forges invoices for regtest; refused on bitcoin
packages/solver-rails-evm/      EVM RPC, ERC20Swap contract, broadcast
packages/solver-corridors/      three BTC corridors, stores, RFQ payloads
packages/solver-corridors-evm/  arkade <-> ERC-20 corridors
packages/solver-next/           replacement decision model; runs in shadow only
packages/solver-transport/      Hono HTTP ingress and outbound relay client
packages/solver-app/            deployable: config, composition root, admin, CLI, worker
examples/                       reference clients and the JS trader library
scripts/                        regtest funding, mock relay, relay client
test/                           unit suite for every package; e2e lives beside it
```

`solver-next` compares its decisions with production on live rows (`packages/solver-app/src/ops/*Shadow.ts`). Production orchestrators still move the funds. Intentional differences: [`packages/solver-next/DIFFERENCES.md`](packages/solver-next/DIFFERENCES.md).

Money-path orchestrators live in `solver-corridors` and `solver-corridors-evm`. `cli.ts` owns the watch loop and exports nothing. Importing `cli.ts` runs the CLI.

## Develop

Node `>=22.6.0 <27`, pnpm `>=10`. CI runs the suite on Node 22 and 24. `engine-strict` is unset, so an out-of-range Node installs with a warning.

```
pnpm install --frozen-lockfile
pnpm -r build
pnpm typecheck
pnpm test
pnpm format:check
pnpm lint
```

Run all five. `build` and `typecheck` catch different failures. `pnpm test` excludes e2e. E2e groups: `.github/e2e-groups.json`. Ask whether the named test ran.

Regtest end-to-end, including the `fake` Lightning backend: [`docs/runbook.md`](docs/runbook.md) § "Replicating end to end on regtest".

## Run

Config is one JSON document. Set exactly one of `SOLVER_CONFIG` (file path) or `SOLVER_CONFIG_JSON` (the document). `solver.example.json` is a complete example. `solver-config.schema.json` is generated by `pnpm -r build && pnpm gen:config-schema`.

```
SOLVER_CONFIG=solver.json pnpm cli relay
```

`relay` is the production host: outbound Nostr, no listening RFQ port. `serve` binds HTTP. `watch` drives swaps with no ingress. Image: `ghcr.io/arkade-os/intent-solver:0.9.0` (no `v` prefix). Operator deploy path: [Run a Solver](https://docs.arkadeos.com/intents/earn/solver) and [`docs/runbook.md`](docs/runbook.md).

Admin console: set `admin.port`. Default bind is `127.0.0.1`. There is no authentication. Anything that can reach the port can move money. Details: runbook § "The admin console".

CLI commands, all through the same orchestrators:

`quote` `status` `timeline` `list` `drive` `pnl` `watch` `serve` `relay` `send` `send-onchain` `refund` `refund-now` `claim-now` `unilateral-exit` `park-swap` `onchain-refund-now` `onchain-claim-now` `reclaim-l1-htlc` `test-refund` `invoice` `card` `balance-checkpoint` `config-from-env` `balances` `pool`

Incident commands that unwind one row (`refund-now`, `onchain-refund-now`, `reclaim-l1-htlc`, `claim-now`, `park-swap`) open every corridor, including ones since disabled. `unilateral-exit` creates services first, so Arkade and the emulator must be reachable. Without `--go` it quotes the exit and spends nothing. `--go` signs the package and broadcasts the funding splitter; the operator then drives the prepared package with `UnilateralExit.Executor`. `pool --mint` reshapes the float and refuses while non-terminal swaps exist unless `--force`.

Drain a corridor before setting `enabled: false`. Darkening stops the sweep for rows already on disk.

## Extend

Built-in corridors implement the same `Corridor` interface as an injected corridor.

```ts
const services = await createServices(config, { corridors: [mine], directFills: 'active' })
const app = buildApp({ corridors: services.corridors, readers: services.readers, network: 'bitcoin' })
```

A Lightning/onchain backend: `registerLightningRail('mine', module)` before `loadConfig`, then `rails.lightning.backend: "mine"`. A fund source: `registerFundSource(...)`. A deployment that serves only its own corridors can set `lnBackend: null`.

Set `directFills: 'active'` only on the process that owns [direct-fill recovery](docs/runbook.md). Omit it on one-shot commands.

The watch loop stays private to `cli.ts`. A hand-built app ticks corridors itself. See [`docs/authoring.md`](docs/authoring.md) § "The solver as a value".

- Guide: [`docs/repos/intent-solver/building-a-corridor.md`](docs/repos/intent-solver/building-a-corridor.md)
- Runnable host, no wallet: `pnpm build && node examples/corridor-host.mjs`
- Config as a literal: `test/packaging/appInjection.test.ts`

Client integration for Lightning send: [`docs/integration-js.md`](docs/integration-js.md), [`examples/send-client.mjs`](examples/send-client.mjs), [`examples/send-client-relay.mjs`](examples/send-client-relay.mjs). Wallet apps use `@arkade-os/swap`. Protocol: [`docs/rfq-protocol.md`](docs/rfq-protocol.md).

## Settings and defaults

Two kinds of number:

- **config** — a path in the JSON document. Tables below. Loader: `packages/solver-app/src/config/knobs.ts`.
- **invariant** — a constant in source. Changing one is a commit. Catalog of values: [`docs/deadlines.md`](docs/deadlines.md) and the modules it names.

`limits.maxSwapSats` and a corridor's `minSats`/`maxSats` replace the network default in either direction. `limits.maxExposedSats` caps sats in flight across every corridor. Defaults if unset: `bitcoin` 500–50,000 sats; `signet` / `mutinynet` / `regtest` 1,000–1,000,000 sats; `maxExposedSats` = 3 × max.

### The config document

The document is strict. Unknown key, wrong type, or a 256-bit amount written as a JSON number: refuse at startup and name the path. Leftover pre-document environment variables also refuse, except `HOST` and `PORT`. `cli config-from-env` prints a document from the old environment.

Paths below are JSON paths. `corridors["<pair>"].feeBps` is the `feeBps` of the corridor keyed by that pair. A field a corridor cannot use is refused (`feeCapSats` on Lightning, units on a BTC corridor).

The console stores corridor overrides and live asset-market rows beside the document. **Revert to config file** restores the document. **Export config** writes the boot document plus those overrides, with credentials replaced by `<PLACEHOLDER>`. Rebalance policy stays in the console.

Required for any deployment that talks to Arkade:

| Setting | Default | If missing |
| --- | --- | --- |
| `rails.arkade.mnemonic` | none | throws. Secret |
| `rails.arkade.operatorUrl` | none | throws. arkd URL |
| `rails.arkade.emulatorUrl` | none | throws. Covenant co-signer. Required on every network |
| `relay.url` / `relay.urls` | `[]` | `relay` mode unavailable; card has no RFQ transport. Each URL `wss://`, or `ws://` against the mock relay |

`rails.lightning.backend` has no default. Required when any of the three BTC corridor blocks is present and enabled. A rail is a pair: one wallet answers Lightning and onchain. Asset-only or EVM-only deployments leave the three BTC blocks out and leave this unset.

### Config — `rails.lightning.backend: "lnd"`

These throw at `loadConfig` when the backend is `lnd`.

| Setting | Notes |
| --- | --- |
| `rails.lightning.lnd.socket` | Required. `host:port` of the gRPC listener |
| `rails.lightning.lnd.cert` / `rails.lightning.lnd.certPath` | Required. Exactly one: base64 of `tls.cert`, or a file path |
| `rails.lightning.lnd.macaroon` / `rails.lightning.lnd.macaroonPath` | Required. Exactly one |

### Config — optional, with defaults

| Setting | Default | Notes |
| --- | --- | --- |
| `network` | `regtest` | `bitcoin` \| `mutinynet` \| `signet` \| `regtest`. Selects limits, prefixes, arkd network name |
| `name` | none | Card name. Without it the solver cannot publish a card or bid on open RFQ |
| `rails.arkade.esploraUrl` | SDK per-network | Arkade wallet's chain view. Distinct from `rails.onchain.esploraUrl` |
| `rails.arkade.taxiUrl` | none | Taxi operator URL. Enables `recycle_receiver` for BTC-to-asset quotes. Without it, `purchase` still works. [Drain outstanding quotes](docs/runbook.md) before removing it |
| `rails.arkade.unilateralExitDelay` | believe the server | Seconds, or blocks if the value is below 512. Too low writes a script rejected at spend, after funding was accepted. Mainnet guidance: runbook § "The recourse window on mainnet" |
| `rails.arkade.poolAutoMint` | `false` | Watch loop may reshape the float. Spends. Exact boolean |
| `rails.arkade.contractRetentionDays` | `30` | Days a disabled contract row is kept before deletion |
| `rails.arkade.rebalanceRecovery.adminUrl` | — | Obsolete. Accepted and ignored |
| `rails.arkade.rebalanceRecovery.readMacaroon` | — | Obsolete. Accepted and ignored |
| `rails.lightning.backend` | none | `lnd` \| `fake` \| a registered rail name. See the required paragraph above |
| `rails.lightning.fake.statePath` | `<storage.dir>/fake-ln.json` | Fake backend preimage map |
| `rails.lightning.lockupTimeoutSeconds` | `900` | Upper bound on the Lightning-send funding window; clipped to the invoice |
| `rails.lightning.sweepConcurrency` | `8` | Lightning-send sweep fan-out only |
| `rails.lightning.sendHintScidDenylist` | `[]` | Route-hint SCIDs this deployment will not price. Empty unless a channel is confirmed unroutable. A wrong entry is a fund risk. Runbook § denylist |
| `rails.lightning.receiveAcceptUnilateralGap` | `false` | Accepts a bounded double-collect if the Arkade server is gone past its exit delay and the HTLC deadline has passed. Needed on `bitcoin` when the required final CLTV exceeds 2016 blocks, which the advertised mainnet delay does. A shorter `rails.arkade.unilateralExitDelay` can keep the strict gate. On `bitcoin`, `true` also requires that corridor's `maxSats` |
| `rails.onchain.esploraUrl` | SDK per-network | LND-backed Bitcoin reads |
| `rails.onchain.chainTipEsploraUrl` | `rails.onchain.esploraUrl` | Block-height deadlines |
| `rails.onchain.feeRateRefreshMs` | `60000` | Age at which a fee-rate refresh starts |
| `rails.onchain.feeRateStaleMs` | `900000` | Age at which the sample is dropped and `feeFlatSats` is used. Must exceed refresh |
| `rails.lightning.<rail>` | — | Block for a rail registered by the consumer. Unselected blocks are kept and unread |
| `limits.maxSwapSats` | network default | Per-swap max inherited by corridors that set none |
| `limits.maxExposedSats` | `3 × max` | Aggregate exposure cap |
| `limits.approvalThresholdSats` | unset | Send legs at or above this wait for console approval. `0` gates every send |
| `corridors["<pair>"].enabled` | `true` when the block is present | BTC corridors are opt-in by omission. `false` refuses the pair as `unsupported_pair` and stops the sweep |
| `corridors["<pair>"].minSats` / `corridors["<pair>"].maxSats` | deployment range | Per-corridor bounds |
| `corridors["<pair>"].feeBps` | `0` | Spread, integer `[0, 9999]`. Lightning send adds it on top of the invoice; other corridors subtract it from payout |
| `corridors["<pair>"].feeFlatSats` | `0` | Flat charge, integer `[0, 1000000]` |
| `corridors["<pair>"].feeCapSats` | unset | Onchain send only. Turns on live fee pricing |
| `corridors["<pair>"].feeMinSats` | `0` | Floor under live pricing. Requires `feeCapSats` |
| `corridors["<pair>"].minUnits` / `corridors["<pair>"].maxUnits` | — | ERC-20 inventory bounds, decimal strings, both or neither |
| `rfq.contractVersions` | build defaults listed above | Allowlist. Empty, repeated, or malformed id refuses at startup |
| `relay.protocol` | `nostr` | `dev` for the mock broker |
| `relay.healthPath` | `.data/relay-health` | mtime refreshed every 10s while the socket is up |
| `relay.openRfqMaxBidsPerMinute` | `30` | `0` disables open-RFQ bidding |
| `relay.adPublish` | `off` | `manual` or `auto` publish the signed card. Needs `name` |
| `relay.cardRelays` | `[]` | Advertised on the card only. Transport uses `relay.url` and `relay.urls` |
| `storage.dir` | `.data` (`/data` in the image) | Directory for database files |
| `storage.swapDb` | `<dir>/swaps.sqlite` | Swap rows. Sibling files are derived by suffix. Back up the set |
| `storage.walletDb` | `<dir>/ark.sqlite` | Arkade wallet state |
| `http.host` / `http.port` | `127.0.0.1` / `8787` | `serve` bind |
| `admin.host` | `127.0.0.1` | Console bind. `0.0.0.0` publishes an unauthenticated money interface |
| `admin.port` | unset (off) | Integer `[1, 65535]`. A bad value throws |
| `admin.allowedHosts` | unset (any Host) | DNS-rebinding guard. Include the port unless it is the scheme default |
| `admin.restartEnabled` | `false` | Console may stop the process. Needs a supervisor that starts it again |
| `notify.telegramBotToken` / `notify.telegramChatId` | unset | Both required to send. Credentials |
| `notify.slackWebhookUrl` | unset | Whole URL is the credential |
| `notify.balanceReportIntervalMinutes` | unset | `>= 5`. Needs a notify sink |
| `sentry.dsn` | none | Unset builds no reporter |
| `sentry.environment` | `network` | Event tag |
| `sentry.release` | none | Optional release tag |
| `diagnostics.latency` | `false` | Per-stage RFQ timings in `relay` mode |
| `offers.carrierPricing` | `false` | Net the Arkade dust carrier out of RFQ quotes and publish `carrier_sats` |
| `offers.quoteValiditySeconds` | `30` | Plain asset quote window in seconds, `[5, 900]` |
| `offers.carrierFundingWindowSeconds` | `60` | Wallet funding window in seconds for [carrier quotes](docs/rfq-protocol.md), `[10, 840]`. The quote reserves 30 more seconds for the client and a receiver recycle needs another 30 before Taxi expiry |

### Config — EVM corridors

Read only when `assets` lists at least one `erc20` token. No chain-fact defaults except the two noted. `rails.evm` accepts one chain.

| Setting | Notes |
| --- | --- |
| `assets.<label>.kind` | `"erc20"`. Label before `@` is the symbol (`USDC@arbitrum`) |
| `assets.<label>.chain` | `rails.evm` label |
| `assets.<label>.address` | Token contract, `0x` + 20 bytes |
| `assets.<label>.decimals` | `0`–`36`. Amounts still cap at `Number.MAX_SAFE_INTEGER`, so 18-decimal tokens cannot be served yet |
| `assets.<label>.priceFeed` / `assets.<label>.pricePath` | Market feed URL and JSON pointer. Feed is required |
| `rails.evm.<chain>.rpcUrl` | Absent: corridor not served, not an error |
| `rails.evm.<chain>.htlcAddress` | `ERC20Swap` deployment |
| `rails.evm.<chain>.chainId` | EIP-155 id |
| `rails.evm.<chain>.privateKey` | 32-byte hex. Separate from the Arkade mnemonic |
| `rails.evm.<chain>.minConfirmations` | Depth before a lock counts |
| `rails.evm.<chain>.minAgeSeconds` | Additional burial time. Observer takes the later of depth and age |
| `rails.evm.<chain>.fastestSecondsPerBlock` | Used when reading someone else's deadline |
| `rails.evm.<chain>.slowestSecondsPerBlock` | Used when sizing ours. Floor above ceiling throws |
| `rails.evm.<chain>.timelockFastestSecondsPerBlock` / `rails.evm.<chain>.timelockSlowestSecondsPerBlock` | Both or neither. Cadence of `block.number` when it is not chain height (Arbitrum) |
| `rails.evm.<chain>.gasLimit` | Ceiling for one call |
| `rails.evm.<chain>.maxFeePerGasCeiling` | Wei per gas |
| `rails.evm.<chain>.feeHeadroomSeconds` | How long an unmined tx must stay viable |
| `rails.evm.<chain>.orderMarginSeconds` | Recourse gap between the two legs |
| `rails.evm.<chain>.quoteValiditySeconds` | Default `60`, `[10, 900]` |
| `rails.evm.<chain>.logScanRange` | Default `10000`. Too high fails silently on long scans |
| `rails.evm.<chain>.directClaimsOnly` | Default `false`. Skip claim-trace probe |

EVM corridor keys look like `corridors["arkade:BTC->USDC@arbitrum"]`. Listing the token serves both directions unless `enabled: false`.

### Config — Arkade assets, markets, offers

| Setting | Notes |
| --- | --- |
| `assets.<label>.kind` | `"arkade"` for an Arkade asset. Label is the market symbol |
| `assets.<label>.assetId` | 68-hex asset id |
| `assets.<label>.approvalThreshold` | Large-swap approval threshold in atomic units, decimal string. Unset: no gate. `"0"`: gate every swap |
| `markets` | Console market rows. Seeded once from the document; afterwards the console row is live. Fees live here: `feeBps`, `sellBaseFeeFlat`, `buyBaseFeeFlat`, and optional `sellBaseFeeBps` / `buyBaseFeeBps` |
| `offers.markets` | Deprecated packet path. `A/B` pairs. Empty serves none |
| `offers.contractVersions` | Default `["offer-v1", "offer-v2"]` |
| `offers.chargeCarrier` | Default `false`. Packet path only |
| `offers.minFillAmount` / `offers.maxFillAmount` | Required once `offers.markets` is non-empty. Decimal strings |

Asset RFQ prices from the market row: `feeBps`, `sellBaseFeeFlat`, and `buyBaseFeeFlat`. An Arkade-asset corridor block accepts only `enabled`; `feeBps` or `feeFlatSats` there refuses at startup. Two-asset quotes need `asset-swap-directed-nonce` or `asset-swap-directed-nonce-v2`. Console rows with RFQ enabled are the live serve list; add, edit, or delete without a restart.

For `recycle_receiver`, the payee names the Taxi and its operator key. The solver checks the quote against that key and its wallet’s Arkade server key. On Bitcoin the payee’s URL must use HTTPS on port 443 at a public DNS name. A configured loopback URL does not grant a payee the same access.

### Environment — test and tooling only

| Var | Used by |
| --- | --- |
| `PAYEE_MNEMONIC` | `cli invoice` on a non-`fake` backend |
| `E2E_ENV_FILE` | e2e and regtest scripts. Default `.env.regtest.lnd` |
| `MOCK_RELAY_PORT`, `PROBE_WAIT_MS`, `SOLVER_PUBKEY` | `scripts/mock-relay.mjs`, `scripts/probe-relay.mjs` |
| `ALLOW_UNDRAINED_ONCHAIN_RECEIVE` | Boot past leftover onchain-receive rows. Test/migration only |
| `TAXI_RECEIVER_ALLOW_PRIVATE` | `1` permits private receiver Taxi endpoints for testing. Refused with Taxi enabled on Bitcoin |

## Known limits

- Server-independent exit exists (`cli unilateral-exit`) and is operator-driven. Nothing runs it on its own. The command still boots services, so Arkade and the emulator must answer. `--go` prepares the package and broadcasts the funding splitter; `UnilateralExit.Executor` drives the rest. A censoring Arkade server is a delay and a fee bill.
- Covenant refund needs the Arkade server and the emulator. Permanent loss of either strands failed-swap lockups. The client also has unilateral refund leaves keyed by `client_refund_pubkey`.
- Lightning receive on the advertised mainnet delay refuses every quote `recourse_window_unservable` unless `rails.arkade.unilateralExitDelay` brings the required final CLTV under 2016 blocks, or `rails.lightning.receiveAcceptUnilateralGap` is `true`. The gap accepts a bounded double-collect; on `bitcoin` it also requires that corridor's `maxSats`.
- Onchain receive (`onchain:BTC->arkade:BTC`) is absent from this solver.
- Open RFQ bids are signed and attributable, not bonded. Transport key and settlement key are the same key.
- Lightning and onchain swap contracts carry BTC on both legs.
- A quote sets terms. After funding, recover from chain evidence.
- Admin console has no authentication.
- Workers: HTTP + D1 is test-proven. Settlement runs on the Node process until the Workers money-mover is verified. [`docs/runbook.md`](docs/runbook.md).
- `docs/environment.md` still contains an old SDK note that `nonInteractiveClaim` is unpublished. The pinned SDK is `0.5.20`. Trust the code and the runbook over that paragraph.
- `docs/runbook.md` still says `rails.arkade.emulatorUrl` defaults on `bitcoin`. `loadConfig` requires it on every network.
- Float reshape between renewals is opt-in: `pool --mint`, or `rails.arkade.poolAutoMint: true` while no swap is in flight.

Trust assumptions in full: [`docs/environment.md`](docs/environment.md) § "Known trust assumptions and limits". The unilateral-exit paragraph there is current.

## Docs

| Doc | What it is |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Gates, e2e, release, review bots |
| [`docs/architecture.md`](docs/architecture.md) | Flows and implemented-vs-target table |
| [`docs/rfq-protocol.md`](docs/rfq-protocol.md) | Wire protocol |
| [`docs/deadlines.md`](docs/deadlines.md) | Every timing constant |
| [`docs/runbook.md`](docs/runbook.md) | Deploy and operate |
| [`docs/outbound.md`](docs/outbound.md) | Zero listening ports |
| [`docs/relay-transport.md`](docs/relay-transport.md) | Relay latency and Nostr vs bespoke bus |
| [`docs/integration-js.md`](docs/integration-js.md) | JS trader library in `examples/lib/` |
| [`docs/authoring.md`](docs/authoring.md) | Cost of adding a corridor or writing a host |
| [`docs/wallet-rebalancing.md`](docs/wallet-rebalancing.md) | Console wallet transfers |
| [`docs/pnl.md`](docs/pnl.md) | P&L and reconciliation |
| [`docs/environment.md`](docs/environment.md) | Facts learned against live services |
| [`docs/packaging.md`](docs/packaging.md) | Package split |
| [SECURITY.md](SECURITY.md) | Disclosure |
| [Arkade Intents](https://docs.arkadeos.com/intents) | Product and protocol docs for wallets and operators |
