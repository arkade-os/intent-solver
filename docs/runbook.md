# Runbook — deploying and operating the swap provider (send leg)

Everything here has exactly one implementation of the money path
(`SendSwapService`); the pieces below are hosts around it. One deployment
shape, a single Node process, in three variants.

## Pieces

| Piece            | What it does                                         | Where it can run                                                           |
| ---------------- | ---------------------------------------------------- | -------------------------------------------------------------------------- |
| API (`buildApp`) | quotes + status, bus-shaped payloads                 | Node (`serve`)                                                             |
| Ingress          | how swap requests REACH the provider                 | HTTP (`serve`, inbound) or relay (`relay`, outbound-only)                  |
| Money-mover      | drives swaps: fund-watch → pay → claim; refund sweep | Node (`watch`/`serve`/`relay`)                                             |
| Store            | durable swap state, compare-and-swap transitions     | better-sqlite3 file                                                        |
| CLI              | every operation by hand; the reproducibility surface | Node                                                                       |

## Configuration

One JSON document holds every setting, secrets included: named by
`SOLVER_CONFIG` (a file) or carried whole in `SOLVER_CONFIG_JSON`. README §
"The config document" says how it is read and checked; `solver.example.json`
sets every field. Below, `rails.lightning.backend` is a path into it, and
`rails.lightning.backend: "lnd"` gives one a value.

| Path                                                                | Required                                                     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `network`                                                           | no (`regtest`)                                               | `bitcoin`\|`signet`\|`mutinynet`\|`regtest`: selects the network profile (limits, prefixes, emulator). Set it on every real deployment                                                                                                                                                                                                                                                                                                                                                                                   |
| `rails.lightning.backend`                                           | yes, if any BTC corridor is present and enabled              | `lnd` = talk to a real LND node's gRPC directly; `fake` = forge-and-pay-own-invoices backend for regtest E2E, refused on `bitcoin`. A rail a consumer registered through `registerLightningRail` is accepted by name too. **No default.** A rail is a PAIR — one wallet answers both the Lightning and the onchain port — so all three BTC corridors take their backend from this one value. Leaving those three blocks out disables them and leaves this unset. An unrecognised value throws and names the accepted set |
| `rails.lightning.lnd.socket`                                        | yes if `rails.lightning.backend: "lnd"`                      | `host:port` of the LND node's gRPC listener                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `rails.lightning.lnd.cert` / `rails.lightning.lnd.certPath`         | yes if `rails.lightning.backend: "lnd"` (exactly one)        | LND's `tls.cert`, inline base64 or a file path                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `rails.lightning.lnd.macaroon` / `rails.lightning.lnd.macaroonPath` | yes if `rails.lightning.backend: "lnd"` (exactly one)        | LND's macaroon, inline base64 or a file path                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `rails.lightning.fake.statePath`                                    | no (`<storage.dir>/fake-ln.json`)                            | the fake backend's preimage map                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `rails.arkade.mnemonic`                                             | yes                                                          | Arkade wallet. Secret — never logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `rails.arkade.operatorUrl`                                          | yes                                                          | arkd endpoint; startup refuses a server reporting a different network than `network`                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `storage.dir`                                                       | no (`.data`; `/data` in the image)                           | directory for every database file; the two below override it per file                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `storage.walletDb`                                                  | no (`<storage.dir>/ark.sqlite`)                              | Arkade wallet state                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `storage.swapDb`                                                    | no (`<storage.dir>/swaps.sqlite`)                            | swap rows — one file, or five on an older deployment; see Backups                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `rails.arkade.emulatorUrl`                                          | no on `bitcoin` (defaults to the known emulator), else yes   | covenant co-signer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `limits.maxSwapSats`                                                | no                                                           | the per-swap maximum; replaces the network default in either direction                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `limits.maxExposedSats`                                             | no (3 × maxSats)                                             | aggregate exposure cap across concurrent swaps                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `rails.lightning.lockupTimeoutSeconds`                              | no (`900`)                                                   | UPPER bound on the funding window a Lightning-send quote grants, before the sweep abandons the swap; clipped to the invoice when that expires first (`lockupDeadlineFor`), so it sets no minimum invoice life. Integer in `[60, 7200]`, the ceiling derived from `REFUND_SAFETY_MARGIN` — the window is spent out of the claim margin, so a longer one only yields swaps that refuse themselves                                                                                                                          |
| `rails.lightning.sendHintScidDenylist`                              | no (empty)                                                   | list of lowercase hex `short_channel_id`s whose route hints are not priced, so the refund deadline is not sized against a route nobody can take. Ships EMPTY and with no example: add an entry ONLY on authoritative confirmation (vendor, node operator, recipient) that the channel cannot route. A scid's shape is not confirmation — `option_scid_alias` values are unrelated to any real height. **A wrong entry is a fund-risk, not a lost swap**: see "Denylisting an unroutable route hint"                      |
| `http.port` / `http.host`                                           | no (`8787` / `127.0.0.1`)                                    | `serve` binding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `admin.port`                                                        | no (off)                                                     | admin console port. Unset means no console and no new socket. **No authentication — see "The admin console"**                                                                                                                                                                                                                                                                                                                                                                                                            |
| `admin.host`                                                        | no (`127.0.0.1`)                                             | admin console binding. A non-loopback value is ALLOWED (the container needs it); access control is a reverse proxy's job                                                                                                                                                                                                                                                                                                                                                                                                 |
| `admin.allowedHosts`                                                | no (unset: any `Host`)                                       | opt-in DNS-rebinding guard: once set, a state-changing request must carry one of these `Host` values, the bound host or its loopback aliases, or the console answers `403 host_not_allowed`; include the port unless it is the scheme's default. Set it on a console a browser can reach without authentication in front of it                                                                                                                                                                                           |
| `relay.url` / `relay.urls`                                          | at least one for `relay`                                     | outbound relay WebSocket URL(s) (e.g. `wss://nostr.arkade.sh`); legacy `relay.url` remains supported and `relay.urls` adds connections — `wss://`, not `https://`                                                                                                                                                                                                                                                                                              |
| `relay.healthPath`                                                  | no (`.data/relay-health`; `/data/relay-health` in the image) | `relay` refreshes this file's mtime every 10s while the relay socket is up; the image's HEALTHCHECK reads it                                                                                                                                                                                                                                                                                                                                                                                                             |
| `relay.protocol`                                                    | no (`nostr`)                                                 | relay wire dialect; `dev` speaks the mock-relay broker framing                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `relay.openRfqMaxBidsPerMinute`                                     | no (`30`)                                                    | open-RFQ bidding rate cap (`relay` mode); `0` disables bidding                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `rails.arkade.unilateralExitDelay`                                  | no (believe the server)                                      | seconds, or BLOCKS if this deployment's arkd is block-typed (below 512 is a block count — see "Block-typed timelocks"). Must match the server's own unit or boot refuses it. Overrides the unilateral exit delay arkd advertises, for a server that enforces a shorter minimum than it announces. Sets the CSV timelocks in every covenant — too LOW writes a script rejected at SPEND, with money already in it. See "The recourse window on mainnet"                                                                   |
| `rails.lightning.receiveAcceptUnilateralGap`                        | no (`false`)                                                 | `true`/`false` exactly. Serves `lightning:BTC->arkade:BTC` when the solver's solo recourse opens after the htlc's `E` — **required for the corridor to run on mainnet at all**, see "The recourse window on mainnet" below. Accepts a bounded loss; `bitcoin` additionally requires `corridors["lightning:BTC->arkade:BTC"].maxSats` to be set explicitly                                                                                                                                                                |
| `corridors["<pair>"].enabled`                                       | no (`true` when present; fixed BTC absent = off)             | `false` darkens that corridor (any key of `corridors`, such as `arkade:BTC->onchain:BTC`): never constructed, and its pair is refused `unsupported_pair` at the ingress. Rows already on disk stay readable, but the sweep stops driving them. **A JSON boolean** — a present block defaults on, anything else refuses to boot; see "When the solver refuses to boot on an `enabled` value"                                                                                                                              |

`PAYEE_MNEMONIC` stays outside the document: test-only, the payee wallet for
`invoice` self-tests on a rail that can mint them.

### Migrating from environment variables

This version reads no setting from the environment, and refuses to start while
one of the old variables is still set, naming it. `HOST` and `PORT` alone are
ignored with a log line, because platforms set them; put `http.host` and
`http.port` in the document if the solver relied on them. What Kubernetes
derives from a Service's name (`EVM_RPC_SERVICE_HOST`, `LND_PORT_10009_TCP` and
the like) is left alone too.

1. **Export the document with the new image, under the old environment** and
   with the deployment's own data volume mounted, so the stored asset-market
   rows can be read. Compose prefixes the volume with its project name, so find
   it with `docker volume ls` (here `<project>_swap-data`):

   ```bash
   docker run --rm --env-file .env -v <project>_swap-data:/data <new image> config-from-env > solver.json
   chmod 600 solver.json
   ```

   The export is checked by the loader that will read it, so an old value the
   document cannot hold is refused now, by path, rather than at the next boot.
   So is an old asset direction (`ASSET_<SYMBOL>_BUY_ENABLED`) it cannot place
   for want of those rows.
   It holds every secret the environment did, printed to stdout only;
   `.gitignore` already lists `solver.json`. `config-from-env` ships for this
   one release.

2. **Read it.** The old image set `DB_DIR` and `RELAY_HEALTH_PATH` itself, so
   neither appears unless your environment set it too. The new image links
   `/app/.data` onto the volume instead, so the defaults land in `/data`.
   Leave `relay.healthPath` at its default: the image's HEALTHCHECK reads only
   that path.

3. **Remove every old variable** — `.env`, compose file or platform settings
   alike — and supply the document instead: mount it and set `SOLVER_CONFIG`
   (as `docker-compose.yml` does), or put the whole of it in
   `SOLVER_CONFIG_JSON`.

4. **Deploy.** A variable you missed stops the solver at startup, naming it,
   before anything has moved. Rolling back means the old image with the old
   variables: the old image cannot read the document and the new one refuses
   the variables, so neither mix starts.

**Upgraded without these steps?** The new image refuses to start for want of a
document, then logs the one its old variables describe: step 1's export, with
each credential written as the variable holding it (`"mnemonic": "<ARK_MNEMONIC>"`),
because a log is no place for one. Put each value back and carry on from step 2.
A placeholder left in is refused at startup, naming the variable. Where a
credential reached the document in a form no variable holds, as a rail's own
block can, nothing is logged but that fact: run step 1 instead.

## Shape 1 — single Node process

```
pnpm install && pnpm build
SOLVER_CONFIG=solver.json node --experimental-eventsource packages/solver-app/dist/cli.js serve
```

One process = API + recovery + tick loop + refund sweep. Restart-safe: on boot
it re-drives every non-terminal row (`findRecoverable`), resuming mid-payment
swaps via the payment-hash idempotency key. Run under systemd or similar with
`Restart=always`; nothing else is needed for crash safety — the row is the
truth.

**Backups**: the money-critical databases, plus each one's `-wal`/`-shm`. A
funded script whose row is lost is unclaimable AND unrefundable by us (clients
can still be refunded by anyone reconstructing the script, but do not rely on
it). Snapshot at least every few minutes; SQLite online backup or litestream
both work. `storage.walletDb` is money-critical too: beside the wallet cache and
state it holds the direct-fill journal, the only record of which coins an
unresolved fill still holds (see the restore rule below).

WHICH files those are depends on when the deployment was first started, and the
service picks whichever it finds — it never moves rows between them.

**Started fresh on this version or later — one swap file.** Every corridor's
tables live in `storage.swapDb`. Back it up alongside `storage.walletDb`.

**Started earlier — four files.** Each corridor opened its own database, named
off `storage.swapDb` by suffix. At the default `<storage.dir>/swaps.sqlite`:

| file                   | holds                          |
| ---------------------- | ------------------------------ |
| `swaps.sqlite`         | Lightning-send rows            |
| `swaps-onchain.sqlite` | onchain-send rows              |
| `swaps-receive.sqlite` | Lightning-receive rows         |
| `swaps-admin.sqlite`   | settings overrides + audit log |

**Back up ALL of them.** Copying only `swaps.sqlite` loses two corridors'
worth of funded swaps — the mistake this table exists to prevent. litestream
replicates one database per stanza, so it needs an entry per file rather than
the single-file one-liner.

Losing `swaps-admin.sqlite` alone strands no money, but it silently reverts
every override — a corridor an operator DISABLED comes back on at the next boot.

To tell which layout you have, look for a suffixed file next to `storage.swapDb`:
any one of them means the five-file layout. Moving an existing deployment onto
the single file is deliberately not automatic — it would mean copying funded
rows between databases at startup, and a half-finished copy is worse than the
files it replaced.

**Restore `storage.walletDb` and the swap files from one point in time.** A
direct fill's parent row lives in a swap file and its journal row, which pins
the fill's coins, in `storage.walletDb`. Nothing checks at boot that the two
agree: a wallet file older than the swap file can lack the journal row of a fill
its parent already latched, and the wallet may then spend that fill's coins on
other work while its outcome is still unknown. litestream streams each file on
its own, so restore every file to a time all the streams cover. Before starting
a restored set, check that every latched parent has its journal row.

In `storage.swapDb`, collect the RFQ ids and check whether the offer table exists.

```sql
SELECT 'rfq:' || id FROM asset_rfq_swap
  WHERE state = 'filling' AND fill_phase = 'submitting' AND carrier_attempt IS NULL;
SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'offer_fill';
```

If the second query returns `offer_fill`, collect the offer ids in the same file.
The table may be absent on a solver that never served offers. In that case,
use an empty offer list and continue to the journal check.

```sql
SELECT 'offer:' || id FROM offer_fill WHERE state = 'filling' AND fill_phase = 'submitting';
```

In a separate SQLite session on `storage.walletDb`, list the unresolved attempts.

```sql
SELECT id FROM direct_fill_attempt WHERE acknowledged = 0;
```

Compare both lists with the journal. **A missing `rfq:` or `offer:` id blocks
startup.** An absent offer table does not prove that the restore is complete.
The queries miss parked parents and a fill submitted **after** the restore
point, which can be absent from both files. Keep every wallet writer stopped
until you account for the interval through the last possible submission.
Prefer a complete backup taken after all writers stopped. Otherwise use the
surviving journals, submission records and arkd evidence to reconcile every
later fill. Restore any pending fill's original signed graph and input holds
from a matching set of files. If you cannot establish coverage, keep spending
disabled. Restarting an older snapshot cannot recover a missing signature.

### Balance checkpoints

`watch`, `serve`, and `relay` persist a balance checkpoint at startup and every
minute in the admin database (`balance_checkpoint`). For a manual checkpoint,
run `cli balance-checkpoint`. Read history through the admin endpoint
`GET /api/balance-checkpoints?limit=100` (maximum 200, newest first). The response
includes the current deployment's `scope` and only checkpoints matching it;
records from earlier provider or backend configurations remain stored separately.
If a manual and scheduled checkpoint overlap, the first complete result sets
the new baseline. The other writer samples again against that baseline.
If the baseline changes during all five attempts, the writer reports an
error and discards its stale readings. Retry a manual checkpoint after the
other writers finish.

Checkpoints track Arkade's total BTC and asset balances, Lightning outbound
liquidity, and confirmed plus unconfirmed onchain BTC. Inbound Lightning
capacity is excluded; a shared Lightning/onchain pool is counted once. Asset
quantities stay in their own atomic units. EVM wallets and custom fund sources
are not covered. A lockup a client funded counts as the client's until the
solver has paid out against it (a Lightning send in `paid`, an onchain send in
`awaiting_claim`), so a refund is no loss and a slow preimage or onchain claim
is no drop.

A decrease since the last complete checkpoint emits `POSSIBLE LOSS` with the
before, after, and decrease amounts. For journaled rebalances, checkpoints
also keep a comparison total that accounts for an observed source debit while
the destination credit is pending and a bounded fee after completion. Raw
balances and balance-report deltas still show the actual readings. An
unexplained decrease beyond the transfer attribution remains visible and can
still trigger `POSSIBLE LOSS`. Failed or invalid reads are stored as
incomplete, never zero, and do not replace the comparison baseline. The baseline
survives restarts and is separated by network, Arkade server, provider identity,
and backend (including the LND socket).

The solver journals Arkade withdrawals before sending. The balance check notice
includes the journal ID, destination and transaction reference when available.
Each withdrawal requires a matching settled outgoing transaction and exact BTC
debit. The notice does not prove destination receipt.

The solver records the selected inputs before it calls the wallet. Other
withdrawals, receive swaps, offer fills, rebalances and float maintenance
skip those inputs while the send is unresolved. This includes BTC inputs
used to fund change. The claims survive restarts and changes to Lightning
or onchain configuration. Reconciliation still lists unresolved withdrawals
for the same Arkade wallet. Settled totals stay with their original
balance configuration. Older rows protect only the inputs they recorded.
Reconcile outstanding sends before upgrading,
changing backends or switching the network or wallet key. A different network
or wallet key has its own pending withdrawals.

Checkpoints track one input from each payment, `asset_input` or `btc_input`,
to identify when it left the wallet. A checkpoint that sees the input change
during the balance read is incomplete. Only settled history matching the
transaction, asset ID, exact outgoing units and BTC debit can confirm an asset
payment.

The notice shows the full BTC debit. The balance comparison uses the net
decrease when the input was spent, counting BTC withdrawals and fees before
asset carriers. If an incoming deposit offsets a payment, a later loss still
raises a warning. A BTC withdrawal without a recorded input still requires
the full source balance drop. Until it is reconciled it also reserves each
new BTC decrease, so an asset withdrawal sent meanwhile can raise a false
warning for its carrier. Only a withdrawal started before the upgrade can
lack its input. The solver adjusts asset recovery targets once
for losses that predate the payment. A warning can arrive before
confirmation. Older journals without input records use the recorded balance
changes to estimate timing. If several changes could match, verify the
transaction IDs in Reconciliation before acting on a warning.

If a withdrawal and rebalance have indistinguishable source debits, BTC
classification stays paused until the rebalance is terminal and each funding
transaction has a distinct settled outgoing wallet-history match for its
actual debit and a checkpoint captured the rebalance's debit basis. A
rebalance that completed between checkpoints may lack that basis even when
funding history later appears. The authorized debit is a maximum, not proof
of what was spent. If evidence is missing, reminders call for manual
reconciliation; asset checks continue. An additional unexplained BTC decrease
can still raise `POSSIBLE LOSS` once attribution is
resolved. Earlier alerts are not retroactively reclassified by this journal.

If a restart uses a missing or different rebalance store while
`operatorWithdrawals.rebalanceIds` still names its transfers, the checkpoint
is incomplete instead of guessing their debits. Restore the matching store
and configuration, or reconcile the recorded transfers with evidence before
resuming BTC classification.

A `sending` or `uncertain` withdrawal with no transaction reference needs an
operator check. The notice repeats every 30 minutes and BTC classification
remains paused for that scope. Stop the solver and back up the admin SQLite
database before reconciling. Inspect `operator_withdrawal` by journal ID and
scope, then compare the destination with the audit/chain record and the wallet's
outgoing history. For an asset, also verify the exact `asset_id` and outgoing
`asset_amount` in base units on that transaction.

**For a verified asset payment, write `asset_sent` in SQLite.** The API and
console display `sent` for both kinds of payment. In the database, reserve
`sent` for BTC-only withdrawals. Writing `sent` for an asset could let an
older solver clear the withdrawal after checking only the BTC debit.

Once verified, update the `sending` or `uncertain` row with the appropriate
state, the settled transaction ID in `reference` and the verified net BTC
debit minus `amount_sats` in `fee_sats`. An already settled row whose quoted
fee differs from the matched history debit also needs that correction.
One mismatch defers all concurrent live withdrawals. Restrict either
correction to the matching ID, scope and expected state. Mark a row `failed`
only with positive evidence that nothing was sent. Absence from a delayed
index is not that evidence. Restart and check the next checkpoint. Keep a
record of the evidence used.

An overlapping rebalance can remain deferred after its journal row becomes
terminal. A withdrawal journal edit alone does not resolve the rebalance's
source debit or fee allowance. For one overlapping rebalance and withdrawal
whose funding history or debit basis is missing:

1. Stop the solver and back up both the admin and rebalance databases. Find
   the latest `complete = 1` row for the current `scope` in
   `balance_checkpoint`. Preserve its `snapshot`, the matching
   `operator_withdrawal` row and the `rebalance_transfer.data` row.
2. Inspect `snapshot.operatorWithdrawals`: `pending`, `rebalanceIds`,
   `rebalanceReservedSats`, `rebalanceAllowanceBasis`,
   `observedSourceDropSats`, `comparisonTotalSats`, `deferred`, and
   `rebalanceAttributionAmbiguous`. Inspect `snapshot.rebalance`:
   `pending`, `feeAllowanceUsedSats`, and `comparisonTotalSats`.
3. Independently establish the rebalance's actual source debit from its
   `fundingTxid` and wallet or chain records, its destination credit or
   refund, the withdrawal's exact debit and destination, and a fresh Arkade
   balance. Account for any other activity in the checkpoint interval. The
   raw drop must cover the proven transfers; retain any unexplained
   remainder as a possible loss. `debitSats` is an authorized maximum, not
   the actual debit.
4. If the evidence is complete, have a DBA reconcile those linked snapshot
   fields in one recorded operation, including the rebalance's actual debit
   basis, reserved source drop, fee allowance, and the withdrawal comparison
   and deferral state. Preserve the raw balance and all unrelated alerts.
   Never clear `rebalanceAttributionAmbiguous` alone or infer a debit from
   an aggregate balance drop. Restart and verify the next checkpoint and any
   remaining `POSSIBLE LOSS` notice.

If any transaction cannot be proven, leave BTC classification deferred and
escalate for manual accounting. Escalate multi-transfer or manual-override
overlap rather than applying this single-transfer procedure.

Each decrease is then followed against its own before amount. The first later
complete checkpoint where that asset is back at or above it emits `RECOVERED`,
naming the checkpoint that reported the drop. Followed decreases are carried in
the checkpoint record, so restarts and incomplete reads do not lose them; only
the 20 most recent unrecovered ones are kept, each for a day after it was seen.
A drop still open after a day only comes back once profit refills it, so it
gets no `RECOVERED`. `RECOVERED` means the balance is
back, not that the cause was reconciled. A drop that offsets a gain from the
previous minute, such as the second leg of one swap, gets its follow-up only
once the balance passes the amount before that drop.

With notification sinks configured, checkpoint decreases also send a
`POSSIBLE LOSS` alert through the existing notification queue, and recoveries a
`RECOVERED` follow-up. These alerts do not
require `notify.balanceReportIntervalMinutes`. Periodic balance reports include signed
BTC and Arkade asset changes since the previous complete report, using a separate
baseline retained across restarts. Minute checkpoints
do not reset that report baseline. The first report establishes a baseline;
missing or incomplete checkpoints, or the absence of a newer checkpoint, show
that changes are unavailable.

The report baseline advances when a complete report is queued, using the existing
best-effort delivery. A failed notification delivery does not roll it back.
The next report compares from that advanced baseline, so changes from an
undelivered report are not repeated after delivery retries are exhausted.

This is a sanity check, not reconciled profit or solvency: withdrawals, token
trades, pending HTLCs and non-atomic reads can cause warnings; deposits or
gains can mask losses. The bounded rebalance attribution cannot prove the
exact source fee or retroactively classify alerts written before this change.
Investigate warnings against the transfer journal, swap and operator history.
They do not stop trading. Checkpoints are retained until
removed by the operator; back up the admin database to preserve the history.

## Shape 1a — the same thing as a Docker image (recommended)

```
docker compose up -d          # docker-compose.yml in the repo root; it names
                              # packages/solver-app/Dockerfile, and the build
                              # CONTEXT stays the root — a pnpm workspace image
                              # needs the lockfile and every packages/*
```

One container = Shape 1 (`serve`), with `/data` as the volume carrying every
SQLite file — the swap database(s) and the Arkade wallet. CI builds and smoke-tests the image on every push.

- **Outbound-only by default.** No ports are published; the API is reached over
  a private network (VPN, or an outbound tunnel like cloudflared, which keeps
  zero open ports on the VPS). This deliberately matches the end-state
  architecture in which the solver only subscribes outward — when the bus
  transport replaces HTTP, the last inbound path disappears and nothing about
  the container changes.
- **Scaling is capital, not compute.** The loop is O(non-terminal swaps) with a
  few outbound RPCs each; a 1-vCPU box runs hundreds of concurrent swaps, and
  `limits.maxExposedSats` caps the workload long before CPU does. Scale by raising
  exposure and inventory.
- **One wallet = one process — never replicate the container.** Two processes on
  the same `rails.arkade.mnemonic` cannot see each other's funding reservations — those
  live in a process-local ledger — so one can spend a coin out from under the
  other's in-flight funding. Horizontal scale is N solver identities: N
  containers, N mnemonics, N volumes. That maps one-to-one onto the future bus
  model where each solver is a pubkey.
- **Backups**: the litestream sidecar in the compose file (commented) streams
  the swap DB to any S3-style bucket continuously. Turn it on for real funds —
  and on a five-file deployment keep every database in its config, since one
  stanza covers one file and a corridor left out of it is a corridor whose
  funded rows are not backed up.
- **The image defaults to `relay`**, not `serve` — a platform that just builds
  the Dockerfile (Dokploy, Railway, Fly, plain `docker run`) gets the mode that
  actually serves traffic. Point it at `packages/solver-app/Dockerfile` with the
  repo root as the build context; a PaaS that auto-detects a Dockerfile at the
  root will find none, and that is the one setting such a platform needs told.
  Any other command needs its HEALTHCHECK overridden too: the default probes the
  relay heartbeat, which only `relay` writes.
  `serve` has `/healthz` instead (the compose file carries the override);
  `watch` has neither and wants no healthcheck at all.

## Shape 1b — purely outbound (the end-state)

**Full write-up, flow diagram and the verified E2E: [`outbound.md`](./outbound.md).**

```
RELAY_URL=wss://your-relay ... packages/solver-app/dist/cli.js relay      # or just: docker compose up
```

The `relay` command replaces the HTTP ingress with an outbound relay
connection: the provider subscribes (outbound WebSocket, no port) for
`rfq_request` events addressed to its own pubkey, quotes each through the
same corridor services, and publishes the quote back to the relay. Everything
the container does — quote ingestion, LN payment, claim, refund, fund-watch
polling — is now an outbound connection. **Zero listening ports.** Proven end to
end on regtest with a distinct client wallet: `scripts/e2e-relay.sh`.

Set `diagnostics.latency: true` on the `relay` process to log
`rfq_relay_timing` for each answered RFQ and `receive_quote_timing` for each
successful Lightning receive quote. Both include an RFQ ID prefix for
correlation. The receive record splits preparation, hold-invoice creation,
and persistence; the relay record splits quote handling and reply publish.
Neither record includes invoices, payment hashes, preimages, or wallet keys.
Funding already logs `receive_fund_call_timing` and `receive_fund_timing`.
The wallet logs `arkade_submit_timing` and `arkade_finalize_timing` for its
submit and finalize calls to the operator, on any process with the setting on.

That script defaults to `scripts/mock-relay.mjs`, which needs no relay running
but speaks a broker framing (`{op:'sub'}`) that only it understands. To prove
the flow against a REAL Nostr relay — which is the only way the framing is
actually tested — bring up arkade-regtest's `nostr` profile (strfry on
`ws://localhost:7777`) and point the script at it:

```bash
SKIP_MOCK_RELAY=1 RELAY_URL=ws://localhost:7777 RELAY_PROTOCOL=nostr scripts/e2e-relay.sh
```

Both halves must speak the same dialect. The provider already did; the
reference client gained `nostrRelayTransport` (`examples/lib/swap-client.mjs`)
for exactly this, since the dev framing earns `bad msg: unparseable message`
from a real relay and the request never reaches the solver. On Git Bash, a
`docker run -v /app/...` mount needs `MSYS_NO_PATHCONV=1` or the path is
rewritten and strfry silently loads its own config and binds to loopback.

That covers the send direction. The receive direction has its own ingress arm,
and `scripts/e2e-relay-receive.sh` drives it — a `lightning:BTC->arkade:BTC`
request over strfry, answered with a real hold invoice and lockup address:

```bash
scripts/e2e-relay-receive.sh
```

Quote only, deliberately: paying the invoice, funding the lockup and claiming
with `P` are already covered by `test/e2e/receiveLightning*.e2e.test.ts` against
the orchestrator, and the leg those cannot reach is the one that arrives off the
wire. Use the `nostr` profile. The default `.env.regtest` uses the fake Lightning
backend. `ENV_FILE=.env.regtest.lnd` exercises the same flow against LND.

To send a prebuilt packet with `examples/receive-quote-relay.mjs`, provide its
base64 body in `CLAIM_PACKET` and the matching hex payment hash in
`PAYMENT_HASH`. If the packet binds a payout, use the same Arkade address in
both the packet and the example's wallet.

- Clients address offers to the provider's x-only pubkey (logged at startup).
  The payloads on the wire are byte-for-byte the HTTP bodies, so a client is
  the same client with a different send target.
- Redelivery-safe: a re-sent request for a payment hash already quoted re-emits
  the EXISTING quote (never a second swap), so a client that missed the first
  reply recovers by asking again.
- The wire dialect lives behind the `WireCodec` seam in
  `packages/solver-transport/src/relay/connection.ts`. Two ship: the Nostr codec (`packages/solver-transport/src/relay/nostr.ts`,
  the default, `relay.protocol: "nostr"`) and the dev broker framing
  (`relay.protocol: "dev"`, for `scripts/mock-relay.mjs`). Nothing above the
  codec changes between them.
- **What is proven:** the ingress loop (subscribe → quote → publish, refusals,
  redelivery recovery) and the frame codec against an in-memory relay; the
  concrete `webSocketRelayConnection` against a real WebSocket broker in tests —
  including reconnect with subscription replay, and specifically the case where
  the relay is STILL DOWN on a reconnect attempt (a failed connect fires only
  'error', never 'close'; retrying solely from 'close' stops forever). The full
  loop also ran live on regtest: mock relay + `cli relay` + `relay-client.mjs`.
- The arkd tx stream (`subscribeForScripts` + `getSubscription`) is a real,
  outbound push channel that can later replace fund-watch polling for lower
  latency. Not required for "purely outbound" — polling is already an outbound
  HTTPS call, no port — so it is left as an optimisation, not a dependency.

## The admin console

### Request refusals

The **request refusals** tab (`#refusals`, data at `GET /api/rfq-refusals`)
shows RFQs rejected before a swap exists, including schema and invoice checks.
For example, a wallet may receive `unsupported_payload` while the console shows
`cltv_too_large (final delta 624 > 288)`. Entries include the transport, request
type, valid RFQ ID, UTC time and diagnostic detail. Use **refresh** after a retry.
Relay status refusals appear here too; HTTP status lookups returning a normal
404 are not treated as refusals.

The latest 200 entries are held in memory and cleared on restart. Details are
capped at 1024 characters; raw request bodies, invoices, refund addresses and
client keys are not retained by the recorder. The public refusal's `reason`
stays unchanged; selected input failures add the client-safe structured fields
defined by RFQ protocol § 10. This endpoint uses the same access boundary as the
rest of the admin console.

### Access and deployment

An operator console — swaps, quotes, asset markets, settings, wallet, backend
status, audit — on **its own port**, served from inside the running provider.

```bash
SOLVER_CONFIG=solver.json pnpm cli relay   # or serve, or watch; the document sets admin.port: 8788
# then http://127.0.0.1:8788
```

Off unless `admin.port` is set. A deployment that sets nothing opens no new
socket and behaves exactly as before.

### There is no authentication on this port

**Anything that can reach it can move money.** It can push covenant refunds,
reclaim L1 HTLCs and spend the float. That is a deliberate decision: access
control belongs to a reverse proxy in front of it (basic auth, mTLS, an SSO
proxy — whatever the deployment already runs), not to a second half-implemented
auth system in this codebase.

What follows from that:

- `admin.host` defaults to `127.0.0.1`. On a host you have shell access to,
  leave it there and reach the console over an SSH tunnel:
  `ssh -L 8788:127.0.0.1:8788 <host>`.
- In Docker, loopback is unreachable from outside the container, so
  `admin.host: "0.0.0.0"` is required — and then publishing the port without a
  proxy in front exposes every action above to anything that can route to it.
  Publish it to the proxy's network, never to the world.
- The app does **not** refuse a non-loopback bind. Every other ambiguous knob
  in `config.ts` refuses rather than guessing; this one cannot, because the
  container case legitimately needs the wider bind. The check that matters is
  in your proxy config, not here.
- Mutating `/api` requests must be same-site JSON: a POST/PUT/PATCH without
  `content-type: application/json` gets 415, and any mutation carrying
  `Sec-Fetch-Site: cross-site` or an `Origin` naming another host gets 403.
  The proxy must forward the browser's `Host`: behind **nginx** add
  `proxy_set_header Host $host;` to the location block — its default rewrites
  `Host` to the upstream, so every console mutation would be refused as
  cross-origin. Caddy and Traefik preserve `Host` by default.

### Why it runs inside the provider process

Arkade coin reservations live in a **process-local** ledger
(`packages/solver-arkade/src/arkade/reservations.ts`). A separate admin process could not see what the
running provider has reserved and would spend coins out from under an in-flight
funding. So the console shares the live wallet, stores and reservations — and
is only up while the provider is.

The console is a strict _reader_ of the money layer: it polls the stores and
diffs them for live updates rather than instrumenting any orchestrator. The one
exception is actions, which call the same `packages/solver-app/src/ops/` functions the CLI calls.

### Actions, and the confirmation they require

Safe actions (`tick`, `pool-plan`) are one click. The rest require a `confirm`
field matching an expected value, **checked by the server** before anything
runs — the browser dialog is a convenience, and bypassing it with a bare
`fetch` gets refused the same way.

| action               | confirm with            |
| -------------------- | ----------------------- |
| `refund-now`         | the swap id             |
| `onchain-refund-now` | the swap id             |
| `reclaim-l1-htlc`    | the swap id             |
| `pool-mint`          | the literal `MINT`      |
| `fund-withdraw`      | the destination address |

`onchain-refund-now` deserves the caution it asks for: for a `stuck` row it is
correct in some cases and **a double-payout in others**, because the solver may
already have paid out on the onchain leg. Read the row and the onchain HTLC
first.

### Funding: moving the solver's own liquidity

A solver holds its money in more than one place — the Arkade float every
corridor pays out of, the BTC rail's channel and onchain balances, and (with a
chain configured) token liquidity for the EVM corridors. The wallet page's
**funding** panel is one screen over all of them, driven by the fund-source seam
in `packages/solver-app/src/ops/fundSources.ts`.

A source declares three things: what it is, what it holds, and which of three
operations it can perform. `depositOptions`, `settleDeposits` and `withdraw` are
**optional methods**, so a source that cannot do one omits it — the same way
`SendBackend.estimateSendFee` and `OnchainBackend.settleReceiveAddress` are
optional on the ports below. The console reads those capabilities and draws only
the buttons that can work; pressing one a source lacks (by `fetch`, say) is
refused by name.

Amounts are **decimal strings in the source's own base units**, not numbers. An
ERC20 quantity is 256-bit and routinely past what a JS number holds exactly,
which is why the EVM corridor's store declares `evm_amount` as TEXT.

`depositOptions` returns a **list**, because the sources genuinely have more than
one way in and they are not interchangeable: the option needing no follow-up
chore is listed first, and each carries its own `settleRequired`, an optional
`expiresAt`, an optional `amountSats` and a note. Choosing one for the operator
chooses wrong about half the time — offering only the boarding address told
someone already holding VTXOs to go out to L1 and wait for a settlement.

`amountSats` is the amount an option is **bound** to. When the console shows one,
send exactly that: the option is an invoice minted for a fixed amount and a payer
node refuses a different one. When it is absent — which is every option both
shipped sources produce, addresses and the rail's deliberately amountless invoice
alike — any amount is accepted and you choose at pay time.

| source            | balance split                                           | deposit options                                     | settle                      | withdraw                                                                |
| ----------------- | ------------------------------------------------------- | --------------------------------------------------- | --------------------------- | ----------------------------------------------------------------------- |
| `rail` (BTC rail) | channel out/in, onchain confirmed/unconfirmed, fee rate | invoice (if the backend mints one), onchain address | if the backend has the step | yes                                                                     |
| `arkade` (float)  | available, boarding, recoverable, total                 | Arkade address, boarding address                    | no — use `float-lifecycle`  | BTC or assets to an Arkade address, BTC only to a bitcoin address |

The rail's invoice comes from `LightningBackend.createInvoice`, itself optional —
a backend without it keeps its onchain option rather than losing both. The same
holds when a backend HAS it and the call fails: a node that is down, or one whose
macaroon lacks `invoices:write`, still hands out its onchain address, and the
reason the Lightning option is missing is printed on the option you are left
with. Only a **wrong-chain** address refuses outright, because that one is a
misconfiguration where handing over something is the dangerous answer.

An invoice **expires**, and its deadline is read off the BOLT11 rather than from
anything the node echoed back, because that encoded value is what a payer's node
enforces. The console renders the time remaining and replaces it with a banner
once it has passed; press the button again for a fresh one.

`rail` is absent entirely on a deployment with no `rails.lightning.backend`, the same way the
three BTC corridors are. `arkade` declines to settle on purpose: settling boarded
sats is `float-lifecycle`'s job (it carries the CLTV guard, and a bare
`settle()` would merge the whole float into one coin). For BTC withdrawals the
destination's form picks the rail — an Arkade address is paid offchain at once,
a bitcoin address by collaborative exit at the server's next batch. Either way
the withdrawal selects only enough unpinned, asset-free coins to cover the
amount, quoted fees and valid change. It holds that selected set until the send
settles; other float coins remain available for swaps. The selection uses at
most 50 inputs, matching the SDK's settlement input bound. If a single bounded
selection cannot cover the amount, it refuses without sending a partial
payment. The selected coins return any change as one coin; unselected float
pieces stay separate. `pool-mint` can split change when
`rails.arkade.poolAutoMint: true`, or the operator can do so at a later renewal.
The destination receives exactly the typed amount; the exit's intent fees —
one per selected coin spent — come out of the change back to the float. A
server can still reject an unusually heavy proof, so inspect any failed send
before trying again.

**Nothing here opens Lightning channels.** Neither port has a channel primitive,
so a rail deposit lands in its onchain wallet and whether it becomes inbound or
outbound capacity is decided at the node. The console says so on the panel.

A consumer adds its own source with `registerFundSource`, at import time above
the entrypoint — same shape and same reasoning as `registerLightningRail`.

`fund-withdraw` is the only action in the console whose destination is not fixed
by a swap, so its `confirm` is the destination address itself rather than a
fixed word; the console's confirmation shows the source, amount and full address
and sends that address back. Each source checks the address against this
deployment's network before any money moves — the float's Arkade addresses
inside the SDK's `wallet.send`, everything else in the source. The rail refuses
an amount above the **confirmed** balance; the float refuses when a live swap's
funding pins every coin, or when the unpinned coins cannot cover the amount and
the exit fee. It is **not safe to repeat**: each attempt is a separate payment.
Arkade withdrawals persist a journal row before sending and record the quoted
fee and transaction reference after success. If the send or settlement result
is uncertain, the API returns `withdrawal_uncertain` with the journal ID and
the console closes the armed confirmation. Check the wallet transaction and
destination before retrying. Other fund sources retain their own withdrawal
behavior.

Remember what `admin.host` is: with the console reachable, `fund-withdraw` lets
anything that can reach the port send a source's balance to an address of its
choosing, and no `confirm` value can prevent that — the confirmation is supplied
by the same caller. It is friction against operator error, not access control.

Every action is written to an audit log — successes and failures both — in
`<SWAP_DB_PATH>-admin.sqlite`, alongside settings overrides. Separate from the
swap databases on purpose: losing that file loses preferences and history,
losing a swap database loses funds.

#### Withdrawing an Arkade asset

Open **Wallet → Assets**, choose **Withdraw** on the asset, and paste the
treasury's Arkade address in all lowercase or all uppercase. You can also
choose the asset under **Arkade float → Withdraw**. Enter the amount in the
displayed unit or choose **Use max**.
When decimals are unavailable the form uses whole base units. Review the full
asset ID, the amount in base units, the BTC included and the destination before
selecting **Send**. Different assets can have the same ticker.

For automation, read `arkade.balance.availableAssets` from `GET /api/wallet`.
Use the full 68-character lowercase asset ID, even for an asset with no market.
`POST /api/actions/fund-sources` returns the Arkade source's `assetCarrierSats`.
Include that value as a positive integer in `carrierSats` (a JSON number,
such as `330`) so the solver rejects a change in the BTC you approved.
Omitting it accepts the solver's current carrier without
comparing it to your quote. The solver still checks the operator's current
output minimum before sending. It reads its carrier once at startup, so
restart it after the operator changes that minimum. This example sends 125.75 units of an
eight-decimal asset when the carrier is 330 sats.

```http
POST /api/actions/fund-withdraw
Content-Type: application/json

{
  "source": "arkade",
  "assetId": "<full asset ID>",
  "assetAmount": "12575000000",
  "carrierSats": 330,
  "address": "<treasury Arkade address>",
  "confirm": "<same treasury Arkade address>"
}
```

`assetAmount` must be a positive integer string in base units. Omit `amount`
entirely. Older solvers interpret `amount` as sats and can ignore extra fields.
For a BTC withdrawal keep using `amount` alone. Assets cannot be sent to a
Bitcoin, Liquid or Lightning destination.

The recipient receives the asset and enough sats to meet the operator's dust
and minimum output requirements. The solver reserves spendable inputs and
returns surplus units and any other assets to its own wallet. A partial
withdrawal can need extra BTC to carry change. Both outputs must fit the
operator's size limits. If the initial choices fail, the solver checks each
asset coin individually and tries alternative groups of up to 50 inputs.
This search is bounded. A fragmented wallet can require consolidation or a
different amount even when the total balance is sufficient. On success
`result.reference` is the transaction ID, `result.assetId` and `result.amount`
identify the asset and base units, and `result.detail` separates `carrierSats`
from `feeSats`. Reconciliation lists the asset separately from the BTC debit.

If the payment settles but the solver cannot confirm its final journal write,
the response stays successful and includes `result.journalWarning`. **Do not
resend.** Save `result.reference` and `result.journalWarning.withdrawalId`,
both shown in the console. The audit entry retains those IDs, the asset ID,
quantity, carrier and fee. Check the transaction against wallet history and
the corresponding withdrawal in Reconciliation. Follow the
[checkpoint recovery procedure](#balance-checkpoints) if the payment remains
pending. BTC balance checks can stay deferred until the journal records it.

Before rolling back, wait for pending withdrawals to reconcile. The database
stores a settled asset transfer as `asset_sent`. The current API reports
`sent`, while a BTC-only checkpoint writer leaves a new asset transfer
pending. If you roll back with one outstanding, resume checkpointing with
an asset-aware solver on the same admin database to verify both debits.

Even after reconciliation, a BTC-only solver omits the carrier and fee of
each `asset_sent` payment from its withdrawal totals. Save the Reconciliation
report before rolling back. For complete totals later, reopen the same admin
database with an asset-aware solver and select the original wallet, backend
and reporting window. Leave `asset_sent` intact.

If several withdrawals were pending during an upgrade, the solver uses
complete checkpoints from that period to identify when each payment left
the wallet. An incoming payment can offset part of the balance change.
Reconciliation can take more than one checkpoint while wallet history
catches up. If you see a loss warning, match each withdrawal in
Reconciliation to its transaction ID, asset amount and BTC debit in wallet
history before taking action. Do not resend a pending withdrawal.

### Settings changes need a restart

The console stores overrides for corridor fees, per-corridor amount ranges,
corridor on/off and the global exposure cap, in `<SWAP_DB_PATH>-admin.sqlite`.

`createServices` resolves them **once at startup** and hands the result to
every service, so an override takes effect **at the next restart** — not
before. Nothing re-reads a running service's policy. The Settings view shows
what THIS process is quoting; a pending override is what the next one will.
Every API response says so and the UI badges it.

Asset **markets** are the exception: PUT/DELETE on the **markets** tab persist,
probe the feed, then rebuild this process's RFQ serve list. The next RFQ quotes
a new pair; disable or delete refuses new quotes. In-flight swaps keep the terms
they were quoted with. Rails, mnemonic and relay URL still need a restart.

Everything that has to agree with what gets quoted reads the same resolved
policy: the ingress corridor gate, the open-RFQ bidder, and the registry card.
A card advertising a fee the corridor does not charge would be a listing that
lies, so `cli card` reads overrides too.

Overrides **replace** what the config document allowed, in either direction. A
console override may raise a corridor's maximum or the global exposure cap
above the deployment's own document, as well as lower it. The document's own
layers work the same way: `limits.maxSwapSats` and a corridor's
`minSats`/`maxSats` replace the network default in either direction, so the
document can say anything the console can, and **Export config** writes the
console's ranges into it as they are.

> **The admin API has no authentication of its own.** A reverse proxy is
> expected to supply it and `adminHost` decides what the port is even reachable
> from — see "Admin console" above. With overrides able to widen, whatever
> reaches that port can raise this solver's per-swap and total exposure caps.
> Treat the proxy's auth and the bind address as the controls that matter.

Fees move freely too, within the same bounds `config.ts` validates. A corridor
the document disabled cannot be enabled here at all: no service was
constructed for it. A minimum and maximum that cross fall back to the
document's range for that corridor rather than leaving it quoting nothing.

Secrets are not shown. Not redacted — absent, so there is no field for a bug to
un-redact.

### What the restart banner names

Overrides only. `createServices` snapshots `bootOverrides` at startup and the
console diffs the store against that snapshot, with each knob's running and
stored values (`corridors["arkade:BTC->lightning:BTC"].feeBps 0 → 25`). A key whose effective value did not
move is dropped: an override equal to the document's own value changes
nothing a restart would apply.

Asset markets are not in the banner. They apply live (see above), so a
"restart to trade this pair" item would be a lie.

**restart solver** sits in that banner. Before the confirmation the console
states what a restart would interrupt: swaps live, swaps exposed, sats committed
across every corridor the registry serves (EVM pairs included, not just the four
BTC ones), and rows already parked in `stuck`. Those figures are read before the
shutdown is armed and land in the audit row, so the record says what the solver
was carrying at the moment someone stopped it. A store that cannot be read is
recorded as unreadable rather than blocking the restart — a sick store is one of
the reasons to take one.

## Operating notes

- **Set OS-level TCP keepalive on the LND host.** The `lightning` package
  hardcodes its gRPC channel options and exposes no passthrough, so
  `grpc.keepalive_time_ms` is never set and grpc-js sends no HTTP/2 pings at
  all. A half-open connection to LND is therefore only noticed when the OS
  keepalive fires — on Linux defaults `tcp_keepalive_time` 7200s plus 9 probes
  at 75s, roughly **2h11m** before the socket errors and the call settles.

  The solver's LND **reads** carry their own 30s deadline
  (`packages/solver-rails-lnd/src/deadline.ts`), so they recover without this.
  The **writes** deliberately do not — aborting a submit does not mean it
  failed, it means the outcome is unknown — so this is the only mitigation that
  covers `payViaPaymentRequest`, `settleHodlInvoice`, `sendToChainAddress` and
  `broadcastChainTransaction`. It needs no code change:

  ```sh
  # /etc/sysctl.d/99-lnd-keepalive.conf, then: sysctl --system
  net.ipv4.tcp_keepalive_time = 60
  net.ipv4.tcp_keepalive_intvl = 15
  net.ipv4.tcp_keepalive_probes = 4
  ```

  Host-wide, so set them on the host running the solver. They only bound a
  socket whose peer has stopped answering — they do not make an aborted write's
  outcome knowable, and a slow LND is still a slow LND.

- **`stuck` rows are the pager.** They mean "money may have left and needs a
  human": payment terminally failed after exposure, a claim failing past the
  refund deadline, or an empty script at/after the deadline (possible client
  refund of a paid swap). `cli status <id>` + the event history is the record.
  The one terminal payment failure that never reaches the pager: a
  **self-payment** (the invoice was minted by this deployment's own node —
  e.g. the same solver on both ends of a swap). Our own node is the payee,
  so its "never paid" record is proof the sats never left; the lockup is
  refunded non-interactively at once and the row lands in `refused` with
  `refund_outcome: pushed` (a legacy three-leaf row waits for the ordinary
  deadline sweep instead — still no human). Both backends here implement the
  probe; one whose invoice lookup cannot tell an unknown payment hash from an
  unpaid one must not guess, and keeps the old behaviour. **Working one: see
  "Working a `stuck` row" below.**
- **`claimed` with `claim_ark_txid: null`** = claim landed but a crash ate the
  txid (only recorded as success BEFORE the refund deadline, where nobody else
  could spend). Verify once by hand if you care about the txid. A row carrying
  `unrolled_claim` is the exception: it claimed on L1 (see below).
- **`claimed` carrying an `onchain_claim_txid`, or `refunding_onchain` carrying
  an `onchain_refund_txid`, is a row WAITING FOR A BLOCK** and needs nothing.
  The spend is broadcast and the row stays non-terminal until it confirms,
  which is what makes `settled`/`refunded` mean the money actually
  moved. If one sits for many blocks, look the txid up: still in the mempool is
  a fee-rate problem, and absent from the chain entirely means the broadcast
  never stuck — the next sweep rebuilds it at today's rate on its own.
- **A receive row in `refunding` or `refunding_arkade` carrying
  `unrolled_refund` is refunding a lockup the client unrolled onto Bitcoin.**
  arkd co-signs the refund on L1 through `CosignOnchainTx`. The refund pays the
  solver's boarding address, and the float's boarding settle brings it back
  into Arkade.
  - arkd co-signs an outpoint once, so the refund is never replaced. If it
    drops, the row rebroadcasts the same transaction. If it has not confirmed
    after 20 minutes, it gets one co-signed CPFP child.
  - A refund that dropped before any explorer kept it cannot be resent. arkd
    refuses to co-sign the outpoint again, so every retry shows up as a tick
    error naming arkd's refusal. The row escalates once arkd's window closes,
    and the failure reason names the solo leaf.
  - The row escalates to `stuck` only once `P` can no longer be collected.
    That happens when the lockup was spent with no `P` in the witness, or when
    arkd stops co-signing because the client's own exit is near. The failure
    reason then names the solo leaf.
- **A send row in `claiming` carrying `unrolled_claim` is claiming lockup
  outputs the client unrolled onto Bitcoin**, one co-signed L1 claim per output,
  through the same arkd endpoint. It records `claimed` once every claim
  confirms. If every output was unrolled, `claim_ark_txid` stays null and
  `unrolled_claim` holds the L1 txids.
  - A `claiming` row can already carry `claim_ark_txid`. It is not done: the
    outputs still on Arkade were claimed, and the L1 claims have not all
    confirmed.
  - The row escalates to `stuck` once an output is lost and no claim is still
    pending. An output is lost when another transaction spent it, or when arkd
    stopped co-signing. The failure reason names each lost output and the solo
    `unilateralClaim` leaf. An output the client unrolled after the solver had
    already claimed it on Arkade also ends up here: arkd spends it with its own
    checkpoint transaction, and the solver's claim stands.
  - A `stuck` row carrying `unrolled_claim` can still have claims in the
    mempool. For example, the Arkade claim of the other outputs may have failed
    past the refund deadline. Look up each txid before acting.
- **Refund sweep needs no keys** and is safe to run anywhere, even many times
  concurrently: the covenant only lets the money go to the client. Push errors
  are retried next sweep. `FORFEIT_CLOSURE_LOCKED` = locktime not yet matured
  against MEDIAN-TIME-PAST (lags wall clock ~1h) — normal, not an incident, and
  every rejected push writes an error line in the emulator operator's logs, so
  keep retry cadences slow.
- **Emulator key rotation** breaks covenant refunds only for swaps quoted
  before the rotation (the key is snapshotted per row). If the emulator
  operator announces a rotation, drain: stop quoting, let in-flight swaps
  finish, then resume.
- **Provider key rotation** (`rails.arkade.mnemonic`) is a drain-first operation too:
  swaps quoted under the old key refuse to pay (the lockup takes the covenant
  refund back to the client), and a swap already paid can only be claimed by
  the OLD key — keep it until every in-flight swap is terminal.
- **Before rolling back to a build without the direct-fill journal**, keep
  the recovery-capable build as the only process spending from this wallet.
  Older daemons, including failover instances, ignore both `direct_fill_attempt`
  and `carrier_attempt`. Even a consistent backup and a clean handoff leave
  those inputs available to the old coin selector. If the current build has
  to stop early, keep spending disabled until a compatible build can resume.
  1. Stop new quotes. Let all issued asset RFQs pass `valid_until` and drain
     the `funded` and `filling` rows. Stop packet offers separately. Restart
     the current build with `offers.markets` (`OFFER_MARKETS`) empty and no
     enabled market serving offers (`servesOffer`). Confirm the startup log
     omits `taking offers on`. Keep quoting, offer intake and the fill sweep
     disabled through every restart and the handoff.
  2. On the current build, verify that `GET /api/diagnostics` reports
     `directFills.unresolved` as `0`. A missing value, `null` or
     `directFillsError` leaves the check incomplete.
  3. Check Taxi separately, even with `TAXI_URL` unset. Restart the current
     build with the same databases and intake still stopped. Confirm startup
     completes and the full log contains neither `receive carrier: re-pinned`
     nor `receive carrier: quarantined`. A parked row can hold inputs too.
  4. Stop the recovery build and wait for every wallet writer to exit.
     Before the older build can spend, run
     `SELECT id FROM direct_fill_attempt WHERE acknowledged IS NOT 1;` on
     `storage.walletDb`. Require no rows. A failed check blocks rollback.
  5. For an [attempt that cannot resolve](#an-asset-rfq-row-parked-by-its-taxi-carrier),
     keep the older build off the wallet. Verify the spender of **every** held
     input with arkd. Check `funding` in the journal row's `body` and
     `snapshot.inputs` in `carrier_attempt`. Missing or unreadable evidence
     blocks the handoff. Never clear a hold to make a check pass.
- **Upgrade recovery before enabling a new offer planner.** Every solver that
  can take over this wallet must understand the saved template and covenant
  output position. Older readers assume `offer-fill/1` and output zero.
  Keep the previous offer builder available for outstanding quotes. A submitted
  fill uses the signed transaction on disk even after a planner upgrade.
  Drain pending fills before rolling back to a reader that cannot verify them.
- **Unsetting `TAXI_URL` is drain-first** as well, because the knob also
  enables the adapter that settles the receiver-paid (`recycle_receiver`)
  quotes already issued. Without it, such a row that reaches `funded` is
  refused with `not filled: receive-carrier adapter unavailable`. Setting the
  knob again does not resume
  it, so the payee must cancel and quote again. Stop quoting, and unset it only
  once every such quote is more than 30 seconds past its `valid_until` and no
  such row is `funded`. A carrier fill stays valid until up to 30 seconds after
  its row's `valid_until`, and only a build with the knob set can replay one
  whose first request went unanswered.
- **Gate the emulator at the network level.** This service only ever calls
  out to `rails.arkade.emulatorUrl` — it is external Arkade-ecosystem infrastructure,
  not something this repo hosts, so there is no application-level fix here.
  The covenant itself is the correctness boundary (the emulator co-signs
  based on script satisfaction, not caller identity), but an emulator open
  to the whole internet is unnecessary surface — a reverse proxy or
  firewall rule restricting it to known solver egress IPs is a reasonable
  operator hardening step, out of this repo's scope to enforce.
- **CLTV maturity is median-time-past**, not wall clock (BIP-113). Anything
  that "should have matured 20 minutes ago" and hasn't is MTP lag, not a bug.
- **Every corridor refusing `insufficient_unreserved_balance` while
  `cli balances` shows a healthy total = the float is behind an asset.** Recover
  with `cli pool --mint`, which makes it spendable again immediately.

  The cause is a loop rather than a one-off, so expect it back after the next
  renewal. A no-argument `settle()` sweeps every coin the wallet can select into
  ONE output, and settle carries Arkade assets onto the output matching the
  wallet's own script. So if any coin holds an asset, the next renewal puts the
  WHOLE float on that one coin — and an asset-bearing coin may not fund a sats
  lockup, because spending it as sats would destroy the asset. Measured on
  regtest: nine coins (eight of them plain sats) became one 8,550,951-sat
  asset-bearing coin after a single settle, with no swap traffic at all.

  `cli pool --mint` works because the reshape isolates the asset: every asset
  its inputs carry lands on one small change output, and the pieces come out
  clean. Renewal settles into the pool's shape and re-plans after itself, so
  this is a recovery for whatever reaches the float between renewals.

  The refusal reason is true (there really are no spendable sats) but names the
  wrong cause, which is why this is worth recognising by its signature: a large
  `total` beside a dead corridor. `cli balances` prints `assets` separately, so
  an asset in the float is visible there.

- **Hundreds of coins in the float.** Swap proceeds and refunds land as
  separate coins, so a busy solver fragments between renewals. `cli balances`
  and the console's pool plan preview may propose consolidating them. Each
  `cli pool --mint` (or console `pool-mint`) merges up to 50 of them into the
  pool's pieces plus one remainder, in one Arkade transaction and at no intent
  fee. If the server rejects an oversized proof before accepting it, the
  planner retries a smaller complete set. It never sends a partial plan or
  retries an uncertain submission. Repeat until the reason stops saying
  `consolidating`. With
  `rails.arkade.poolAutoMint: true` the watch loop does one pass per five-minute
  lifecycle cadence. The console and watch loop share the provider's coin
  reservations, so they can reshape unreserved coins while swaps remain open.
  A separate `cli pool --mint` process cannot see those reservations and refuses
  while any non-terminal swap has committed funds. Its aggregate committed
  amount does not identify safe coins. Keep one process per wallet; do not use
  `--force` while another provider may be spending from that wallet.

- **Exposure**: `cli balances` shows current exposed sats vs the cap. The cap
  counts every non-terminal swap including bare quotes, and quote creation is
  metered per requester (5 per 15-minute window, keyed by socket IP on `serve`,
  author pubkey on `relay`) so squatting the cap takes a distributed effort,
  not one script. Raising `limits.maxSwapSats`/`limits.maxExposedSats` is a deliberate
  operator act — and since console overrides may now widen as well as narrow,
  so is anything with access to the admin port. The document's value is a starting
  point, not a ceiling; see "Settings changes need a restart".
- **Known limits** (details in `environment.md`): no server-independent claim
  is implemented yet (a censoring Arkade server after payment is an unmitigated
  loss — the script has the leaf, the unroll flow is TODO); the _cooperative_
  covenant refund still needs Arkade server + emulator both alive, but a
  client-unilateral fallback leaf now exists for when they aren't (RFQ-family
  quotes only — see `docs/rfq-protocol.md`); a truly-failed payment can
  sit `pending` until an operator looks (deliberate allowlist).

## Working a `stuck` row

`stuck` means **the payment was already exposed when it failed** — the solver may
or may not have paid out, and the row cannot tell on its own. It is the only
state that waits for a person.

**Nothing will retry it.** `stuck` is terminal: `step()` has no case for it, the
sweep skips it, and `findRefundable` excludes it by name. That is deliberate,
not an oversight — a backend's "failed" verdict is trusted there, and a false
negative plus an automatic refund is a **double payout**. So the row sits until
someone works it, however long that is. One sat for four days holding 50,151
sats before anyone noticed.

The console now says so: the count sits in the status bar and the rows on the
overview, newest first, each linking to its detail.

### The procedure

1. **`read payment`** on the detail dialog (any Lightning-send row — it is not
   gated on a payment id, because a row without one is the `never-submitted`
   answer). It asks the backend over the running solver's own connection and
   answers with a verdict:

   | verdict                      | meaning                                                                                                                        |
   | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
   | `not-paid-refund-is-safe`    | terminal failure, and our own node is not holding an htlc for it. The sats never left.                                         |
   | `paid-do-not-refund`         | settled, or a preimage exists. **You paid.**                                                                                   |
   | `self-payment-do-not-refund` | the payer side failed, but **our own node holds an armed or settled htlc** for this invoice. The payee side may still collect. |
   | `undecided-push-nothing`     | neither — including a backend with no record of the payment id, or a wallet that cannot be read. Do not act on it.             |
   | `never-submitted`            | no payment id on the row; nothing was ever sent.                                                                               |
   | `other-wallet-push-nothing`  | the row records another backend or wallet than the one running now. This node cannot say what became of the payment.           |

   The response also carries `ownInvoice`, which says how the self-payment
   question was answered: a hold status, `not-ours`, `probe-failed` (the node
   could not be asked) or `probe-unavailable` (this backend cannot answer it).
   `not-ours` and `probe-failed` both allow the refund — but only one of them
   means the question was actually answered, and on a large row that difference
   is worth a look at the node yourself.

2. **Act on the verdict, and only on the verdict.**
   - `not-paid-refund-is-safe` → **`refund-now`**. The client gets their lockup
     back. You are out nothing. The row then leaves `stuck` for `refused`,
     shown as `refunded`: the client is whole and there is nothing left to do,
     so it comes off the queue. It is never shown as `done` — the swap ended
     safely, it did not deliver.
   - `paid-do-not-refund` → **`claim-now`.** Do NOT refund; that is the double
     payout the state exists to prevent. The lockup must be CLAIMED with the
     preimage, and before `refund_locktime` — after which the client can
     reclaim it and you are out the full amount.

     `claim-now` pushes nothing itself. It records the preimage and returns the
     row to `claiming`, so the sweep moves the money through the same path
     every other claim takes. It refuses a row that is not `stuck`, and refuses
     any preimage that does not hash to the row's payment hash. If the row
     carries no preimage and the backend holds none, you must supply one — it
     will not guess.

   - `self-payment-do-not-refund` → **push nothing**, and go and look at the
     invoice on your own node. This is a swap whose payee is you: the payer side
     reporting failure says nothing about whether the payee side will collect,
     and refunding while it still might is the same double payout. It is also
     the reason the automatic refund declined and the row parked here.
   - `undecided` / backend unreachable → **push nothing.** A pending payment is
     not a failed one. Come back when the backend answers.

3. **Check `refund_attempt` on the row** before assuming no refund was tried.
   `pushed` / `nothing-at-script` / `failed: <reason>` / absent (never ran). A
   `failed:` there is the automatic post-failure refund having thrown — the
   client is NOT whole, and step 2 still applies.

   `nothing-at-script` means the lockup was already spent — by your own claim,
   or by the client after `refund_locktime`. No refund happened, so the row
   stays `stuck`: nothing was resolved, and it still wants a human.

4. **If nothing above can move it, `park-swap`.** It stops automatic retries
   and records your reason. Reach for it when a swap fails in a
   way retrying cannot fix — before it existed, a row whose every tick threw
   was re-driven indefinitely, and one retried for six days.

   It does NOT refund or claim. Decide that separately, with `read-payment`.

   For an asset RFQ, a request already in flight can still land. Parking
   blocks new recovery submissions and finalizations. The solver can still
   record proof of a payment or a previously submitted conflict. If an
   ordinary direct fill went `stuck` during submission, you can still run
   `park-swap` to stop the wallet journal from retrying it. Check the original
   deposit and journal before moving any inputs.

5. **Once nothing is left at the lockup, `resolve-stuck`.** A stuck row whose
   lockup was already spent (by the client's refund, your claim, or the
   client's claim of a receive payout) has nothing left to claim or refund, so
   it would sit in the count forever. `resolve-stuck` records your account of
   it, in the confirmation's reason field, and takes it off the count. It moves
   no money and the row stays `stuck` as the incident record. It refuses while
   anything, spendable or swept, is still at the lockup script, and it covers
   the two Lightning corridors only: an onchain send can still hold your L1
   HTLC, which an empty Arkade lockup does not show. For the same reason it
   refuses a row carrying `unrolled_claim` or `unrolled_refund`: that spend is
   on L1, so settle it there first (see the unrolled notes above).

   There is no un-resolve: a second `resolve-stuck` only replaces the note. A
   resolved row stays reachable by direct lookup (the swap's detail, or
   `GET /api/swaps/<corridor>/<id>`), so if its lockup were ever funded again,
   look there; the stuck list no longer shows it.

### The other corridors

The procedure above is `arkade:BTC->lightning:BTC`, and `read-payment` is that
corridor's action alone — it asks a Lightning backend what became of a payment,
which is a question the other two do not have. Their resolve actions:

| corridor                    | actions                                 |
| --------------------------- | --------------------------------------- |
| `lightning:BTC->arkade:BTC` | `receive-refund-now`                    |
| `arkade:BTC->onchain:BTC`   | `onchain-refund-now`, `reclaim-l1-htlc` |

`recheck` and `park-swap` apply everywhere.

The swap pane orders all of this for you: one sentence names the next step and
one button does it — **refund** or **claim** when the last verdict supports one,
**read payment** on a stuck or exposed `arkade:BTC->lightning:BTC` row that has
no verdict yet, otherwise **recheck**. Everything else
is under **More**; an armed action the last verdict does not support is labelled
_anyway_, and its confirmation names the verdict.

### Unified onchain sends and long boarding delays

For `arkade:BTC->onchain:BTC` with `unified-htlc-v1`, check the operator's
`GET /v1/info` before enabling the route. The solver reads `boardingExitDelay`
at startup. Restart it after a policy change. The VTXO exit delay override
does not change Bitcoin's boarding floor. Existing swaps keep their quoted
scripts and delays. The solver refuses to sign a fresh fill under an old
quote if its refund delay falls below the new floor.

With a 7,776,256-second boarding delay and one confirmation, the Bitcoin
solo refund takes at least that long after confirmation. The client's solo
claim takes 7,783,936 seconds. The Arkade refund opens 7,802,056 seconds
after quoting, with a solo delay of 7,802,368 seconds. The SDK's default
30-day `SwapPolicy.maxRefundWindowSeconds` rejects this quote before funding.
Check both the absolute refund horizon and solo delay against client policy.
Changing the destination address cannot shorten either.

Outside regtest the solver refuses to fund Bitcoin if any known Arkade
lockup expiry precedes `htlc_locktime + htlc_refund_delay + 5 hours`.
In this example the inputs need at least 7,805,656 seconds remaining from
quote time. Check their actual expiry before locking funds. A confirmed
Bitcoin refund can permit earlier cooperative return of the Arkade lockup.
That path still needs the solver and operator.

### What the clock actually is

Two deadlines, and they are not the same one:

- **`invoice_expires_at`** — after this the Lightning payment can no longer
  succeed. If it had not settled by then, it never will.
- **`refund_locktime`** — after this the CLIENT can unilaterally reclaim their
  lockup. This is the one that costs money: if you paid and have not claimed by
  then, they take the lockup back and the payout is gone.

A row whose invoice expired days ago but whose locktime is still a week out is
not urgent — it is decided. Read the payment, refund, move on.

### The case with no good answer

A crash **between** `claimFundLease` and the payment leaves a row nothing can
retry: the lease is held, so no other worker will take it, and re-driving is the
double-spend the lease exists to prevent. If the payment did land,
`findLockups` adopts it on the next tick and the row heals itself. If it did
not, the row stays put.

That one needs wallet-level idempotency to fix properly, which the port does not
have. Until then it is an operator procedure: confirm on the backend that no
payment exists, then treat it as `not-paid`.

### Every recycle_receiver carrier quote refused as `pricing_unavailable`

The **request refusals** tab (§ _Request refusals_ above) shows the reason
`pricing_unavailable` against this detail — the client is told only the reason:

```
the Taxi's quote lifetime (quoteTtlSeconds) leaves a wallet no window to fund this carrier quote in
```

A carrier quote binds for `offers.carrierFundingWindowSeconds` plus the 30
seconds `@arkade-os/swap` 0.1.23 keeps for the wallet, and a `recycle_receiver` is
clamped another 30 seconds short of the Taxi quote's own expiry for the fill.
So the Taxi's `quoteTtlSeconds` must exceed that window plus 60 seconds, plus
latency, for the full window, and 60 seconds plus latency for any window at
all. A Taxi policy saved before the Taxi's 180-second default may still say
60, which leaves nothing.

Fix it on the **Taxi**, in its operator console under _Quote lifetime
(seconds)_. Lowering `ASSET_CARRIER_FUNDING_WINDOW_SECONDS` here cannot clear
this refusal, because those 60 seconds come off the Taxi quote, not off the
window. A Taxi that merely caps the window below the configured value still
quotes — clients carry their own `quoteTtlFloorSeconds` — so this refusal
means no window at all, never just a short one.

### An asset RFQ row parked by its Taxi carrier

**If you ran `park-swap`**, the usual sweep checks for proof, even after a
restart with `TAXI_URL` unset. It cannot retry the payment, sign a new
transaction, submit a conflict or finalize one.

- If the original transaction graph and recipient output are proven, the
  solver records delivery. A fill already recorded as `settled` is published
  on the next sweep.
- If cancellation was already underway, the solver can instead verify the
  saved conflict against the reserved inputs and the solver's return script.
  Once the indexer shows output zero of that exact transaction, the attempt
  becomes `cancelled`. The admin console shows `refused` and `park-swap`
  reports `already refused`. The solver has finished its work. The public
  RFQ status is `stuck` with `profile.recovery = "check_deposit"`. The client
  checks the offer and can reclaim its deposit if it remains unspent.

The solver releases the hold only after recording the outcome. A missing
or unrelated spend leaves the row `stuck` and the inputs reserved.
If the store rejects a write after proof, each sweep can report the same
error. Check database health and the saved attempt before intervening.
The observer uses the cancellation built by this solver. It checks where
the inputs went, without recomputing their value from the indexer.

If another negotiation now holds the same offer address when delivery is
proven, its claim stays intact. The earlier raw row keeps `state = 'stuck'`
and gains a `fill_txid`. The payment status, console and fee report count
it as delivered.

**If recovery parked the row automatically**, check the reason below.

An asset RFQ fill on Taxi carrier terms (`recycle_receiver`)
spends solver coins as carrier inputs, pinned while the attempt is unresolved.
Once the conflict deadline has passed, reconciliation moves the row from
`filling` to `stuck` if the chain shows those inputs spent in a way neither
outcome explains. `failure_reason` says which:

- `carrier input spent by <txid>, which is neither the fill nor its conflict`
- `carrier inputs spent by both the fill and its conflict`

The deadline falls 900 to 930 seconds after the attempt's `valid_until`, which
is never more than 30 seconds past the row's own.

For these two automatic stops:

- **Nothing retries the row and nothing releases its pins.** The attempt stays
  in `carrier_attempt`, so every boot pins its inputs again and logs
  `receive carrier: re-pinned the inputs of N unresolved attempt(s)`. A pinned
  input that is already spent costs nothing. An unspent one stays out of the
  daemon's coin selection while it runs. CLI sends do not see the pins, so do
  not send from the daemon's wallet until every unresolved attempt resolves.
- **The console shows these rows but has no action for them.** While the row's
  asset market still serves RFQ, the swaps list shows it, and its detail shows
  `failure_reason` and, under _raw row_, the deposit outpoint and carrier
  terms. Neither shows `carrier_attempt`. The `park-swap` command cannot
  override an automatic Taxi stop, and `resolve-stuck` applies only to
  Lightning. For the attempt, or a row on a market no longer served,
  read the store: `asset_rfq_swap` rows with `state = 'stuck'` and a
  `carrier_attempt` value.

What to do:

1. Look up the spender that `failure_reason` names on arkd's indexer, and
   record what it is. The "both" reason names none: look up each outpoint
   under `snapshot.inputs` in the row's `carrier_attempt` instead, and record
   which transaction spent each.
2. Check whether the client's deposit (`deposit_txid`:`deposit_vout`) is spent,
   and by what.
3. **Push nothing.** No action closes the row or releases its pins, so an
   unspent pinned input stays locked. Report the row id with what steps 1 and
   2 found.

A row can also stay in `filling` past the deadline. If the indexer returns no
record for a pinned input, or reports one spent or swept without naming its
spender, the row keeps every pin, unless another input already shows a spend
that parks it as above. Each pass checks again. The row moves only once the
indexer returns every input and names the spender of each spent one, which for
a swept input may never happen. Until then its unspent inputs stay out of the
daemon's coin selection, and nothing alerts on the row.

### An asset RFQ carrier attempt this build cannot read

Logged at boot, once per row:

```
receive carrier: quarantined asset_rfq_swap row <id>, pinned and never replayed: carrier attempt phase '<phase>' is unknown
```

The row's `carrier_attempt` names a phase this build does not know, most
likely one a newer build wrote before a rollback. Its `snapshot.inputs` are
still read, so every boot pins them again, nothing replays the fill to the
Taxi, and each sweep of a `filling` row logs `asset rfq <id> failed: carrier
attempt phase '<phase>' is unknown` and changes nothing.

1. Run the build that wrote that phase, which can read it.
2. If none can run, do steps 1 and 2 of the procedure above before any edit
   to the store: record whether, and by what, each outpoint under
   `snapshot.inputs` is spent on arkd's indexer, then check the deposit.
3. A spent input costs nothing pinned. An unspent one stays out of coin
   selection: push nothing, and report the row id with what step 2 found.
   Changing the row's `state` releases nothing: boot selects these rows by
   the attempt's phase, not the row's state, and pins their inputs again.

## Verifying a deployment

```
cli balances                       # both wallets reachable, caps shown
cli invoice 500 | xargs cli send   # full E2E against yourself (test networks / capped mainnet)
cli test-refund 500                # covenant refund path, matures immediately
```

All three were last proven on mainnet 2026-08-04: funding `831e51ce…`, claim
`0937f4a7…`, covenant refund `99935874…`.

### When the solver refuses to boot on an `enabled` value

```
corridors["arkade:BTC->USDC@arbitrum"].enabled: must be a boolean
```

`enabled` is a JSON boolean, `true` or `false` unquoted, on every key in
`corridors`. Omitted is **on**, so a document that sets none serves what it
always served. A string — `"false"` included — refuses to boot rather than
being coerced, and that is the design: a value silently meaning "on" leaves a
corridor quoting that its operator believes is dark, and this field exists for
the corridor that loses money on every swap. `cli config-from-env` carries an
old `_ENABLED` value that is not exactly `true` or `false` through as a
string, so the export refuses it the same way.

`admin.restartEnabled` is a boolean too, and off unless set `true`.

#### On an EVM stem, that corridor was ON — read it before you correct it

Until #64 the per-token flag parsed as "anything that is not the exact string
`false`", so `FALSE`, `0`, `no` and a plain `flase` all read as **enabled**. The
three BTC corridors and the asset RFQ directions were strict already and never had
this window; only `EVM_SEND_<SYMBOL>_ENABLED` and `EVM_RECEIVE_<SYMBOL>_ENABLED`
did.

So a deployment that has been running with `EVM_SEND_USDC_ENABLED=FALSE` was
quoting and filling that corridor for as long as the value has been set. The boot
refusal is the first time anything said so — it is not merely a typo to fix.

1. **Find out what it served** before touching the value. The admin console's
   swap list filters by corridor and reads the wider reader set — every EVM
   corridor with a store is readable, enabled or not — so the rows are there and
   timestamped, and anything dated after the variable was set is what the
   corridor quoted and filled while you believed it dark. `cli status <id>` is
   not the tool here: it opens the Lightning-send store directly and knows
   nothing about an EVM row.
2. **Then set the value you actually want** — but `false` is not a no-op on a
   corridor that has rows. It closes the corridor from that boot onward and does
   nothing about what was already filled, and the sweep stops driving it: the
   loop ticks `Services.corridors`, which is exactly the ENABLED set, so
   non-terminal rows are no longer carried to completion or refund on their own.
   They stay listed and answerable — the reader set is deliberately wider by the
   corridors an operator switched off — and the one-shot commands still reach
   them, because those build their services with `allCorridors`. For an EVM row
   that command is `refund`, which sweeps `evmSendService` alongside the
   Lightning and onchain send corridors; `onchain-refund-now` and
   `reclaim-l1-htlc` are BTC-corridor tools and will not help here. The RECEIVE
   leg has no unattended refund at all — it declares no `refundSweep` on purpose,
   because its own lockup is refunded by a `refund_arkade` step inside `tick`,
   and the tick is what darkening stops. **Drain the corridor before darkening
   it**, or plan to unwind what is left by hand.

### When a send is refused `cltv_too_large`

```
node scripts/decode-invoice.mjs lnbc21u1p...
```

Pure decode — no SDK, no wallet, no build, no network — so it is safe to run
anywhere, including against an invoice a client pasted into a support thread.

The refusal message carries a TOTAL, and a total cannot say whether one hint is
absurd or several are fine with a bad peer among them. That difference decides
which of two gates fired, and they mean opposite things:

| detail line       | which gate               | what it means                                                                                                                                                                                  |
| ----------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `best-hint floor` | `decodeInvoice`          | even the invoice's most favourable route blows `MAX_CLIENT_CLTV_BLOCKS` (288). No backend can serve it; ask the client for an invoice with ordinary timelocks                                  |
| `worst-hint rule` | `evaluateSendAcceptance` | the invoice offers a good route among bad ones, and only THIS rail is in the way — it cannot cap the route it picks, so it could be made to take the bad one. An LND deployment would quote it |

Route hints are ALTERNATIVES: the payer picks one and owes only its hops. A
Wallet of Satoshi invoice carrying hints of `[40]` and `[40000]` is the second
row — every real payer settles it, and running LND is one fix. Do **not** raise
`MAX_CLIENT_CLTV_BLOCKS` to make the first row go away: it is sized against the
refund deadline on a rail that enforces nothing, so raising it widens the
double-collect window on every deployment.

There is a second fix below, and it applies to both rows — but only where the
offending hint can be CONFIRMED not to name a routable channel: see
`rails.lightning.sendHintScidDenylist`. How a scid looks is never that confirmation.

### Denylisting an unroutable route hint (`rails.lightning.sendHintScidDenylist`)

`rails.lightning.sendHintScidDenylist` is a list of `short_channel_id`s
whose route hints this deployment will not price. A hint carrying one is dropped
WHOLE — a hint is a path, and one with a hop cut out of the middle is a path that
does not exist — before either CLTV total is taken, so the gates keep protecting
the routes that remain. Unset or empty prices every hint, which is what the
corridor did before the knob existed.

**It ships empty, and with no example to copy.** The bar for an entry is high
enough that no scid clears it without a conversation, and the section below is
mostly about why.

#### A wrong entry is a fund-risk, not a lost swap

This asymmetry decides everything about how the list is curated, and it does not
run the way "just a filter" suggests.

- An **incomplete** denylist costs nothing new. The invoice is refused, which is
  what happens today.
- A **wrong** entry — one naming a channel that can actually route — reopens the
  double-collect window. The raw BOLT11 is paid verbatim (`submitPayment` reads
  `row.invoice`), a rail that does not enforce a CLTV ceiling drops the
  `maxCltvBlocks` we hand it, and the refund deadline was priced without the hint
  a route can still take. An HTLC that outlives the deadline lets the client
  refund the lockup and then settle the payment, collecting both.

Nothing in the code can catch a wrong entry. The service cannot tell a fictional
channel from one it simply cannot see, so this page is the only control there is.

#### What is NOT evidence

None of these tell you a hint is unroutable, and the first two are actively
misleading:

- **A block height the chain has not reached.** A scid in a route hint may be an
  `option_scid_alias`, and BOLT #2 requires an unannounced channel's alias to be
  "a value not related to the real `short_channel_id`", requires the node to
  "always recognize the `alias` as a `short_channel_id` for incoming HTLCs", and
  permits it in BOLT 11 `r` fields — where, for an `option_scid_alias` channel,
  it is the ONLY thing permitted. An alias is not a confirmation height, so
  decoding one to a future block says nothing at all.
- **The scid looking synthetic** — a round number, a repeated word, a high
  block. LND allocates its aliases from block heights **16,000,000 to
  16,250,000** (`aliasmgr.IsAlias`), so a value in that range is evidence FOR a
  live private channel rather than against one. Other implementations pick from
  ranges of their own.
- **`lncli getchaninfo` answering "edge not found"**, on one node or on ten.
  Private channels are never gossiped (BOLT #7), so their scids are absent from
  every public graph by design. Absence from gossip is what a private channel
  looks like.
- **A large CLTV.** Long private routes are real — a deep JIT channel, an LSP
  path. Refusing them by size is the CLTV threshold this knob was chosen over.

#### What IS evidence

Authoritative confirmation, from someone in a position to know, that the hint
does not name a channel that can route:

- the **wallet vendor** whose invoices carry it, confirming the hint is a
  placeholder or a misconfiguration;
- the **node operator** named by the hint's own pubkey, confirming no such
  channel exists;
- the **recipient**, for a counterparty you can reach directly.

Record which one you got and when, next to the entry. An entry added on
inference is the unsafe case, and inference is what every discarded criterion
above amounts to.

If you cannot get that confirmation, the invoice stays refused. That is the
supported outcome, and there are two better answers than guessing: run LND,
which enforces `max_timeout_height` and so declines the bad route rather than
taking it, or get the rail to cap the route it picks.

#### The procedure

1. **Read the hints**, to see which scid the CLTV is attached to:

   ```
   node scripts/decode-invoice.mjs lnbc21u1p...
   ...
     hop 0: cltv=40000 base=0 ppm=0 scid=f42400f424000001 (block 16000000, tx 16000000, out 1) [LND scid-alias range]
   ```

   The script decodes each scid, flags the alias range, and prints the caveat
   above beneath the hints. The numbers locate the hint and give you something to
   ask about in step 2 — they are not themselves an argument.

2. **Get authoritative confirmation**, per the section above. The hint's first
   hop carries a node pubkey; that node, or the wallet vendor whose invoice it
   is, is who can answer.

3. **Add it to `rails.lightning.sendHintScidDenylist` and restart.** The list
   is read once at startup:

   ```
   "sendHintScidDenylist": ["<confirmed scid>", "<another confirmed scid>"]
   ```

   Entries are 16 lowercase hex characters; anything else refuses to boot rather
   than silently matching nothing.

4. **Check the log.** Every quote whose hints were filtered says so:

   ```
   quote <payment hash>: dropped 1 denylisted route hint(s) (scid <scid>, 40000 blocks); pricing the worst surviving hint at 40 blocks
   ```

   No line means nothing was dropped — the scid you added is not the one on this
   invoice. The current list is also shown read-only in the admin console.

The list is static, so a newly-observed scid is refused until it is confirmed,
added, and the service restarted. If offenders turn out to rotate, this knob's
premise (a small, stable, CONFIRMABLE set) is wrong and the fix is a route-CLTV
cap from the rail, not a longer list.

### When a send is refused `uncapped_route_deadline_too_short`

The pay-time twin of the `worst-hint rule` row above, and it means the rail
changed under a row that was already quoted. `refundLocktime` is stored on the
row at quote time; `enforcesRouteCltv` is read from whichever backend is running
when the payment goes out, and nothing on the row records which one quoted it
(`payment_backend` is written alongside a payment id, so it exists only after a
payment). A `funded` row has no staleness bound either — the funding deadline is
checked in `quoted`, not after.

So an `rails.lightning.backend` change from a rail that enforces a route-CLTV cap to one that
does not inherits rows whose deadlines were sized off the BEST route hint,
because the old rail could decline the worst and the new one declines nothing.
The gate refuses those rows rather than paying them.

What to check, in order:

1. **Did `rails.lightning.backend` change recently?** That is the cause, and it clears on its
   own once the rows quoted under the old rail have drained or timed out. Moving
   back to `lnd` until they have is the only way to pay them.
2. **If not, look for a stalled worker.** On a rail that cannot cap, the quoted
   deadline already reserves the whole funding window, so without a rail change
   this fires only when a row was PAID more than `rails.lightning.lockupTimeoutSeconds` after
   it was quoted — which the ordinary sweep cannot do, since a tick carries a row
   from `funded` through payment in one pass. The reachable path is crash
   recovery, where the gap between quoting and paying is unbounded.

What it never does is eat the claim margin. `REFUND_SAFETY_MARGIN` is the time an
observe-and-claim needs after the preimage arrives, against a deadline maturing
on median-time-past; the gate holds it whole and refuses instead of spending it,
which is why the boundary is the funding window and not the margin.

A row that reaches it from `paying` lands in **`stuck`**, not `refused` — the
crash-recovery path re-submits without re-asking any pay-time gate, so the gate
is asked before every submission too (`planPayment`), and a row leaving an exposed state needs a human
rather than the refund sweep. Settle it the usual way — `read-payment` first,
plus whatever HTLC lookup the rail in use provides, since that half is
backend-specific and lives with the backend — before refunding or claiming.
From `funded` it lands in `refused` and refunds on its own.

Never "fix" it by widening the deadline after the fact. The refusal is the gate
holding: on a rail that cannot cap the route, an HTLC longer than the stored
deadline is the double-collect window, and the swap refunds cleanly instead.

## The receive corridor's recourse window, and when it refuses everything

`lightning:BTC->arkade:BTC` will not fund a swap unless the solver's OWN
unilateral recourse opens before the htlc's deadline `E`. The reason is an arkd
outage: with the server unreachable the collaborative paths are all gone, and
the only live paths are the CSV leaves. The trader's `unilateralClaim` opens
before the solver's `unilateralRefundWithoutReceiver` — that ordering is
mandatory and must not be "fixed", since a funder whose refund opened first
could take the money from a claimant holding the preimage. So if `E` passes
first, a trader can let the htlc fail back to the payer at no cost and only
then claim the Arkade payout, taking both sides.

Two things follow that an operator will meet in the wild.

**`E` is chosen at quote time, not hoped for.** The invoice's final CLTV delta
is the one part of the deadline that is ours, so the quote asks for a delta
large enough to clear every bound funding will later check — the settle window,
the committed Arkade refund deadline, and the recourse above. On the regtest
ladder the binding bound is the refund deadline, not the recourse: 8100s, 54
blocks.

**Past roughly a 3.5-day exit delay the corridor cannot be served at all.** The
required delta scales with the operator's exit delay, and beyond 2016 blocks
(LND's default `max_cltv_expiry`) a stock payer will not route the invoice.
Every quote is then refused `recourse_window_unservable`. That is a property of
the deployment, not of the request: no retry helps, and the only remedies are a
shorter operator exit delay or a payer population that honours a longer delta.
A mainnet-scale delay of about a week needs 4044 blocks and is therefore out of
reach today.

### The recourse window on mainnet

The paragraph above describes a wall, and mainnet is behind it. arkd reports
`unilateralExitDelay=605184` (7 days, already a whole number of BIP68 units), so
the solver's solo leaf opens at 7.05 days and the corridor asks for **4074
blocks** of final CLTV against a 2016 ceiling. Every quote is refused
`recourse_window_unservable`, before the hold invoice is minted, for every
client — so this looks like a client bug and is not one.

Neither obvious lever helps. Raising `MAX_FINAL_CLTV_BLOCKS` moves nothing real:
4074 blocks is about **28 days of a payer's funds** at nominal block time, and no
routing node holds an htlc that long, so 2016 is reporting the wall rather than
being it. The server-independent exit does not help either — the solver can now
USE the leaf (`cli unilateral-exit`), but the 7-day CSV is unchanged.

There are two ways out, and they are different decisions.

**If arkd enforces less than it advertises, shorten the delay.** The advertised
value is what this service reads, and on mainnet it is not the minimum the server
checks scripts against. `rails.arkade.unilateralExitDelay: <seconds>` makes the solver
believe the real number, and **anything at or below 296448s (~3.43 days) serves
the corridor with every gate intact** — no risk accepted, gate (d) untouched. The
cliff is `maxServableExitDelay()`, derived from `MAX_FINAL_CLTV_BLOCKS` rather
than written down, and pinned from both sides by a test.

#### What mainnet actually reports

arkd's own dashboard lists four exit delays, and the field the SDK calls
`unilateralExitDelay` is **not** the one named "Unilateral exit":

| dashboard row          | seconds    | BIP68 units | required delta         |
| ---------------------- | ---------- | ----------- | ---------------------- |
| Unilateral exit        | **259584** | 507         | 1770 blocks — servable |
| Public unilateral exit | 605184     | 1182        | 4074 blocks — refused  |
| Checkpoint exit        | 605184     | 1182        | —                      |
| Boarding exit          | 7776256    | 15188       | —                      |

`info.unilateralExitDelay` reports **605184**, which is exactly the _Public_
unilateral exit. The delay our covenant leaves are actually checked against is
the plain "Unilateral exit", 259584s — 2.33x shorter, and the whole reason this
corridor looked unservable. Every row is a whole 512s unit, so these are exact
timelock parameters rather than rounded display values.

#### The value to set

```
rails.arkade.unilateralExitDelay: 260096
```

One BIP68 unit **above** the observed floor, and deliberately neither extreme:

| value  | units | delta       | left for route hops | margin over floor |
| ------ | ----- | ----------- | ------------------- | ----------------- |
| 259584 | 507   | 1770 blocks | 246 blocks          | none              |
| 260096 | 508   | 1774 blocks | 242 blocks          | one unit          |
| 296448 | 579   | 2016 blocks | none                | 10.2 h            |

- **Not the floor exactly.** 259584 is precise, not rounded, so it should be
  accepted — but a check written `>` rather than `>=` would reject it, and that
  failure strands money at spend. One unit costs four blocks and removes the
  question.
- **Not the cliff.** `MAX_FINAL_CLTV_BLOCKS` is LND's `max_cltv_expiry`, which
  bounds the WHOLE route's timelock rather than the final hop alone. A 2016-block
  final delta leaves nothing for the hops in front of it and simply will not
  route. What matters is the budget left over, and 242 blocks is a usable one.

The two failure modes are not symmetric, which is what places the value near the
bottom of the range without sitting on it: too low can strand funds in a script
arkd will not let us spend, while too high only means the invoice does not route
and the hold lapses with nothing at risk.

**One assumption remains open**: that arkd validates covenant CSV leaves against
"Unilateral exit" and not "Public unilateral exit". The naming fits — all three
of our leaves are "spend this vtxo alone after a delay" — and the advertised
field matching the _public_ row exactly is strong corroboration. It is still
inference from a dashboard rather than from arkd's validation code, so confirm
the server accepts the script with one 500-sat swap before pointing volume at it,
and remember the override moves the SEND corridors' scripts too. If a spend is
rejected, step up one unit at a time; there are 71 units of room below the cliff.

Be precise about what that swap proves, because it is less than it looks. A
collaborative claim or refund exercises script construction and the server's
willingness to co-sign a vtxo built at the override's delay — which is the thing
that would fail if the value is under arkd's real floor, so it IS the test worth
running. It does not exercise the CSV leaves themselves: those are reachable only
through a unilateral exit, which is operator-driven (`cli unilateral-exit <id>
--go`) and has never been driven to completion on any network. A green swap
therefore says the delay is accepted, not that the recourse it encodes has ever
been executed.

This is the better outcome by a distance, and it carries its own hazard, which
is not symmetric with the one it removes:

- **Too high is wasteful. Too low loses money.** The server accepts any script
  at or above its minimum, so an over-long delay costs only recourse latency. An
  under-short one writes a script the server **rejects at spend, not at
  funding** — `INVALID_VTXO_SCRIPT: exit delay is too short` arrives when there
  is already money in it.
- **It changes every covenant, on all three corridors**, not just Lightning
  receive. The send legs work on mainnet today; this moves their scripts too.
- **Nothing here can check it.** The value being overridden is the only thing
  the server tells us, so there is no truthful comparison available. It is an
  operator assertion, and the only validation is empirical — see above for what
  a small swap does and does not prove.
- **In-flight swaps are safe either way.** Each corridor snapshots its delays
  onto the row at quote time and reconstructs funded scripts from the snapshot,
  so changing this moves new swaps only.

On any other deployment, get the number from whoever runs the server rather than
from an approximation — the margin is thinner than it sounds. A 3.0-day delay
leaves 246 blocks of headroom, 3.4 days leaves 17, and 3.44 is over the cliff.

**Otherwise, accept the window.** `rails.lightning.receiveAcceptUnilateralGap: true` is the second way the corridor runs. It
drops gate (d) and nothing else: the binding bound falls back to the
collaborative refund deadline, 8100s or **54 blocks**, which routes without
comment. Gates (a)–(c) still refuse an expired invoice, an unarmed htlc, a
settle window too little to use, and a committed refund deadline past `E`.

What you accept, plainly: with the Arkade server **gone or censoring for longer
than its exit delay** AND `E` already passed, a trader can let the htlc fail back
to its payer at no cost and only then claim the Arkade payout unilaterally —
both sides, one preimage. It is bounded by `corridors["lightning:BTC->arkade:BTC"].maxSats` per swap
and `limits.maxExposedSats` in aggregate, which is why `bitcoin` refuses to accept the
window unless you have set the former by hand.

**That co-requirement is `bitcoin`-only.** `regtest`, `signet` and `mutinynet`
accept the window with no cap set, and the reason is that demanding the ceremony
where nothing is at risk only teaches people to perform it. The exposure on those
networks is still bounded — by whatever `corridors["lightning:BTC->arkade:BTC"].maxSats` or the network
profile's own limit already says — but nothing prompts you to choose the number.
Worth knowing before running a signet or mutinynet deployment against
real-value assets, where the default cap is the only thing standing behind the
window and nobody was asked to look at it.

This grew MORE expensive, not less. It used to be a trade rather than a hole
because the solver could not execute the reserved recourse at all, so the window
gate (d) reserves protected an action nothing could take — and a same-sized loss
on the other side was accepted for exactly the same missing work. Both halves
have changed: the exit exists now
(`packages/solver-arkade/src/arkade/unilateralExit.ts`), so what this flag waives
is a real recourse rather than a notional one. It is still not a window mainnet
can serve this corridor without, which is the trade — but the trade is now
against something the solver could otherwise do.

The honest summary is that this corridor trusts mainnet arkd not to censor for
as long as its exit delay. Prefer the shorter delay above where the real number
is known — it removes the exposure rather than accepting it — and turn this knob
back off once `rails.arkade.unilateralExitDelay` puts the deployment under the cliff.

Two more worth knowing before wiring a deployment:

- **A backend with no final-CLTV parameter on hold invoices cannot serve this
  corridor.** Without one, `createHoldInvoice` throws rather than mint an
  invoice whose `E` silently fails the bound. LND supports it via `cltv_delta`.
- **The recourse is executable, and unproven.**
  `packages/solver-arkade/src/arkade/unilateralExit.ts` spends the leaf through
  the SDK's `UnilateralExit`, driven by `cli unilateral-exit <id> --go`. It is
  operator-initiated by design — an exit costs the solver's own onchain fees and
  gives up the cheap collaborative path a transient outage would have restored —
  and NOTHING HAS DRIVEN ONE TO COMPLETION on any network, so the window it runs
  in is reasoned rather than measured.

## Self-payment refresh, and what it does to hold invoices

A client may quote `lightning:BTC->arkade:BTC` and then `arkade:BTC->lightning:BTC`
against the bolt11 it was just handed — refreshing Arkade funds through this
solver. The two swaps are recognised as a coupled pair and settled entirely on
Arkade; no Lightning payment happens, because one node cannot pay its own
invoice. Both Lightning corridors must be enabled or the flow is simply refused
as before.

Two operational consequences worth knowing before reading logs:

- **The hold invoice is CANCELLED, not settled**, the moment the coupling is
  recognised. That is deliberate: the bolt11 is ours, anyone can pay a bolt11,
  and a client could otherwise hand it to a third party — leaving us settling
  an htlc AND claiming their lockup off one preimage. A coupled swap therefore
  ends with a cancelled invoice and a `settled` receive row, which is success,
  not a failure to collect.
- **Under LND that cancel can land on an ARMED htlc.** The caller checks
  `getHoldState` first, but the check and the cancel are not atomic: a third
  party who pays in the gap has their htlc failed back immediately rather than
  at `E`. The window is one polling tick. A backend that exposes no cancel at
  all degrades to leaving the invoice to lapse instead. Neither case risks
  solver funds; both are worth recognising in a support conversation.

If the solver cannot read the withdrawal journal before funding a coupled
payout, it refuses that attempt. Once the send leg verifies the invoice is
unpaid and no payout could have been submitted, it can refund the client's
lockup. Restoring journal access does not restart the refused payout.

## Publishing the registry card

Clients discover this solver through
[arkade-os/solver-registry](https://github.com/arkade-os/solver-registry) —
a per-network directory of signed solver cards. The card for THIS deployment
comes from the deployment itself, so the listing can never drift from the
enforced config:

```
cli card <name> > <registry-checkout>/solvers/<network>/<name>.json
```

The card advertises one corridor market (`BTC/lightning:BTC`, quote side
bounded by the live limits: the network profile's minimum
(`packages/solver-core/src/core/networks.ts`, not configurable) and the `limits.maxSwapSats` cap),
lists all active relays (`relay.url` and `relay.urls`, plus any
`relay.cardRelays`) as the RFQ
rendezvous, and is BIP340-signed by the wallet identity — the same x-only key
clients already address relay traffic to, which the registry requires for
corridor cards.
Open the file as a PR against the registry; its CI re-validates everything,
including the signature. Regenerate and re-PR after any limits, relay, or
key change — the old card keeps quoting stale bounds until replaced.
(Generated here rather than by `solverd` because its card RPC predates
corridors: arkade-os/solver-registry#13.)

The `relay` command also publishes this same card to its relay as kind 38859
(`relay.adPublish`, `name` required). Once wallets read cards from
relays, the registry needs only a pointer — `cli card <name> --pointer`, the
card without its markets — filed once; the markets then stay current on the
relay. Until those wallets are out, keep the full card in the registry: older
wallets read only that.

Wallets drop a relay card more than two hours old. `auto` keeps it fresh on
its own; `manual` re-sends only a card the operator published since the
process started, so after any restart, publish again from the console
(**Post now**) within two hours or the solver drops out of discovery.

Markets with separate directional feeds publish as complementary one-sided
rows, because each card row carries one `price_feed`. A credential-bearing or
otherwise unpublishable feed omits that row. In `auto` mode, the solver
withdraws the relay card when nothing remains publishable. In `manual` mode,
click **Post now** to rebuild the card and submit the withdrawal.

The market editor shows minimum and maximum payouts in the asset the client
receives for each direction. **Show directional feeds** reveals that direction's
URL and JSON path. Leave the shared feed blank when each served direction has
its own URL. A directional JSON path without its own URL uses the shared URL.

Public selectors such as `symbol` and numeric `price`, `bid`, or `ask` values
are publishable by default. The card treats other unrecognized query parameters
as potential credentials. To declare an exact URL with those parameters public,
set its public flag in the JSON configuration.

```json
{
  "feedUrl": "https://feed.example/price?venue=retail&format=json",
  "pricePath": "/price",
  "feedPublic": true
}
```

In a config-seeded market, `feedPublic` declares the shared URL. Use
`sellBaseFeedPublic` or `buyBaseFeedPublic` with its corresponding directional
URL. A path-only override uses the shared URL's declaration. For an ERC-20 feed
set `priceFeedPublic` on the asset. A public declaration permits custom query
names only. If a path segment resembles a credential, the diagnostic counts
nonempty segments from one and omits the value. Use a public endpoint without
that segment, even if the value is a resource ID.
After a market change, verify the relay listing separately. Update or remove
the full solver-registry card for clients that read that copy.

A feed that relies on a DNS alias resolving to a private address now fails the
guarded price read. Check those feeds before upgrading.

Before rolling back, set a valid shared `feedUrl` and `pricePath` on every
market. Older binaries need them even for paused markets. Check that the shared
feed and configured fees produce the intended terms for both directions. Pause
any market whose shared feed cannot reproduce those terms. Use a config that
v0.8.0 accepts by removing the directional feed fields and public flags.
Rolling forward reactivates the overrides on disk. A public declaration applies
only if its saved URL matches the current feed URL.

Two gotchas:

- **Submit only after solver-registry PR #12 has merged** — that PR adds
  corridor-market support to the registry's schema and validator; the
  pre-corridor `main` rejects every corridor field this card carries.
- **Active relay URLs must be `wss://` to generate a card**, even where the
  service itself tolerates a plaintext `ws://` relay locally (regtest):
  the registry only accepts TLS relay URLs, so `cli card` refuses them
  up front rather than emitting a card CI would bounce.

## Why the stack needs those overrides

A bare `node regtest.mjs start` brings up a stack this service **cannot use at
all**. Four separate floors have to be cleared at once, and three of them fail
late and confusingly rather than at startup, so they are easy to rediscover the
hard way. The numbers below are the smallest legal values, not arbitrary ones.

- **Everything must be denominated in SECONDS, not blocks.** Upstream flipped
  the stack's defaults to block counts. `deriveUnilateralDelays`
  (`packages/solver-core/src/core/timelocks.ts:63`) hard-rejects anything below
  `SEQUENCE_GRANULARITY_SECONDS` (512) as "a block count, not seconds", so the
  service dies at wallet construction — before any swap runs.
- **`ARKD_CHECKPOINT_EXIT_DELAY=1536`.** It must be seconds and a multiple of
  512 (BIP68 counts seconds in 512-second units). The SDK's checkpoint floor is
  512s on every network (`assertValidServerUnrollScript`, since
  arkade-os/ts-sdk#1121), so this is no longer the bound it was. 1536 stays as
  the stack's value.
- **`ARKD_VTXO_TREE_EXPIRY=6144.`** There is a SECOND, independent floor —
  `REGTEST_MIN_BATCH_EXPIRY_SECONDS = 6000` (SDK `defaultBatchExpiryPolicy`) —
  and it is checked at **settle**, not at startup. A smaller value (1024, say)
  therefore brings the stack up perfectly happily and only fails once funds are
  actually settled. Non-regtest equivalent: `DEFAULT_MIN_BATCH_EXPIRY_SECONDS =
86400`.

Three more things that cost time if forgotten:

- **The e2e suite uses a DIFFERENT wallet from the `cli` walkthroughs.** It
  defaults to `E2E_ENV_FILE=.env.regtest.lnd`, whose `WALLET_DB_PATH` is
  `.data/ark-regtest-lnd.sqlite` — not `.env.regtest`'s. Funding one does not
  fund the other.
- **A stack rebuild regenerates lnd-peer's TLS cert and macaroon.** The
  repo-root copies must be re-extracted with the two `docker cp` lines in the
  LND walkthrough below, or the onchain corridor fails in `beforeAll` with
  `14 UNAVAILABLE ... self-signed certificate in certificate chain`.
- **Settle the Arkade wallet before `pnpm test:e2e`.** Unsettled
  (`preconfirmed`) balance makes the per-fork startup balance check racy: it can
  read 0 spendable and fail an unrelated corridor with
  `VTXO_ALREADY_REGISTERED` or "needs 5000". `scripts/regtest-settle.mjs`
  settles without re-funding.
- **The EVM e2e files need two things arkade-regtest does not provide:** an
  anvil container and a flat price feed on `:8088`. Both are started (and the
  container removed) by `node scripts/e2e-stack.mjs`; without them the EVM
  files skip rather than fail, which is why a missing feed can look like
  "e2e passes" on a machine that never ran them.
- **`assetOffer.e2e.test.ts` and `assetRfqCorridor.e2e.test.ts` need an asset
  the wallet already holds**, and unlike the EVM files they FAIL rather than
  skip — `this wallet holds no asset; mint one`. They are the only suites that
  exercise `fulfillOffer` for real — the packet route and the RFQ route to the
  same settlement — so leaving either red leaves that path half covered.
  `scripts/regtest-mint-asset.mjs` issues one. Settle afterwards: straight
  after issuance the balance shows no asset AND fewer sats, which reads as a
  burn and is one wallet mid-restructure — the settle brings back both.

## Replicating end to end on regtest

Everything above runs against [arkade-regtest](https://github.com/arklabsHQ/arkade-regtest)
with NO Lightning network: `rails.lightning.backend: "fake"` swaps the Lightning vendor for a
file-backed fake that FORGES its own BOLT11 invoices (real, decodable, with
preimages it chose) and "pays" them by revealing the preimage. Everything
Arkade-side — funding, the covenant script, the claim co-signed by arkd, the
refund co-signed by the emulator — is real.

```bash
# 1. the stack (arkd :7070, emulator :7073, bitcoin, miner, esplora :3000)
#    NOTE the environment overrides — a bare `node regtest.mjs start` produces a
#    stack this service cannot use at all. See "Why the stack needs those
#    overrides" below before changing any of these numbers.
git clone https://github.com/arklabsHQ/arkade-regtest && cd arkade-regtest
ARKD_VTXO_TREE_EXPIRY=6144 ARKD_UNILATERAL_EXIT_DELAY=512 \
ARKD_PUBLIC_UNILATERAL_EXIT_DELAY=512 ARKD_BOARDING_EXIT_DELAY=2048 \
ARKD_CHECKPOINT_EXIT_DELAY=1536 \
node regtest.mjs start --clean --profile emulator

# 2. this repo
cp .env.regtest.example .env.regtest       # fill WALLET_MNEMONIC with any bip39 phrase
pnpm install && pnpm build

# 3. fund the provider's Arkade wallet (boarding -> faucet -> settle)
node --experimental-eventsource --env-file=.env.regtest scripts/regtest-fund.mjs ../arkade-regtest

# 4. full send E2E: forged invoice -> quote -> fund own derivation -> claim
#    The CLI reads a config document, made once from the env file (step 6's relay settings included).
RELAY_PROTOCOL=dev RELAY_URL=ws://localhost:7447 node --experimental-eventsource --env-file=.env.regtest \
  packages/solver-app/dist/cli.js config-from-env > solver.regtest.json
cli() { SOLVER_CONFIG=solver.regtest.json node --experimental-eventsource packages/solver-app/dist/cli.js "$@"; }
cli invoice 1000 | tail -1 | xargs -I{} sh -c 'cli send "{}"'

# 5. covenant refund E2E against the local emulator
cli test-refund 1000

# 6. the purely-outbound flow over the mock relay
node scripts/mock-relay.mjs &                                # dev broker, :7447
cli relay &                                                  # provider, no ports (mock relay speaks the dev framing)
node scripts/relay-client.mjs <providerPubkey> <bolt11> <refundAddress>
```

Notes from a real run of the above (all four legs green):

- The stack's bitcoind may need its wallet loaded after a restart:
  `docker exec bitcoin bitcoin-cli -regtest -rpcuser=admin1 -rpcpassword=123 loadwallet default`.
- The SDK wallet reads the chain through esplora at `http://localhost:3000/api`
  (the stack's mempool web proxy). If `settle` reports "No inputs", the indexer
  is a block behind the faucet — re-run the fund script.
- `test-refund` matures immediately on regtest: fresh blocks carry fresh
  timestamps, so the 3h-past locktime is already behind the tip's blocktime.
- The fake backend refuses invoices it did not forge (terminal 'failed'), so
  the failure path is exercised too — feed it any real-world bcrt invoice.

## Replicating end to end on regtest, with a real Lightning backend (LND)

The `rails.lightning.backend: "fake"` walkthrough above never sends a real Lightning payment
— it forges and self-settles invoices, so it needs no Lightning node at all and
never touches arkade-regtest's own LND nodes.

`rails.lightning.backend: "lnd"` removes that limitation: arkade-regtest's `lightning` profile
brings up its own `lnd-peer` node, already funded on-chain and channeled to
a second counterparty `lnd` node by the stack's own setup (`lib/setup/lightning.mjs`
funds it, opens the channel, mines confirmations, and balances it — nothing
extra is needed from this repo). Point this service's LND backend at
`lnd-peer`, and `cli send` moves a real HTLC across that channel.

```bash
# 1. the stack, including the lightning profile
#    Same overrides as the fake walkthrough — see "Why the stack needs those
#    overrides". A bare `start` brings up a stack this service cannot use.
git clone https://github.com/arklabsHQ/arkade-regtest && cd arkade-regtest
ARKD_VTXO_TREE_EXPIRY=6144 ARKD_UNILATERAL_EXIT_DELAY=512 \
ARKD_PUBLIC_UNILATERAL_EXIT_DELAY=512 ARKD_BOARDING_EXIT_DELAY=2048 \
ARKD_CHECKPOINT_EXIT_DELAY=1536 \
node regtest.mjs start --clean --profile emulator,lightning

# 2. extract lnd-peer's TLS cert and macaroon
docker cp lnd-peer:/root/.lnd/tls.cert ../intent-solver/boltz-lnd-tls.cert
docker cp lnd-peer:/root/.lnd/data/chain/bitcoin/regtest/admin.macaroon ../intent-solver/boltz-lnd-admin.macaroon

# 3. this repo
cd ../intent-solver
cp .env.regtest.lnd.example .env.regtest.lnd    # fill WALLET_MNEMONIC with any bip39 phrase
pnpm install && pnpm build

# 4. fund the provider's Arkade wallet (boarding -> faucet -> settle), same as the fake walkthrough
node --experimental-eventsource --env-file=.env.regtest.lnd scripts/regtest-fund.mjs ../arkade-regtest

# 5. sanity-check the LND connection (the CLI reads a config document, made once from the env file)
node --experimental-eventsource --env-file=.env.regtest.lnd packages/solver-app/dist/cli.js config-from-env > solver.regtest-lnd.json
cli() { SOLVER_CONFIG=solver.regtest-lnd.json node --experimental-eventsource packages/solver-app/dist/cli.js "$@"; }
cli balances

# 6. full send E2E: a REAL invoice from the counterparty lnd -> quote -> fund own derivation -> pay over the lnd-peer<->lnd channel -> claim
cd ../arkade-regtest
INVOICE=$(node regtest.mjs create-invoice --secondary)
cd ../intent-solver
cli send "$INVOICE"
```

`cli send` prints a `terminal:` line with the swap's final row; a successful
run shows `"state":"claimed"` and exits 0 (exit code 2 means it did not
reach `claimed` — the same convention the fake-backend walkthrough uses).

## Replicating end to end on regtest, onchain leg (`arkade:BTC->onchain:BTC`)

Reuses the SAME LND setup as the section above — `OnchainSendBackend`
selection follows `rails.lightning.backend` exactly (no separate onchain config knob), so
pointing this service at `lnd-peer` already gives it a real onchain wallet
(`sendToChainAddress`, `getChainTransactions`, `broadcastChainTransaction` —
`packages/solver-rails-lnd/src/onchain/lnd/adapter.ts`) with no additional setup beyond steps 1-5 above.

```bash
# steps 1-5 as above (stack + lightning profile, cert/macaroon extraction, fund
# the Arkade wallet, sanity-check the LND connection)

# 6. full onchain-send E2E, both roles in one process (packages/solver-app/src/cli.ts's
#    send-onchain command): quote -> fund the Arkade lockup from our own
#    wallet -> observe the solver fund the onchain HTLC via lnd-peer's
#    onchain wallet -> sign and broadcast the CLIENT's claim transaction with
#    an ephemeral keypair generated for the self-test -> drive to claimed.
cli send-onchain 50000
```

`cli send-onchain` prints the same `terminal:` convention as `cli send` — a
successful run shows `"state":"claimed"` and exits 0. Unlike the Lightning
leg, this self-test exercises client-side logic too (script derivation,
address verification, claim-transaction signing) that in a real integration
lives in a SEPARATE client package (`arkade-os/ts-sdk`'s `@arkade-os/swap`,
`onchainHtlcScript`/`buildHtlcClaim`) — this CLI command is a reference
implementation of that logic for reproducibility, not this service's own
operational code path; the solver's own responsibility ends at funding the
onchain HTLC and observing the claim, exactly as `packages/solver-corridors/src/send/onchainOrchestrator.ts`
implements it.

**Status**: the MONEY PATH is now proven end to end against a live
`arkade-regtest` + `boltz-lnd` stack — quote, Arkade lockup funding, the
solver's onchain HTLC funding, the client's claim broadcast, the solver
reading `P` back out of that claim witness, and the Arkade-side claim — by
`test/e2e/sendOnchain.e2e.test.ts` (see "Corridor e2e suite" below). That
test drives the same `OnchainSendSwapService` this command drives.

What is still unrun is `cli send-onchain` ITSELF: the e2e builds the client's
claim transaction through `packages/solver-rails/src/onchain/claim.ts`, whereas this command
assembles that one transaction inline. Every other step is shared code that
has now run for real, so the residual risk is confined to that inline
assembly.

### Exercising the solver's own refund-on-timeout

Same stack, no new infrastructure. `whenAwaitingClaim`
(`packages/solver-corridors/src/send/onchainOrchestrator.ts`) refunds the solver's own onchain HTLC
once `htlc_locktime` passes with no client claim — to trigger it manually:
run `cli send-onchain` far enough to reach `awaiting_claim` but skip (or
kill before) the self-test's own claim step, then mine blocks past
`htlc_locktime` (`regtest-fund.mjs`-style block generation against the
local `bitcoind`) and run `cli drive <id>` — the row should move
`awaiting_claim -> refunding_onchain -> refunded`, with `onchainRefundTxid`
set. Signing goes through the same `ArkadeContext.identity` the Arkade-side
claim/refund paths already use — no separate key material to provision.

## Corridor e2e suite (`test/e2e`)

The walkthroughs above, as code, for all three corridors. Same stack, same env
files, but asserting on the swap ROW rather than on grepped stdout — and
covering the RECEIVE corridor, which has no CLI command and no RFQ
ingress routing to shell out to. For it the test constructs
`ReceiveSwapService` against real adapters and
drives `quote`/`tick` directly, which is what `packages/solver-app/src/cli.ts`'s self-tests do
internally anyway.

```bash
# steps 1-5 of the LND walkthrough above (stack + lightning profile, cert/macaroon
# extraction, fund AND SETTLE the Arkade wallet), then:
pnpm test:e2e --exclude '**/asset*.e2e.test.ts'
```

Every `asset*.e2e.test.ts` needs an asset this stack never mints — in
`assetRfqCarrierConflict.e2e.test.ts` the setup says so and stops — so the
command above leaves them all out. Run those as the `asset` group of
`.github/e2e-groups.json`, which mints `ARFQ` and brings arkade-regtest's Nostr
relay up for the two-party RFQ.

`assetRfqTaxi.e2e.test.ts` needs a funded Taxi besides, so it has a `taxi` group
to itself. To run it, stand that group up as `.github/workflows/e2e.yml` does:
build `arkade-taxi:regtest` from its `taxiRef`; start arkade-regtest at its
`regtestRef` with `--env .env.taxi`, `ARKD_SESSION_DURATION=10` and profiles
`emulator,nostr,taxi`; `pnpm build`, because both scripts below import
`packages/solver-app/dist/config.js` and the test spawns
`packages/solver-app/dist/cli.js`; then mint with
`scripts/regtest-mint-asset.mjs 1000000 ARFQ`, then `scripts/regtest-settle.mjs`.
Then run `pnpm test:e2e assetRfqTaxi`. Use a fresh regtest profile. Its free
wildcard fare allows receiver recycling. The test leaves existing Taxi policies untouched.
`TAXI_URL` and `TAXI_ADMIN_URL` default to `http://localhost:8080` and `:8081`.

`pnpm test` is `vitest run --exclude test/e2e`, so the unit suite is unaffected
by anything here. `.github/workflows/e2e.yml` stands its own arkade-regtest stack
up, provisions a throwaway Arkade wallet and runs every file — on every PR, on
each push to `main`, on a `workflow_dispatch`, and on the nightly schedule.
**Running is not blocking**: whether a red leg can stop a merge is a
branch-protection setting on the repository, not something the workflow decides.
Locally, `pnpm test:e2e` is meant to be typed deliberately by someone who has
just brought a stack up.

**One job per GROUP**, listed in `.github/e2e-groups.json`. A group is the set of
corridors that can share one stack configuration, and the splits are forced by
that stack rather than chosen for speed: the `asset` and `taxi` groups mint assets,
because an asset coin changes what every later sats-only selection can spend.
The Lightning and onchain legs use the `lightning` profile to fund `lnd-peer` and open its channel.
`test/ci/e2eGroups.test.ts` — inside the unit suite, which IS a merge gate —
fails if any `test/e2e/*.e2e.test.ts` is in no group or in two, so a new corridor
cannot quietly run nowhere. After each leg, `scripts/e2e-report.mjs` prints the
per-file durations and fails on a skipped test or a file that never ran: vitest
exits 0 for both.

| File                           | Corridor                    | Needs                        |
| ------------------------------ | --------------------------- | ---------------------------- |
| `sendLightning.e2e.test.ts`    | `arkade:BTC->lightning:BTC` | arkd, emulator               |
| `sendOnchain.e2e.test.ts`      | `arkade:BTC->onchain:BTC`   | arkd, emulator, LND, esplora |
| `receiveLightning.e2e.test.ts` | `lightning:BTC->arkade:BTC` | arkd, emulator               |

The Lightning receive tests use the client's collaborative claim leaf. The
solver observes the claim witness to settle the held payment.

- **Environment** comes from `E2E_ENV_FILE` (default `.env.regtest.lnd`, the
  superset carrying both the Arkade wallet and the LND credentials), loaded by
  `test/e2e/support/preflight.ts` so `pnpm test:e2e` stays one command.
  Anything already exported wins, so a one-off override still works.
  `ESPLORA_URL` defaults to `http://localhost:3000/api`.
- **A missing dependency FAILS, it never skips.** A suite that runs this rarely
  and skips quietly is a suite that rots into one that cannot pass at all. The
  preflight probes every dependency and prints the whole stack as a table,
  marking which one the corridor actually needed. An unfunded Arkade wallet
  fails the same way, with the `regtest-fund.mjs` line to fix it — worth
  knowing that a regtest wallet drifts into `recoverable` (NOT spendable) on
  its own, which reads as a healthy non-zero balance until a send fails.
- **The Lightning corridors use the file-backed fake backend**, both
  directions, because each needs the COUNTERPARTY driven from inside the test —
  an invoice we can actually pay (send), and an incoming HTLC armed against a
  client-chosen hash (receive, `FakeLightningBackend.armHold`) — and
  arkade-regtest exposes no scriptable Lightning payer to this repo. The
  onchain corridors use the REAL LND wallet, because there the counterparty's
  action (funding an address, broadcasting a claim) is scriptable from here.
  Everything Arkade-side is real in all three.
- **Swap stores go to a temp directory**, never the configured `SWAP_DB_PATH`,
  so a run leaves no rows in an operator's own database. The Arkade wallet
  database (`WALLET_DB_PATH`) is used as configured — it is the wallet.
- **Lightning receive verifies preimage recovery** (`findClaimPreimage`) from
  a real claim witness. This depends on Arkade's `ConditionWitness` PSBT field
  surviving a `toPSBT()`/`fromPSBT()` round trip at the pinned SDK version.

### Upgrading Lightning receive

Remove `rails.arkade.covclaimdUrl` from the solver's JSON config before upgrading.
It is now an unknown key. Remove `COVCLAIMD_URL` from old environment files.

For offline receive, direct a Lightning receive RFQ with `profile.claim_packet`
to the solver. The client seals the packet to its chosen claim service, which
reads it from the Arkade funding transaction. The solver keeps watching the
lockup for a claim and settles the hold when it sees a valid preimage.
The solver's regtest suite verifies packet transport and collaborative
settlement. Non-interactive claim execution depends on the chosen service.

A new RFQ carrying bare ciphertext or a malformed packet is refused before
an invoice is issued. Send a framed claim packet or omit `profile.claim_packet`
and use a collaborative claim. A `unified-htlc-v1` receive takes no
`profile.claim_packet` at all: one is refused as `invalid_claim_packet`.

If a lockup was already funded without the packet extension, upgrading cannot
add a packet to that transaction. A service that already received a reveal
can still claim. Otherwise the client should claim with its preimage and
receiver key before the refund deadline. An unclaimed lockup follows the
existing refund path at the deadline.

### What has actually been run

Green against a live `arkade-regtest` + `boltz-lnd` stack on 2026-08-07:

- `sendLightning` — full corridor.
- `sendOnchain` — full corridor.
- `receiveLightning` — BOTH tests: the happy path (the client claims, the
  solver reads `P` back out of that real claim witness) and the refund path
  (the solver's own capital back through the emulator-co-signed covenant).
  The happy path is what finally proves the `ConditionWitness`
  `toPSBT()`/`fromPSBT()` round trip against a live Arkade node.

Three things worth knowing before a run:

- **Settle first.** A run leaves part of the balance `preconfirmed`, and the
  next run's per-fork startup balance check then races it — reading 0 spendable
  and failing a corridor that has nothing wrong with it (seen as
  `VTXO_ALREADY_REGISTERED`, or "Arkade wallet has 0 spendable sats"). Settling
  first makes the suite reproducible:

  ```bash
  node --experimental-eventsource --env-file=.env.regtest.lnd scripts/regtest-settle.mjs
  pnpm test:e2e
  ```

  `regtest-settle.mjs` only settles — use `regtest-fund.mjs` when the wallet
  actually needs topping up.

- **`regtest-settle.mjs` run straight after `regtest-fund.mjs` can hang.** The
  fund settles and mines ONE block. If the commitment tx had not reached the
  mempool by then it stays unconfirmed, and until it confirms the wallet's
  boarding view keeps offering the input that settle already spent — so the next
  `regtest-settle.mjs` counts it and calls `settle()` on an outpoint that no
  longer exists. That call does not come back, so it is bounded: after
  `REGTEST_SETTLE_TIMEOUT_MS` (default 120000) the script gives up and prints
  `settle skipped:` followed by the double count it found. The tell is the
  balance it prints: `boarding.confirmed: 5000000` beside `settled: 4950000` off
  a single 5000000 faucet is one deposit counted twice, not two deposits — and
  the sats are safe, they are the ones already in `settled`. Mine, then settle:

  ```bash
  node ../arkade-regtest/regtest.mjs mine 2
  ```

  Observed twice in CI, where `AUTOMINE_INTERVAL=600` holds the window open for
  ten minutes. NOT reproduced by hand against a local stack, and the
  walkthroughs above use this exact ordering — so treat it as a hazard to
  recognise from the symptom, not as a step that always bites.

- **The Arkade wallet drifts unspendable.** vtxos age out of `available` into
  `recoverable`, which still reads as a healthy non-zero total. Settle it back —
  `regtest-settle.mjs` recovers what is already there, and is what you want
  unless the wallet is genuinely empty:

  ```bash
  node --experimental-eventsource --env-file=.env.regtest.lnd scripts/regtest-settle.mjs
  ```

  Reaching for `regtest-fund.mjs` here tops the wallet up with fresh sats while
  the existing balance stays stranded, which papers over the state instead of
  clearing it. Observed on a stack idle overnight: `available: 0 /
recoverable: 235696`, settled back to `available: 233338` (the 2358-sat
  difference is the operator's 1% intent fee).

- **…but recovery can fail outright, and then re-funding is the only move.**
  Observed 2026-09-03 against arkd `v0.9.16` with `@arkade-os/sdk` 0.4.67, on
  two independent wallets — one holding an Arkade asset, one not, so the asset
  is not implicated:

  ```
  balance before: available: 0, recoverable: 95000
  settle skipped: INTERNAL_ERROR (0): missing forfeit transactions
  balance after:  available: 0, recoverable: 95000
  ```

  `regtest-settle.mjs` reports the skip and exits 0, so a script that only
  checks the exit code reads this as success. Check the `balance after` line,
  not the status. Both wallets had been funded roughly three hours earlier,
  comfortably past this stack's `ARKD_VTXO_TREE_EXPIRY`.

  When this happens the advice above inverts: a fresh mnemonic funded from
  scratch is the way through, and the stranded balance stays stranded. That is
  the trade the paragraph above warns against, and it is still the right one
  when the recovery path itself refuses — papering over a state you can clear
  is a mistake, papering over one you cannot is just continuing.

- **Renewal pays an intent fee.** arkade-regtest configures
  `ARK_OFFCHAIN_INPUT_FEE="amount * 0.01"` by default (`.env.defaults`), so every
  settlement costs 1% of each input, and this is operator policy rather than a
  regtest quirk. The SDK used to imply a zero fee here and have arkd reject the
  intent with `INTENT_INSUFFICIENT_FEE (31): got 0 min expected N`; that is fixed
  in `@arkade-os/sdk@0.4.70`, for `renewVtxos` and `recoverVtxos` both.
  `packages/solver-arkade/src/arkade/vtxoLifecycle.ts`'s `renewExpiringVtxos`
  still prices renewal itself, now for two other reasons — the reservation filter
  and the per-coin treadmill cap, neither of which `renewVtxos` can express. See
  that module's header.

## Load test (`test/perf`)

A hundred independent client wallets swapping through one solver, on all three
corridors at once, against the same regtest stack the e2e suite uses. Where the
corridor e2e tests answer "does this work", this answers "how fast, how many at
once, and where does the time actually go".

```bash
pnpm test:perf                                   # 40 ln-send / 40 ln-receive / 10 onchain
PERF_LN_SEND=2 PERF_LN_RECEIVE=2 \
  PERF_ONCHAIN_SEND=0 \
  pnpm test:perf                                 # a ~25s smoke run
PERF_CONCURRENCY=10 pnpm test:perf               # same workload, throttled
```

Every count, the amounts, the poll interval and the timeouts are env knobs; see
the constants at the top of `swapThroughput.perf.ts`. The fleet's wallets live
in `.benchdata/` and their mnemonics are derived from a fixed label, so a second
run reopens the same hundred wallets and tops up the difference rather than
stranding dust. The run sweeps the fleet back to the funder at the end.

### What it measured (2026-08-11, regtest, one machine)

100 swaps, **100 succeeded, 0 failed**, all launched at once: **209.1s wall**,
so **0.48 swaps/sec**, or **2091ms of wall clock per swap** sustained.

Per-swap LATENCY is a different number from that throughput, and the gap is the
whole result. The Lightning send corridor, against the same stack:

| phase             | n=4       | n=100       | factor   |
| ----------------- | --------- | ----------- | -------- |
| `quote`           | 57ms      | 930ms       | 16x      |
| `client_fund`     | 185ms     | 3294ms      | 18x      |
| `indexer_visible` | 20ms      | 3657ms      | **183x** |
| `solver_deliver`  | 530ms     | 6197ms      | 12x      |
| **TOTAL**         | **848ms** | **14032ms** | **17x**  |

Read that carefully before optimising anything:

- **Nothing failed and nothing was refused.** There is no admission ceiling at a
  hundred concurrent swaps; the stack queues rather than sheds. That is the
  robustness result, and it is the one worth keeping.
- **Sub-2s is already true of throughput and false of latency.** 2091ms of wall
  clock per swap at saturation is essentially the target; a single swap taking
  14s while 99 others are in flight is not the same claim, and quoting either
  number alone misleads.
- **The indexer number above is workload-specific, not a general result.**
  `indexer_visible` reaches 3657ms in the mixed hundred-swap run but stays at
  694ms with Lightning sends alone at concurrency 20 (sweep below). Its blowup
  belongs to the mixed workload — the onchain legs driving the chain — rather
  than to concurrency, and reading it as "the indexer is the bottleneck" would
  be reading one workload as a law.
- The receive corridors are dominated by `solver_arm_and_fund` (90.7s median at
  n=100) and the onchain legs by real chain confirmation. Those are batch-round
  and block waits, not request handling.

Medians and p95 come from real samples by nearest rank, so every figure above is
a value some swap actually took. Every `solver_*` figure carries up to one poll
interval (250ms default) of quantisation.

### Where 2s actually breaks

Same twenty Lightning sends at three concurrencies, so concurrency is the only
variable:

| concurrency | wall  | TOTAL median | `solver_deliver` | `indexer_visible` |
| ----------- | ----- | ------------ | ---------------- | ----------------- |
| 5           | 25.4s | 5340ms       | 1975ms           | 129ms             |
| 10          | 23.7s | 7856ms       | 5106ms           | 216ms             |
| 20          | 11.1s | 9664ms       | 7235ms           | 694ms             |

- **Sub-2s does not survive past a handful of swaps.** 848ms at four total
  swaps; 5340ms at twenty even throttled to five at a time. That is TOTAL
  VOLUME rather than concurrency alone — the fifth swap of twenty is slower
  than the fifth swap of four.
- **`solver_deliver` is what scales with concurrency**, 1975ms to 7235ms. That
  is the solver actually paying the invoice, and it is the number to attack if
  per-swap latency matters.
- **Wall clock improves as latency worsens** (25.4s to 11.1s): the throughput
  and latency trade, and the reason no single per-swap number answers "is it
  fast enough".

Read medians per row, not across: median(TOTAL) is not the sum of the phase
medians, because they come from different swaps.

## Block-typed timelocks (regtest)

An arkd configured with **block** delays makes this service write block-typed
covenant leaves. Nothing is set here to switch that on: the unit is read off the
`unilateralExitDelay` arkd advertises, the same value the ladder's length already
comes from. Below 512 it is a block count, at or above it seconds — the rule is
the SDK's own `toTimelock`, not ours.

Two reasons to want it, both regtest-only:

- **One arkd for both.** VHTLC chain swaps need a block-typed `vtxoTreeExpiry`.
  A seconds-only solver forces a second arkd beside it.
- **Timelocks that mature by mining.** `generatetoaddress` advances a block-typed
  CSV immediately. A seconds-typed one waits on median-time-past, which regtest
  does **not** fast-forward just because blocks were produced — mine a hundred
  blocks and a seconds timelock is exactly as unripe as before. To move those,
  use `setmocktime` and mine one block.

Boot says which mode it is in. A block-typed server is announced in the log, and
**refused outright on mainnet** — block-interval variance is far too wide to hold
a Lightning HTLC deadline against.

### Limits

|                     |                                                                                                                                                                                                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Longest base delay  | **503 blocks.** Not BIP68's ceiling: the ladder stacks 8 blocks of solo-refund headroom on top, and a top rung of 512 stops meaning blocks and starts meaning seconds — an ~85-minute window where ~3.5 days was meant. Boot refuses a base above this.          |
| Override unit       | `rails.arkade.unilateralExitDelay` must be expressed in the **server's** unit. Against a block-typed arkd, `4096` looks like "about an hour" and would be read as seconds; boot refuses it and names both values.                                                |
| Ladder consistency  | All three rungs must count one clock. A mixed ladder compiles and funds — it just inverts which recourse opens first, which is the ordering that lets a funder take money from a claimant holding the preimage. `CovenantSwapScript` refuses it at construction. |
| Deadline arithmetic | Unchanged, and still entirely in unix seconds. A block delay is converted at 600s/block (`NOMINAL_BLOCK_SECONDS`) wherever it meets a wall clock.                                                                                                                |

### Regtest recipe

```sh
# arkd with a block-typed unilateral exit delay, e.g. 20 blocks.
# Nothing to set on the solver — it reads the unit from /v1/info.

# mature a unilateral leaf:
bitcoin-cli -regtest generatetoaddress 30 "$(bitcoin-cli -regtest getnewaddress)"

# the client's refund is a block HEIGHT here too, so mine to it as well:
bitcoin-cli -regtest generatetoaddress 15 "$(bitcoin-cli -regtest getnewaddress)"
```

On regtest, the chain tip defaults to the Arkade SDK endpoint at
`http://localhost:3000/api`. If the solver runs in a container and the indexer
runs elsewhere, set `rails.onchain.esploraUrl` to a reachable URL.
`rails.onchain.chainTipEsploraUrl` overrides that URL for the height read alone.

### Which clock each deadline counts

| deadline                                                        | block-typed deployment                             | seconds-typed                |
| --------------------------------------------------------------- | -------------------------------------------------- | ---------------------------- |
| CSV ladder (`unilateralClaim`, `unilateralRefund`, solo refund) | blocks — `generatetoaddress`                       | seconds — `setmocktime`      |
| `refund_locktime` (client's refund opens)                       | block height — `generatetoaddress`                 | unix seconds — `setmocktime` |
| Invoice expiry, HTLC `E`, settle windows                        | **always unix seconds** — they belong to Lightning | same                         |

The third row is the one to remember: Lightning's deadlines are wall-clock
whatever arkd is configured with, so an end-to-end regtest run still needs the
clock to move. Mining alone matures the Arkade side of a swap and nothing else.

Internally every deadline is still REASONED about in seconds. A height is
projected from the tip at 600s/block wherever a duration is needed ("how much
claim window is left"), and compared against the tip directly wherever the
question is "has it opened" — which is the only one that must not drift from
what the chain will enforce.

No database migration is involved. Both encodings are self-describing, so a
`claim_delay` of `20` on disk unambiguously means twenty blocks and a row written
before this feature reads back exactly as it always did — the two shapes coexist
in one database.
