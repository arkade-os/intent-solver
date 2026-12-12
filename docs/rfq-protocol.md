# RFQ protocol v1 — quote negotiation for Arkade swaps

**Status: draft, v1.** Self-contained: everything an external team needs to
build a solver bot in any language is in this document. Where a rule is
implemented today, the reference implementation file is cited as ground truth;
where a profile is forward-looking, it is marked as such. Nostr event kind
numbers are **provisional** (see [Open questions](#12-open-questions)).

RFQ (request-for-quote) is the standard negotiation layer for **all** swap
corridors: Lightning, cross-chain, and arkade-to-arkade. The older idea of
discovering open offers on the arkd transaction stream (mempool-style, no
negotiation) is rescoped to **liquid spot pairs** only (e.g. BTC/USD) and is
out of scope for this spec — the Lightning legs use RFQ permanently.

---

## 1. Conventions

- **MUST / SHOULD / MAY** as in RFC 2119.
- **Client** — the party asking for a quote and (in HTLC-class swaps) funding
  the settlement contract. **Solver** — the party quoting and filling.
- All wire amounts are **integers in atomic units** of the named asset.
  Open discovery requires canonical decimal strings (§ 4.6). Directed `v: 1`
  retains its existing lossless JSON-number compatibility (§ 2.1).
  No floats or msats.
  - Earlier drafts of this spec required amounts to fit in `2^53 − 1` "for
    JSON interoperability", on the assumption that an asset would register
    decimals such that realistic amounts fit. That assumption does not hold:
    an ERC20's precision is fixed by its own contract, not by this registry,
    and at 18 decimals `2^53 − 1` is 0.009 tokens. The constraint was
    describing a limitation of the encoding, so the encoding changed.
- All payload timestamps are **unix seconds** (integers). Transport-level
  stamps (a Nostr event's `created_at`, the dev broker's `createdAtMs`) belong
  to the transport, not the protocol; never read protocol deadlines from them.
- Binary values are lowercase hex unless a field says otherwise. Public keys
  are 32-byte x-only, hex (64 chars).
- **Directed requests are strict**: a directed request containing unknown
  fields MUST be rejected with refusal reason `unsupported_payload`.
  Broadcasts are never refused at all (§ 4.6). **Responses are tolerant**:
  clients MUST ignore unknown fields in quotes, bids, refusals and statuses,
  so solvers can extend responses without a version bump.
- **Versions.** The envelope's `v` names the protocol version. The reference
  implementation uses `v: 1` for directed negotiation and open price discovery
  (§ 4.6). A directed `v: 1` pair may use CAIP-19 identifiers instead of the
  short form (§ 2.2), so clients move to them without a new version. The reserved
  directed `v: 2` draft makes one breaking change: amounts are strings only
  (§ 2.1). Open discovery already requires canonical atomic strings and
  directional CAIP-19 pairs under its `v: 1` envelope. Card schema versions
  are independent of RFQ envelope versions.
- **Contract versions** are a separate axis: which settlement contract a pair's
  quote derives to. A client MAY name the ones it can derive
  (`contract_versions`, § 4.1). A request that names none gets the pair's
  baseline contract, the one every client predating the field derives, so a
  solver rolling out a new contract version never hands it to a client that did not
  ask for it. Asset RFQ serves the negotiated directed versions and refuses a
  request that names none (§ 7.2.1). Open discovery carries no
  `contract_versions` field: a solver bids only where it serves a contract version
  for the route, and the directed negotiation that follows settles which one
  (§ 4.6).

## 2. Corridors, assets, pairs

This section describes the short form of directed `v: 1` identifiers. A
directed request may name its pair with CAIP-19 identifiers instead (§ 2.2).
Open discovery uses the directional CAIP-19 pair defined in § 4.6.

A **leg** is `<corridor>:<asset>`. A **pair** is directional:
`<from-leg>-><to-leg>`. Direction matters — `arkade:BTC->lightning:BTC` and
`lightning:BTC->arkade:BTC` are different pairs with different settlement
profiles.

Initial corridor registry:

| corridor    | meaning                                                                                                                            |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `arkade`    | the Arkade offchain corridor (canonical name — not "offchain", which becomes ambiguous the moment a second offchain system exists) |
| `lightning` | BOLT11 Lightning payments                                                                                                          |
| `onchain`   | Bitcoin L1                                                                                                                         |
| `ethereum`  | Ethereum L1                                                                                                                        |

Initial asset registry:

| asset   | id (canonical) | decimals | atomic unit |
| ------- | -------------- | -------- | ----------- |
| `BTC`   | `btc`          | 8        | sat         |
| `USDT`  | `usdt`         | 6        | micro-USDT  |
| `USDC`  | `usdc`         | 6        | micro-USDC  |
| `DePix` | `depix`        | 8        | —           |

`id` is the canonical asset identity — `btc` for bitcoin, and the serialized
Arkade AssetId in lowercase hex (68 chars, network-scoped) for every other
asset; the same identity rule the solver-registry uses
(`^(btc|[0-9a-f]{68})$`, `schema/card.schema.json`). The non-BTC ids in the
table above are protocol-local placeholders standing in for those AssetIds,
not registry-valid ids. It appears wherever this section says "asset id";
`asset` tickers appear in directed `v: 1` pair strings.

Those 68 characters are not opaque, and an implementation that treats them as
opaque will not be able to build a covenant over the asset. An Arkade AssetId
is always the **pair** `(genesis txid, group index)` — the transaction that
minted the asset, and the index of the asset group inside it — serialized as:

```
AssetId := { txid: bytes32, gidx: u16 LE }    # 34 bytes = 68 hex characters
```

Two properties are load-bearing for anyone implementing against this, and
neither is guessable from the character count:

- **`gidx` is little-endian**, per Arkade Assets' rule that multi-byte integer
  fields follow Bitcoin's convention. Reading it big-endian does not fail — it
  silently names a _different_ asset (group `1` becomes group `256`).
- **`txid` is a byte string, so the endianness rule above does not apply to
  it — but a script inspecting the asset must still REVERSE it.** The id's
  leading 64 characters are the genesis txid as the SDK reports it; the
  ArkadeScript introspection opcodes match against those 32 bytes **reversed**.
  Push them unreversed and `OP_INSPECTOUTASSETLOOKUP` reports the asset absent
  (`0 0`) — the covenant then fails with nothing in the error naming the cause.
  Verified on regtest against a real minted asset.

The pair form is also what the ArkadeScript asset-introspection opcodes consume
(`OP_INSPECTOUTASSETLOOKUP` takes `o asset_txid asset_gidx` as three separate
stack items), so a script binding an asset must split the id rather than push
it whole.

### 2.1 Amount encoding *(specified; NOT yet implemented — the solver ingress

still declares these fields as JSON numbers in `packages/solver-corridors/src/wire/payloads.ts` and its
three sibling schemas, and the ts-sdk client does the same in
`packages/swap/src/rfq.ts`. Both sides must change together; this section is
the contract they change against.)*

Every amount in this protocol — `amount`, `from_amount`, `to_amount`, and the
bounds a solver advertises — is **atomic units of one named asset**, encoded as
a **canonical decimal string**.

```json
"amount": "50000"
```

Canonical means: ASCII digits only, no sign, no decimal point, no exponent, no
leading zero unless the value is exactly `"0"`. Formally `^(0|[1-9][0-9]*)$`.
A receiver parses it as an arbitrary-precision integer.

**Why a string, and not a JSON number.** JSON numbers are IEEE-754 doubles in
every mainstream parser, so they are exact only to 2^53 − 1 ≈ 9.007e15. For an
18-decimal asset that ceiling is **0.009 tokens**: a quote for one whole USDT
would be rounded by `JSON.parse` before any validator in either implementation
could see it, and neither side could detect that it had happened. The
protocol's own asset registry already admits assets whose atomic unit makes
this reachable, so the encoding has to carry the range the registry implies.
This is not a hypothetical: at the time of writing both the solver ingress and
the SDK client independently typed these fields as JSON numbers.

**Which asset an amount is in** is never carried beside the amount. It is
determined by the pair and the field:

| field                   | asset                          |
| ----------------------- | ------------------------------ |
| `rfq_request.amount`    | the leg named by `amount_side` |
| `rfq_quote.from_amount` | the `from` leg of `pair`       |
| `rfq_quote.to_amount`   | the `to` leg of `pair`         |

An amount is meaningless without its leg, so a message whose `pair` is
unparseable is refused before any amount is read.

**Decimals are protocol configuration, never chain metadata.** The atomic unit
of an asset is fixed by the § 2 registry. An implementation MUST NOT read an
asset's precision from on-chain metadata to interpret an amount: an ERC20's
`decimals()` is optional in that standard, and an Arkade asset's `decimals` is
a display convention declared at genesis by the minting party. Either can
disagree with the registry, and a disagreement is a silent misprice by a power
of ten rather than a failure.

**Accepting a JSON number.** A `v: 1` receiver MAY accept a JSON number for
backward compatibility, but only where it is provably lossless: the leg's
asset has 8 or fewer decimals **and** the value is a non-negative integer at
most 2^53 − 1. Any other number MUST be refused with `unsupported_payload`
rather than coerced — a rounded amount that settles is worse than a request
that does not. Senders SHOULD emit the string form for every asset. From
`v: 2` the string form is the only accepted encoding.

**Naming an asset that has no ticker.** The table's tickers cover BTC and the
placeholders; an arbitrary Arkade asset has neither a ticker nor a table row,
and it needs neither. In a `pair` string, a leg's asset is therefore **either
a ticker from the table above, or — on the `arkade` corridor only — a literal
asset id** in the same lowercase-68-hex form as the `id` column. Three
consequences, each of which is an error rather than a silent acceptance:

- **The literal form is `arkade`-only.** An Arkade asset id names a group on
  the Arkade ledger and means nothing on `lightning`, `onchain`, or
  `ethereum`. Accepting it there would yield a well-formed market key that no
  counterparty can ever subscribe to.
- **Lowercase only**, per the identity rule above. Hex is case-insensitive, so
  normalising instead is tempting — but a directed `pair` is also compared
  byte for byte, so inconsistent normalisation can derive the right market
  key and still produce `unsupported_pair`.
- **A registered ticker wins.** The table is explicit configuration; the
  literal form is the open-ended fallback, so a name someone put in the table
  can never be shadowed by one that merely matches the shape.

A pair may therefore be as long as two full asset legs
(`arkade:<68-hex>->arkade:<68-hex>`), which implementations must accept.

A solver that does not serve a directed request's pair refuses with
`unsupported_pair` (a broadcast for an unserved pair is ignored silently,
§ 4.6). New corridors and assets extend these registries; they do not change
the protocol.

The solver-registry's **market key** is a different string with a different
job: non-directional, it identifies a market, not a trade direction. Its
derivation is independent of open discovery: each leg is
`<corridor>:<asset-id>` — corridors resolved (an omitted corridor is `arkade`), asset ids from the `id` column, never
tickers — and the two legs join with `/`. Leg order: when exactly one leg is
arkade it comes first (the registry's rule); when both or neither are, the
legs sort lexicographically as strings (this spec's extension — the registry
imposes no order there; § 12). Examples: `arkade:btc/lightning:btc`,
`arkade:btc/arkade:<68-hex-assetid>`, `lightning:btc/onchain:btc`; for a
non-BTC asset the id is the 68-hex AssetId, so a cross-asset market key is
network-scoped. These registry market keys remain unchanged. Open discovery
uses the exact directional CAIP-19 pair as its subscription tag (§ 4.6);
it does not derive a registry market key.

### 2.2 CAIP-19 identifiers in directed `v: 1`

A directed `v: 1` request spells its pair in one of two ways: in the short
form (§ 2), or as two CAIP-19 asset ids, the ids that solver-registry cards
already use. One id names the rail, the network and the asset.

Open discovery uses the same leg spellings with its own directional `->` pair
and topic (§ 4.6); it does not use the reserved topic key below.

**Legs.** A leg is `<corridor>:<network>/<asset-namespace>:<asset-reference>`:

| leg                 | form                                      | example                                                     |
| ------------------- | ----------------------------------------- | ----------------------------------------------------------- |
| BTC within Arkade   | `arkade:<network>/slip44:<coin-type>`     | `arkade:bitcoin/slip44:0`                                   |
| Arkade-issued asset | `arkade:<network>/asset:<asset-id>`       | `arkade:bitcoin/asset:<asset-id>`                           |
| BTC over Lightning  | `bolt11:<network>/slip44:<coin-type>`     | `bolt11:mutinynet/slip44:1`                                 |
| BTC onchain         | `bitcoin:<network>/slip44:<coin-type>`    | `bitcoin:bitcoin/slip44:0`                                  |
| ERC-20 token        | `eip155:<chain-id>/erc20:<token-address>` | `eip155:1/erc20:0xdac17f958d2ee523a2206206994597c13d831ec7` |

- `<network>` is the network the leg settles on: `bitcoin` (mainnet),
  `signet`, `mutinynet` or `regtest`.
- BTC is coin type `0` on `bitcoin` and `1` on every test network. Any other
  coin type is malformed.
- `<asset-id>` is the 68-hex Arkade AssetId from § 2.
- `<chain-id>` is the EIP-155 chain id: 1 or higher, at most 32 digits.
  `<token-address>` is the token's own contract, never a swap contract.
- Every character is lowercase, including hex and ERC-20 addresses. Receivers
  compare ids byte for byte.

**Pairs.** A pair is `<from-leg>-><to-leg>`, directional as in the short form:

```text
arkade:bitcoin/slip44:0->bolt11:bitcoin/slip44:0
```

- A receiver MUST accept pairs up to 184 characters, the longest the grammar
  allows (two Arkade-issued asset legs on `mutinynet`).
- A solver refuses a pair for a network it does not serve, with
  `unsupported_pair`.
- Both legs use the same spelling. A pair that mixes a CAIP-19 leg with a
  short-form leg gets `unsupported_pair`.
- A solver answers with the pair as the request spelled it, because a `v: 1`
  client compares the quoted pair byte for byte with the pair it sent.

**Reserved topic key.** This section reserves a topic key: the two canonical
legs joined with `~`. Nothing reads it yet, because each directed message
goes to its recipient's key (§ 3.1). The key is not the open-discovery tag
(§ 4.6). It has no direction, so these rules fix the leg order:

- When exactly one leg is on `arkade`, the `arkade` leg comes first.
- Otherwise the legs sort in byte order.

```text
arkade:bitcoin/slip44:0~bolt11:bitcoin/slip44:0
arkade:bitcoin/asset:<asset-id>~arkade:bitcoin/slip44:0
```

`~` never appears in a CAIP-19 id, so a topic key always splits into its two
legs. A client derives the topic key from the pair, never from a registry
card: the registry's market key joins the card's ids with `/`, in the card's
own order.

**Migration.** No version changes. A solver answers in the spelling the
request used, so a client that sends the short form sees no difference.

1. Solvers accept CAIP-19 pairs and keep serving the short form unchanged.
   The reference solver does (`packages/solver-core/src/core/rfqPairs.ts`).
2. Clients send CAIP-19 pairs. A solver that predates step 1 refuses them
   with `unsupported_pair`, so a client switches only after the solvers it
   uses accept them.
3. Solvers drop the short form once no client sends it.

## 3. Transport

### 3.1 Nostr (production)

The reference solver implements this transport (`packages/solver-transport/src/relay/nostr.ts` behind
the `WireCodec` seam; `RELAY_PROTOCOL=nostr`, the default): NIP-01 framing,
signature verification on every inbound event, NIP-44 v2 on directed
content, and the wallet identity as the transport key — asserted against the
SDK identity at startup.

Both sides are **outbound-only**: client and solver each dial out to relays;
neither listens. Parties are addressed by x-only pubkey. No URLs appear
anywhere in the protocol, which is what makes a fleet of solvers a config
change rather than a rewrite.

Three event kinds. The two negotiation kinds are **ephemeral** (NIP-01's
20000–29999 range); the solver card is **addressable** (30000–39999, one
current version per solver and network). Neither negotiation kind is retained by a
conforming relay, which is deliberate: a request nobody answered inside the
client's 30-second patience, and a quote past its `valid_until`, are worthless
to everyone, while a stored copy of either is a permanent public record of
trade intent. See `docs/relay-transport.md` § 4(b) for the measurements.

- **Kind `24859` (provisional) — directed RFQ traffic.** One kind for the
  whole message family. `content` is the NIP-44-encrypted JSON payload
  (§ 4); a `p` tag names the recipient's pubkey. The sender's event signature
  makes every message non-repudiable for free — in particular a quote is a
  solver-signed commitment the client can later prove. Non-repudiation comes
  from the signature and not from relay retention: the party who wants to
  prove a quote is the party holding the signed event.
- **Kind `24860` (provisional) — open RFQ broadcast.** Phase 1 of the
  broadcast-bidding flow (§ 4.6): a **plaintext** `rfq_open` payload with no
  recipient and no `p` tag, tagged with the exact directional CAIP-19 pair
  so solvers can subscribe by direction. Nothing secret ever rides this kind —
  § 4.6 defines exactly what may appear. Ephemerality matters most here, because this is the
  one kind whose contents are public by design.
- **Kind `38859` (provisional) — solver card.** An addressable event whose
  `d` tag is the network the card describes (`bitcoin`, `signet`,
  `mutinynet`, `regtest`). `content` is the signed card JSON (below),
  unencrypted; the author is the card's own `discovery_pubkey`. The event
  signature authenticates delivery and the card's `sig` its content, so a
  card lifted out of the event still verifies on its own. The solver
  re-sends it at least every 30 minutes; clients drop a card older than two
  hours.

  **Public discovery trust rule.** A kind-38859 card counts only when its
  `discovery_pubkey` is listed in a solver-registry the client follows — as
  a full card, or as a pointer (the card without `markets`). An unlisted
  key's card is ignored. Listing reviews the identity once; the markets are
  then the solver's own signed statement. Inline signed cards in open bids
  are separately verified temporary discoveries (§ 4.6). Neither cards nor
  indicative bids bind settlement terms; those bind through an `rfq_quote`.

The card is the **solver-registry corridor card**: a BIP340-signed listing
carrying the solver's `discovery_pubkey` — the pubkey RFQ traffic is
addressed to — its **transport map**, and per-market `fee_bps`, `fee_flat`
and limits (`schema/card.schema.json` in `arkade-os/solver-registry`). This
deployment builds it from live config in one place
(`packages/solver-app/src/admin/routes/card.ts`) for `cli card`, the console
and the kind-38859 publisher; `cli card --pointer` prints the pointer.

A card's `fee_flat` is OPTIONAL — omitted means `"0"` — and is denominated
in **quote-asset** atomic units to match the card's own `min_quote_amount` /
`max_quote_amount`. Open bids carry atomic price pairs rather than a separate
fee field (§ 4.6). The field is optional rather than required so that adding the field breaks no existing card and
forces no coordinated release: `card.schema.json` carries
`additionalProperties: false`, so until the registry schema lists
`fee_flat` a card that sets it is rejected outright, and until then a solver
charging a flat fee simply cannot publish a card that says so. The card
remains indicative; open bids resolve both atomic amounts, and the directed
quote carries the executable terms.
Where a same-asset card advertises one market standing for both directions of
a corridor, its `fee_bps` and `fee_flat` are each the **maximum** across the
directions it stands for — overstating a fee is the safe direction, and a
client expects worse than it gets; understating one is a card that lies.
An Arkade cross-asset market may charge a direction-specific flat amount in
either input leg. A quote-leg input amount fits this card field directly; an
enabled base-leg input amount does not, so the reference solver omits that
market from its card with an operator-visible diagnostic rather than publish a
false zero.

Rendezvous is keyed by **protocol**, not by a bare list of URLs:

```json
{ "transports": { "nostr": { "relays": ["wss://relay.example"] } } }
```

`nostr` is the only key v0 admits, and it is required within the map. This
matters beyond bookkeeping — it is the seam a second transport would arrive
through. A non-Nostr bus is a new key here plus a new `WireCodec`, and
nothing above the codec moves; the card schema is `additionalProperties:
false`, so the retired top-level `relays` array is now rejected outright
rather than silently ignored.

### 3.2 Dev transport (integration testing)

The reference implementation also speaks a minimal generic broker framing —
`{op: "sub"|"unsub"|"event", …}` over WebSocket — defined in one codec pair,
`encodeFrame`/`decodeFrame` (`packages/solver-transport/src/relay/connection.ts`). Its event shape
(`id`, `author`, `recipient`, `payload`) is deliberately Nostr-shaped; moving
to Nostr is a codec swap (`REQ`/`EVENT`/`CLOSE` + NIP-44 on the payload) and
nothing above the codec changes. Teams MAY use the dev framing against
`scripts/mock-relay.mjs` for integration tests.

Transport requirements that are load-bearing regardless of codec (all
implemented and tested in `packages/solver-transport/src/relay/connection.ts`):

- Reconnect MUST arm on **both** `error` and `close` — a connect that fails
  outright fires only `error`, so retrying solely from `close` stops forever
  exactly when the relay is down.
- Live subscriptions MUST be **replayed** onto each new socket.
- Outbound events published while disconnected MUST be queued (bounded; the
  reference bounds at 256 and drops the oldest — a client that never got a
  reply retries, and the retry re-enters the queue).

The open-RFQ flow (§ 4.6) adds one thing to this framing: a topic —
`topic?: string` on both the event shape and the subscription filter, exact
string match, carrying the § 4.6 directional CAIP-19 pair; the broker analogue
of the kind-24860 `t` tag (implemented: `packages/solver-transport/src/relay/connection.ts`,
`scripts/mock-relay.mjs`).

## 4. Message family

Every payload carries the envelope `{"v": 1, "type": …}`. Types:

| type                 | direction                        | class                    |
| -------------------- | -------------------------------- | ------------------------ |
| `rfq_request`        | client → solver                  | all                      |
| `rfq_quote`          | solver → client                  | all                      |
| `rfq_refusal`        | solver → client                  | all                      |
| ~~`rfq_fill`~~       | —                                | **not used — see § 7.2** |
| `rfq_status_request` | client → solver                  | all                      |
| `rfq_status`         | solver → client                  | all                      |
| `rfq_open` (§ 4.6)   | client → all solvers (broadcast) | all                      |
| `rfq_bid` (§ 4.6)    | solver → client                  | all                      |

An inbound event whose payload `type` is a known request type but fails
validation MUST be answered with `rfq_refusal` reason `unsupported_payload` —
except the broadcast kind: on kind 24860 nothing is ever refused; a malformed
or unserved `rfq_open` is ignored silently (§ 4.6). An `rfq_open` payload
arriving on the **directed** kind is out of place; the reference ingress
ignores it silently along with any other unrecognised payload type (a refusal
here is specified but not yet implemented — `packages/solver-transport/src/ingress/relay.ts` refuses
only a malformed `rfq_request` or `rfq_status_request`).
Any other unparseable or unaddressed event MUST be ignored silently — on a
shared relay, scolding every stray event is noise. (This is exactly the
behaviour of the reference ingress, `packages/solver-transport/src/ingress/relay.ts`.)

**There is NO accept message in any class.** Acceptance is an action, not a
message: the client accepts a quote by funding the settlement contract it
derived locally (§ 6). The atomic class was long described here as the
exception, sending an `rfq_fill` — it is not, and no such message exists. It
funds an offer covenant instead, which a solver then fills (§ 7.2), so
funding-is-acceptance is the rule with no exceptions rather than a rule with
one.

### 4.1 `rfq_request`

```json
{
  "v": 1,
  "type": "rfq_request",
  "rfq_id": "9f2c…64 hex chars…a1",
  "pair": "arkade:BTC->lightning:BTC",
  "amount_side": "to",
  "amount": "50000",
  "profile": {
    "refund_without_receiver_delay": 606208,
    "…": "per-profile fields, § 7"
  }
}
```

- `rfq_id` — **client-chosen**, 32 bytes hex. The idempotency and correlation
  key for the whole negotiation (§ 4.5).
- `amount_side` — `"from"` (exact-in: the client fixes what it pays) or
  `"to"` (exact-out: the client fixes what it receives). On an exact-out
  request the solver solves the from-amount UP from the requested payout
  against its corridor fee — the quote's `to_amount` is the request by
  construction, and the rounding correction (sub-sat) lands in the give.
- `amount` — atomic units of the leg named by `amount_side`, as a canonical
  decimal string (§ 2.1).
- Profiles where the client supplies a BOLT11 invoice force exact-out: the
  invoice amount is authoritative, `amount_side` MUST be `"to"`, and `amount`
  MAY be omitted (if present it MUST equal the invoice amount, else
  `unsupported_payload`).
- `contract_versions` — OPTIONAL. 1 to 16 distinct identifiers, most preferred
  first, each matching `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`: a name such as
  `asset-swap-v2`, or a content hash as hex or as `sha256:` followed by hex or
  unpadded base64url. These are the settlement contracts this client can
  derive for `pair`.
  The solver quotes the first one it serves and names it in the quote's
  `contract_version`; serving none, it refuses `unsupported_payload` with
  `error_code: "contract_version_unsupported"` (§ 10). Omitted, the solver
  quotes the pair's baseline contract and the quote carries no
  `contract_version`, byte for byte what a client predating the field
  receives; an asset pair refuses it as `unsupported_pair` instead (§ 7.2.1).
  A solver predating the field refuses it as an unknown field. A client may
  retry without it if it supports the baseline contract for new swaps.
- **Version-specific fields.** Some
  contract versions take request fields the baseline does not:
  `unified-htlc-v1` takes `profile.payout_pk_script` and
  `profile.max_network_fee` on `arkade:BTC->onchain:BTC` (§ 7.1.3.1).
  Its three pairs are BTC only and omit `profile.asset`.
  Negotiation strips only `contract_versions` before the corridor's strict
  schema reads the rest (`negotiatingContractVersion`,
  `packages/solver-core/src/core/corridor.ts`). A solver that negotiates but
  predates a field therefore refuses the whole request, and a retry that drops
  only the list still carries the field. A client sends one of three shapes:
  1. **Default** — no `contract_versions` and no version-specific field: byte
     for byte the request of a client predating both.
  2. **Opt-in** — `contract_versions` together with the fields its listed
     versions take. A version-specific field never travels without the list.
  3. **Fallback** — after `unsupported_payload` whose `error_code` is absent
     or `contract_version_unsupported`, the default shape under a fresh
     `rfq_id` (§ 4.5).

  A solver refuses a version-specific field beside a negotiated version that
  does not take it as it refuses an unknown field. A solver that predates
  negotiation, predates a field, or serves none of the listed versions
  therefore answers an opt-in with one of the two refusals that trigger the
  fallback. For `arkade:BTC->onchain:BTC`, the opt-in carries both L1 fields
  and the fallback removes both with the version list.

#### Versioned wire schemas

A supported `(pair, contract_version)` has separate JSON Schemas for the
`rfq_request` and `rfq_quote` wire messages. The schemas share the RFQ envelope
and define the required fields, accepted encodings and allowed profile
properties for that pair and version. The
[RFQ contract schema bundle](schemas/rfq-contracts.schema.json) publishes the unified HTLC version
for the three negotiated BTC pairs under Draft-07 `definitions`. The root
accepts the union of those message shapes. To check the selected version,
use its named `.request` or `.quote` definition.

The solver selects the version under the rules above and validates the
request against that version's schema. The client validates the quote
against the schema identified by the quote's `pair` and `contract_version`.
A request with no version list retains the baseline shape. A fallback to a
different request shape uses a fresh `rfq_id`. Schema validation preserves
the refusal codes in § 10, including `payout_not_taproot`.

The JSON Schemas describe the wire shape. Both peers still enforce the
binding checks in § 4.2 and derive the exact contracts in § 7.1. These checks
include fee and amount equality, timelock ordering and address comparison.
A version identifier fixes the artifact and its binding rules. A change
that invalidates an existing valid message or changes contract derivation
requires a new version identifier.

### 4.2 `rfq_quote`

```json
{
  "v": 1,
  "type": "rfq_quote",
  "rfq_id": "9f2c…a1",
  "pair": "arkade:BTC->lightning:BTC",
  "from_amount": "50000",
  "to_amount": "50000",
  "solver_pubkey": "ae75…64 hex…09",
  "valid_until": 1800000900,
  "refund_locktime": 1800605184,
  "profile": { "…": "per-profile fields, § 7" }
}
```

- An Arkade asset rides on sats, and an asset-swap quote MAY carry
  `carrier_sats` — the canonical decimal string of that dust. It is **not a fee**
  and is already netted into the two amounts: returned inside `to_amount` when
  the payout leg is BTC (the maker fronted it on their deposit), and charged out
  of `from_amount` when the payout leg is an asset (the solver fronts it at
  output 0). A client funding an asset deposit sends `from_amount` of the asset
  plus `carrier_sats` in sats, and a client aiming at a target payout adds
  `carrier_sats` to the input it asks to be quoted on. Absent means zero.
- The Arkade asset corridor serves `amount_side: "to"` as well as `"from"`.
  Exact-out resolves `from_amount` to the LEAST input whose exact-in payout
  reaches the requested `to_amount`, so the two sides share one rounding
  convention rather than inverting the rate a second way, and the rounding
  still falls to the solver. Any carrier is included in the `from_amount`
  returned. The EVM corridors continue to refuse exact-out (§ 7.1.5).
- A quote resolves **both** `from_amount` and `to_amount`. The solver's fee
  lives in the spread between them; there is **no separate fee field**.
  Both are canonical decimal strings of atomic units (§ 2.1), each in the
  asset of its own leg — so on a cross-asset pair they are denominated in
  different assets and are not comparable as numbers.
  For an exact-in cross-asset quote with a flat input fee, pricing first removes
  that fee from `from_amount`, converts the remainder at the reference price,
  then applies the proportional spread to the converted payout. The quote still
  carries only the two resolved amounts.
- `solver_pubkey` — the solver's settlement key (x-only). In v1 it SHOULD
  equal the transport identity key that signed the event.
- `valid_until` — § 5.
- `refund_locktime` — HTLC-class quotes only (absent for atomic class): the
  absolute unix-seconds time the client's refund path opens.
- `contract_version` — only when the request named `contract_versions`: the
  contract version this quote's settlement derives from. The quoted address
  is still the commitment; derive that contract and compare as before.
- The top-level fields `solver_pubkey`, `valid_until`, `from_amount`,
  `to_amount` and `refund_locktime` are **binding fields**. HTLC send quotes
  and `unified-htlc-v1` Lightning receive quotes also bind
  `profile.refund_without_receiver_delay`: the exact BIP68 delay the client
  must use to derive the solo-refund leaf. Quotes under `unified-htlc-v1`
  (§ 7.1) also bind `profile.amount`, `profile.asset` when present and,
  for `arkade:BTC->onchain:BTC`, `profile.max_network_fee`,
  `profile.htlc_refund_delay` and `profile.htlc_claim_delay`. Each is a
  contract argument, so each moves the address, and none can be compare-only.
  `profile.amount` is REQUIRED there, a canonical decimal string (§ 2.1) that
  MUST equal, as an integer, the § 7.1.1.2 derivation from `from_amount` or
  `to_amount`; `profile.asset` and `profile.max_network_fee` MUST echo the
  request's. The two L1 delays are REQUIRED for `unified-htlc-v1` onchain
  sends. The solver chooses each as an exact BIP68 delay, as it chooses
  `profile.refund_without_receiver_delay`, and the client checks them against
  its own `/v1/info` (§ 7.1.3.1). A client MUST refuse a quote that omits a
  required field or where any of them does not match or check out. Other
  profile fields are compare-only or informational.

### 4.3 `rfq_refusal`

```json
{ "v": 1, "type": "rfq_refusal", "rfq_id": "9f2c…a1", "reason": "exposure_cap" }
```

`reason` is from the closed set in § 10. A `detail` string MAY be attached
for humans; clients MUST NOT branch on it. `rfq_id` echoes the offending
request's; when that request carried no usable `rfq_id` (an `open_id` is
not one), the field is omitted.

### 4.4 `rfq_status_request` / `rfq_status`

```json
{ "v": 1, "type": "rfq_status_request", "rfq_id": "9f2c…a1" }
```

The solver answers with the current lifecycle state (§ 8) and per-profile
receipt fields:

```json
{
  "v": 1,
  "type": "rfq_status",
  "rfq_id": "9f2c…a1",
  "state": "settled",
  "updated_at": 1800003600,
  "profile": { "preimage": "…", "…": "receipts, § 7" }
}
```

Receipts that prove settlement (a preimage above all) MUST appear **only** in
the `settled` state — before that a preimage is the solver's leverage, and on
a failed swap it never exists. A status request for an `rfq_id` the solver has
no negotiation for is answered with `rfq_refusal` reason
`unsupported_payload`. Status is best-effort: over a pure relay transport a
client can always fall back to observing the settlement contract on-chain (a
claim spending the lockup is the ground truth and carries the preimage in its
witness).

### 4.5 Idempotency

Relays redeliver, clients retry, and networks duplicate. The rules:

- The client-chosen `rfq_id` plus the profile's **natural key** (for
  Lightning legs: the payment hash; a profile without one — the atomic
  class today — is identified by `rfq_id` alone) identify a negotiation. A duplicate
  `rfq_request` (same `rfq_id`, same content) MUST re-emit the **existing**
  quote — byte-identical terms, never a second swap, never a re-price. The
  reference implementation derives this from a UNIQUE constraint on the
  natural key plus a deterministic re-emit (`packages/solver-transport/src/ingress/relay.ts`,
  `packages/solver-corridors/src/db/swaps.ts`).
- Re-emission applies only while the negotiation is still in `quoted`. Once
  the contract is funded — or the swap has otherwise progressed
  (`funded`/`filling`/`filled`/`settled`/`stuck`) — a repeated `rfq_request`
  gets `rfq_refusal` reason `quote_conflict`; `rfq_status_request` is the tool
  from then on. A negotiation that ended in `refused`/`expired`/`refunded`
  releases the natural key and is quoted fresh.
- The same `rfq_id` bound to a **different natural key** is `quote_conflict`
  (`packages/solver-transport/src/ingress/rfq.ts`). Content matters beyond the natural key, too: a
  repeat re-emits the existing quote only while it is still live AND the
  request's client-binding fields match it — the send profile's
  `client_refund_pubkey` and `refund_address` pin the covenant, so a retry
  carrying different ones gets `quote_conflict`, not the first attempt's
  lockup. A payment hash may be
  re-quoted only after every prior swap on it is `refused`/`expired` without
  exposure (a hash whose preimage the solver may already know is burned
  forever).
- These comparisons use the short-form pair that a CAIP-19 pair resolves to
  (§ 2.2). A retry that spells the same pair the other way is the same request.

### 4.6 Open RFQ — public price discovery

The client publishes one public request, collects sealed indicative prices,
then chooses a solver for the existing directed negotiation (§ 4.1–4.5).
Open requests and bids use `v: 1`. The reference implementation lives in
`packages/solver-core/src/core/openRfq.ts`,
`packages/solver-core/src/core/rfqProtocol.ts` and
`packages/solver-transport/src/ingress/openRfq.ts` (`OpenRfqBidder`); the client
lives in the ts-sdk. Directed requests, quotes, refusals, statuses, settlement
and recovery retain their existing version and fields.

**Phase 1 — `rfq_open` (public broadcast, kind `24860`).** The signed event
contains plaintext JSON, with no recipient or `p` tag. Its `t` tag MUST equal
the payload's directional `pair`: canonical CAIP-19 legs joined with `->`, in
client-gives then client-receives order. Leg spellings are defined in § 2.2;
no short form, sorting or registry market-key conversion applies to this flow.
The arrow is the directed pairs' separator (§ 2.2). `~` stays reserved for the
undirected topic key there, so a `~`-joined open pair is malformed.

```json
{
  "v": 1,
  "type": "rfq_open",
  "open_id": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "pair": "arkade:bitcoin/slip44:0->eip155:1/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  "amount_side": "from",
  "amount": "25000",
  "bids_until": 1800000005
}
```

- `open_id` is a client-chosen 32-byte lowercase hex string (64 characters).
  It correlates bids and creates no directed negotiation or `rfq_id`.
- `amount_side` is `from` or `to`; `amount` is that leg's positive atomic-unit
  amount, encoded as a canonical decimal string (`^[1-9][0-9]*$`, at most
  128 digits). JSON numbers and size buckets are not accepted.
- `bids_until` is a required integer unix second, after now and at most sixty
  seconds ahead. The reference solver also rejects events older than sixty
  seconds or timestamped more than thirty seconds ahead, since the stamp is
  the client's clock. Transport timestamps filter replay freshness; the
  payload field controls the collection deadline. A client SHOULD likewise
  accept a bid stamped up to thirty seconds either side of its own open.
- A malformed, stale, expired or unserved request is ignored silently, never
  refused. The request MUST NOT contain an invoice, recipient, destination,
  refund address, payment hash, hashlock or wallet profile. Only the pair,
  amount side, amount, correlation id and collection deadline are public.

Solvers subscribe by the exact directional pair. The client and solver MUST
share at least one configured relay: public broadcast does not discover a
relay route by itself. A client listens for sealed bids on the relay or relays
to which it published the open event.

**Phase 2 — `rfq_bid` (directed, sealed, kind `24859`).** The solver verifies
the open event and encrypts its bid with NIP-44 to that event's author. The
bid's `p` tag MUST name the author and its `e` tag MUST name the signed open
**event id**, distinct from `open_id`. The decrypted payload is:

```json
{
  "v": 1,
  "type": "rfq_bid",
  "open_id": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "pair": "arkade:bitcoin/slip44:0->eip155:1/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  "amount_side": "from",
  "from_amount": "25000",
  "to_amount": "24920000",
  "valid_until": 1800000035,
  "card": { "<complete signed solver card>": "..." }
}
```

The client MUST verify the event signature, recipient and reply binding; match
`open_id`, `pair` and `amount_side` to its request; and reject expired bids.
Both amounts follow the positive canonical atomic-string rule above, each in
its own leg's units. The requested side's amount MUST equal the request
exactly. `valid_until` MUST be later than both now and `bids_until`; current
solver previews leave thirty seconds after collection for selection.

The inline card MUST be independently signed, and its `discovery_pubkey` MUST
equal the bid event's verified signing key. The client validates its network,
advertised direction and transport before displaying the offer. The card's
schema version is independent of the RFQ envelope's version: an inline EVM
card can use `version: 1`, while the default public card retains its
existing `version: 0` shape. ERC20 card feeds require a non-negative
`price_decimals`, so tokens with more than eight decimals remain on their
existing directed path and appear in `cardOmitted`. A receive direction with
a BTC-output flat fee is also omitted when the card's fee field would denote
the ERC20 input unit. Inline discovery does not bypass these representability
limits. Cards received in bids remain temporary unless the user explicitly
adds them to saved solvers.

Feed URLs embedded in cards are visible in full to offer recipients. Operators
MUST configure public, credential-free endpoints. The reference solver rejects
URL userinfo and recognized credential query names, but that screening cannot
detect secrets in arbitrary parameter names or paths.

These bids are **indicative price previews**, not executable quotes or
standing commitments to later directed requests. The solver uses live pricing
resolvers without reserving capacity, creating an invoice, persisting a swap
or accepting a trade. Invoice-specific Lightning execution fees are resolved
only during the private directed close, and the client refuses a close worse
than the bid (Phase 3). So a solver SHOULD bid the worst case its close can
charge. The reference solver prices a Lightning send's routing at its routing
cap (`maxRoutingFeeSats`: 0.5% of the amount, at least 25 sats) when its
backend estimates routing, and an onchain send's network fee at the
configured cap. Its close then meets or beats the bid, unless a route costs
more than that cap. EVM previews support exact-in only,
as the directed EVM paths do. A malformed or unrelated bid is dropped without
a refusal; relay redelivery must not create duplicate offers.

The reference solver uses one `OpenRfqBidder` and one configured
`relay.openRfqMaxBidsPerMinute` budget across its advertised directions. It
charges the work budget before pricing, including unquotable requests.
Its bounded replay cache retains active request ids; when full, new requests
are ignored until an entry expires rather than evicting an active id.
`0` disables bidding. Subscriptions refresh every thirty seconds, including
retries after an initial refresh failure. Stopping the bidder closes only its
own subscriptions, leaving the shared directed connection active.

**Phase 3 — directed close.** Once the user selects an offer, the client asks
that solver for the ordinary directed quote using a fresh `rfq_id`. Sensitive
inputs reach only the selected solver, encrypted. The client MUST reject an
expired selection, a changed solver or worse terms and return to offer
selection; it MUST NOT silently fail over after explicit selection or funding.
The existing quote validation, local contract derivation, idempotency,
acceptance by funding, settlement and recovery rules remain in force.
Collecting previews never funds or accepts a swap; losing bids expire without
notification.

A fresh client transport key per open request is recommended to avoid linking
public trade intent across trades. The directed close may use another key;
its identity and settlement bindings follow the unchanged directed protocol.
Relay admission control remains relay policy. The client still derives every
contract locally and funds only its verified derivation (§ 6).

## 5. Quote validity — `valid_until`

Every quote carries `valid_until`, the solver-chosen absolute time during
which the quoted terms are **binding if the client's funding (or fill) is
observed in time**. This is the tolerance parameter of the whole protocol:

- **Cross-asset / fiat-referenced pairs** (anything where the solver is short
  the market during the window): windows on the order of **~30 seconds**.
- **Same-asset pairs** (`…:BTC->…:BTC`): windows of **minutes**. The
  reference implementation's 15-minute `DEFAULT_LOCKUP_TIMEOUT`
  (`packages/solver-core/src/core/send.ts`) maps directly onto it, as an UPPER bound: on the
  Lightning send leg the window is also clipped to the invoice's own expiry
  (`lockupDeadlineFor`), so a short invoice yields a correspondingly short
  `valid_until` rather than a refusal.

Late funding — a lockup first observed after `valid_until` — MUST be refused
and refunded at the contract's refund path. Never silently filled, never
silently re-priced. (Reference: the lockup deadline is a hard precondition
enforced the moment funding is first observed, including by crash recovery —
not only while a watcher happens to be running.)

For quotes that mint an invoice (receive-direction Lightning), the invoice's
own expiry SHOULD equal `valid_until`.

An indicative `rfq_bid` (§ 4.6) carries its own absolute `valid_until`:
it bounds offer selection, not funding or a right to claim that price.
The subsequent directed quote has its own binding validity window.

## 6. Trust model

Universal across profiles and corridors:

> **The client trusts only the binding fields of a quote** —
> `solver_pubkey`, `refund_locktime`, `valid_until`, `from_amount`,
> `to_amount` — **and derives the settlement contract locally from its own
> data.** Any address, script or contract identifier the solver sends is
> compare-only: the client checks it against its own derivation and a
> mismatch means **refuse to fund**. A wrong or malicious solver can only
> produce terms the client declines, never a contract that traps funds.

Corollaries:

- The client's own inputs (its invoice, its refund destination, the Arkade
  server key from its own connection, the emulator key from its own fetch)
  never come from the solver.
- **Preimages are receipts.** They are emitted only in the `settled` state,
  and only because settlement itself published them (a claim witness, a
  settled HTLC). No message in this protocol ever transports a preimage from
  client to solver — for the receive direction it travels sealed to a
  separate service the solver cannot read (§ 7.1.2).
- Quote non-repudiation comes free from the transport (§ 3.1): a quote is a
  signed solver statement.

**The co-signer key.** Every profile whose contract carries an emulator-tweaked
leaf (all of § 7.1 and § 7.2.1) accepts an OPTIONAL `profile.emulator_pubkey`:
the x-only key, 64 lowercase hex, the client derived with. Absent means the
solver's default co-signer — the network's pinned emulator key on a standard
deployment — and the quote is byte-identical to one for a request without the
field. A solver builds on a named key only if it is that default, or a key the
Arkade server signs for: its current `signerPubkey`, or one of its
`deprecatedSigners` with no cutoff (a `cutoffDate` of 0). Anything else is
refused: `unsupported_payload`, `error_code` `unsupported_emulator_pubkey`.
That includes a deprecated key whose cutoff is still in the future: the server
rejects inputs under it once the cutoff passes, which could fall before the
lockup's refund.

Two limits apply for now. The asset RFQ corridor (§ 7.2.1) accepts only the
default key: its fills still co-sign through the emulator, which cannot sign
for the server's key. And a receive leg's non-interactive claim by covclaimd
(§ 7.1.2) works on a server-key lockup only if covclaimd submits that claim
to the Arkade server; the client's own interactive claim works either way.

**Under `unified-htlc-v1`**, no emulator key exists. Each covenant leaf's co-signer is
the Arkade server's own key `X` tweaked by that leaf's covenant, `t(X, fn)`,
and `X` is the `signerPubkey` the client reads from its own `/v1/info`.
`profile.emulator_pubkey` MUST be absent: a request naming it is refused
`unsupported_payload`, `error_code` `unsupported_emulator_pubkey`. arkd signs
for `t(X, fn)` since `ArkLabsHQ/arkd#127`. The deprecated
covclaimd signs through the emulator, which cannot sign for `t(X, fn)`. A
`UnifiedHTLC` claim template for `arkade-os/executor` is to
replace it as the claim service; until one is registered, a receiving client
(§ 7.1.2) claims for itself. On `unified-htlc-v1` onchain sends arkd also
co-signs the L1 HTLC, so every L1 path that opens before a CSV needs it
(§ 7.1.3.1).

## 7. Settlement profiles

A profile defines the `profile` objects of request/quote/status, the funding
and settlement mechanics, and the per-profile natural key. Two classes.

### 7.1 HTLC class (cross-system)

One side locks funds behind a hash `H`; revealing the preimage `P` settles
both sides atomically-in-effect. No accept message exists: **funding the
locally-derived contract is acceptance.**

RFQ is therefore only the _negotiation_; everything after the quote is
**non-interactive filling**. The **client** — the trader
submitting the intent — has one action: funding its own derivation before
`valid_until`; then it may go offline. The **solver** fills by
**observing the funding on-chain**, never by being told: it claims
with `P`, which appears publicly in the claim witness as the receipt, and a
failed swap refunds by covenant with no client keys, messages or state. (The
atomic class is NOT an exception, though this document long said it was: it
funds an offer covenant rather than sending a message, and its refund is
`cancel` — a 2-of-2 of the funder and the Arkade Service, needing no solver
signature and carrying no timelock. § 7.2.)

**Contract versions.** A request naming no `contract_versions` gets the pair's
baseline (§ 4.1). `unified-htlc-v1` selects the same nine-leaf artifact on both
rails, with terms bound independently to each funded leg.

| Version                                                        | Pairs                      | Arkade lockup                | L1 HTLC                   |
| -------------------------------------------------------------- | -------------------------- | ---------------------------- | ------------------------- |
| `lightning-send-v2`, `lightning-receive-v2`, `onchain-send-v2` | § 7.1.1, § 7.1.2, § 7.1.3  | `VHTLC.ScriptV2` (§ 7.1.1.1) | Two-leaf P2TR (§ 7.1.3)   |
| `unified-htlc-v1`                                              | Lightning send and receive | `UnifiedHTLC` (§ 7.1.1.2)    |                           |
| `unified-htlc-v1`                                              | `arkade:BTC->onchain:BTC`  | `UnifiedHTLC` (§ 7.1.1.2)    | `UnifiedHTLC` (§ 7.1.3.1) |

`(pair, contract_version)` pins the settlement derivation and the artifact's
`codeHash`. A different derivation requires a different version. The corridor
fee remains `from_amount − to_amount`. Funded lockups retain their original
trees.

The reference solver enables `unified-htlc-v1` for Lightning sends and receives
by default. The TypeScript swap client requires this version for new Lightning
quotes. Deployed clients that omit `contract_versions` still receive their
baseline quote. A deployment with
an explicit `rfq.contractVersions` allowlist needs to include
`unified-htlc-v1` to serve the new clients. Unified settlement needs an arkd
that runs Arkade Script in its signer. The Bitcoin schema specifies both leg
derivations, and the solver serves both (§ 7.1.3.1). It refunds the Bitcoin
lockup through the solo CSV leaf, which needs no co-signer, so it never asks
arkd to co-sign an L1 spend.

#### 7.1.1 `arkade:BTC->lightning:BTC` — implemented today

The client pays a BOLT11 invoice out of an Arkade balance. The reference
implementation **serves this profile natively on both transports**:
`rfq_request` over `POST /v1/swap` or the relay, `rfq_status_request` over
the relay, `GET /v1/rfq/<rfq_id>` over HTTP (`packages/solver-corridors/src/wire/payloads.ts`,
`packages/solver-transport/src/ingress/rfq.ts`). A JavaScript trader library implements this profile
end to end (`examples/lib/`, `docs/integration-js.md`); the reference clients
`examples/send-client.mjs` (HTTP) and `examples/send-client-relay.mjs`
(relay) are thin consumers of it.

- **request.profile**: `invoice` (the BOLT11, ≤ 2048 chars), `refund_address`
  (the client's Arkade address, ≤ 200 chars), `client_refund_pubkey`
  (the client's own x-only key, hex, for the covenant's client-side refund
  leaves — required). Natural key: the invoice's payment hash.
  Exact-out (§ 4.1).
- **quote.profile**: `payment_hash` (echo), `lockup_address` (compare-only —
  the solver's derivation of the swap contract's address), `receiver_pk_script`
  (compare-only — the solver's own claim destination, hex P2TR pkScript; the
  covenant's `nonInteractiveClaim` leaf pins to it, so the client's local
  reconstruction needs the exact value to compute a matching address. A wrong
  value here only makes that one leaf unusable for the solver — see § 7.1.1.1).
- **status.profile**: `payment_hash`, `lockup_address`, settlement txids as
  the corridor defines them, `failure_reason`, `payment_evidence` and
  `payment_failure_reason` (both optional), and — in `settled` only —
  `preimage`.

  `payment_evidence` is what the rail KNOWS about the outbound fill, as opposed
  to where the fill got to: `no_record` (the rail never heard of it, so the sats
  provably never left), `in_flight`, or `terminal`. `no_record` is the one the
  § 8 state cannot express — it reports as a failure exactly like a fill that
  was attempted and died.

  `payment_failure_reason` is the rail's verdict on WHY: `rejected_by_destination`,
  `insufficient_balance`, `pathfinding_timeout`, `route_not_found`, `canceled`,
  `unknown`. Distinct from `failure_reason`, which is the solver's own account of
  the swap; the two are facts about different things and may disagree.
  `rejected_by_destination` is the one that earns its keep — it is how an invoice
  a third party has already settled comes back, otherwise indistinguishable from
  any other terminal failure.

  Both are diagnostic and advisory. Neither is a licence to refund: an htlc
  already locked in cannot be cancelled by anyone (BOLT #2), so a fill that is
  merely unresolved may still settle. Both are omitted whenever the rail does
  not report them, so absence is never itself a verdict, and clients must treat
  unknown values as unknown.

  Note there is deliberately no "stalled" value. A stalled fill and a healthy
  in-flight one are not distinguishable from what a rail reports, so claiming
  otherwise would be a guess dressed as a fact.

Flow: the client decodes the invoice itself, requests, receives the quote,
derives the covenant swap script locally — eight leaves, or nine once the
solver has deployed the timelocked non-interactive refund leaf (§ 7.1.1.1) —
refuses on any address mismatch, gates (invoice live, ≥ 90 min headroom to
`refund_locktime`), funds its own derivation before `valid_until`, and goes
offline. The solver observes funding, gates again at action time (§ 9),
pays the invoice, learns `P`, claims. Failure refunds by covenant with no
client keys and no client state on the cooperative path — or, if the Arkade
server and the emulator are ever both unavailable, by the client's own
unilateral broadcast using `client_refund_pubkey`'s key, which is state the
client itself now holds by design (see `docs/integration-js.md`).

`unilateral_refund_delay` still derives from the Arkade operator's public
`/v1/info`. The solo `unilateral_refund_without_receiver_delay` is instead the
quote's required `profile.refund_without_receiver_delay`, because it may need
to extend beyond the operator's base ladder to stay behind `refund_locktime`.
The client validates that value, builds it into its local derivation, and
refuses a quote that omits it or opens the solo refund too early.

When the horizon overflows a block-typed ladder the solver re-clocks the whole
ladder to seconds rather than refusing: a seconds-typed
`profile.refund_without_receiver_delay` against block-typed `/v1/info` delays
means `unilateral_claim_delay` and `unilateral_refund_delay` moved clocks too,
each converted as blocks × 600 climbed to a 512-second boundary. A client that
re-derives with the base values mixes units and its address will not match —
derive the other two rungs with that same rule.

**Under `unified-htlc-v1`** the lockup is the `UnifiedHTLC` tree of § 7.1.1.2, in the same roles: the solver is
`receiver`, the client is `sender`, and `amount` is `from_amount`. The request
only adds the version and carries no `emulator_pubkey` (§ 6); the quote adds
`profile.amount`. The solver's fill is still the `claim` leaf, and its refund
sweep pushes `nonInteractiveRefund` through arkd.

##### 7.1.1.1 The baseline covenant script (`VHTLC.ScriptV2`): eight leaves, nine with the timelocked non-interactive refund leaf

Every RFQ-family quote on a baseline version (§ 7.1) commits to the extended
tree — `VHTLC.ScriptV2` from `@arkade-os/sdk`, the same class
`@arkade-os/swap`'s reference client builds,
so the client's and the solver's derivations are byte-identical by
construction GIVEN THE SAME PARAMETERS — same class, so there is no
independent-reimplementation drift to worry about for how a leaf is built,
only for which leaves are included (below). Roles below are named for THIS
corridor: the solver is the VHTLC `receiver` (it claims with `P`), the client
is the `sender` (it is refunded if the swap fails). The receive corridor
(§ 7.1.2) carries the same leaves with the roles inverted — the client
is `receiver` there, the solver `sender` — so "who refunds whom" flips with
them; see `packages/solver-arkade/src/arkade/covenant.ts`'s role-inversion note.

A NINTH leaf, **timelocked non-interactive refund** (below), is additional to
the original eight and changes the tree — and therefore `lockup_address` —
for every quote once a solver has deployed it. It is NOT a per-quote choice
the client requests or declines: whether a given quote carries it is fixed by
the solver's own build, and nothing on the wire names it unless the client
asks. A request naming `contract_versions` (§ 4.1) gets the quote's
`contract_version`, and `lightning-send-v2` is the nine-leaf tree.

**The rule this leaves a client that names no version:** derive BOTH the eight- and nine-leaf
shapes, and accept whichever one matches `quote.profile.lockup_address`;
refuse only if NEITHER does. This is still compare-only and adds no trust —
both shapes pin the refund to the client's own `refund_address` (that is what
`nonInteractiveRefund`/`nonInteractiveRefundWithoutReceiver` both commit to),
so a solver gains nothing by choosing which one it quotes, and a client loses
nothing by accepting either. Deriving only the eight-leaf shape (what
`@arkade-os/swap`'s reference client does today — it predates this leaf) means
hard-refusing every quote from a solver that has deployed the ninth, for a
reason that has nothing to do with that swap.

**Precondition to build the nine-leaf candidate at all:** this needs
`@arkade-os/sdk` ≥ **0.4.67**, the first published release carrying the
per-leaf covenant options (`VHTLC.Options.nonInteractiveRefund.withoutReceiver`
and siblings). A single `nonInteractiveParameters` opt-in group replaces those
per-leaf options once `arkade-os/ts-sdk#818` ships; the reference solver maps
between the two in `packages/solver-arkade/src/arkade/covenant.ts` until then, so the minimum
published version is 0.4.67 either way. This is not merely "upgrade before
you can use the feature": an `@arkade-os/sdk` that predates 0.4.67 accepts
`withoutReceiver: true` silently and ignores it rather than rejecting it, so
the "nine-leaf" candidate such a client builds is actually still eight-leaf —
its two candidates collapse into one, indistinguishably, with nothing that
errors to reveal it. A client stuck on a pre-0.4.67 SDK that meets a solver
which HAS deployed the real ninth leaf therefore hard-refuses every quote
from it, with no code-level fix available short of upgrading that dependency —
the same "derives eight leaves against a solver now quoting nine" failure the
rule above exists to prevent, just moved one level down: from a client's OWN
LOGIC being stale to its SDK DEPENDENCY being stale.

Lockups already funded before a solver deployed it stay eight-leaf
permanently — the leaf cannot be retrofitted onto an address already
committed on Arkade — so which shape is correct for a given LOCKUP depends
on when the quote underlying it was
issued, not on which client library version reads it back; trying both
candidates on every quote is what makes that history irrelevant to the
client.

- **claim** — preimage + solver + Arkade server. The collaborative fill:
  the solver reveals `P` (learned by paying the invoice) and collects.
- **non-interactive refund** — Arkade server + solver + emulator covenant
  key, **immediate, no timelock, no client signature**. The covenant pins
  the spend's output to the client's `refund_address` with value ≥ input,
  so the moment the solver and server agree the swap has failed the refund
  can be pushed — by anyone holding the script — and the money can only go
  one place. This is the leaf the reference solver's automatic refund sweep
  spends, and because it has no deadline to wait for, the sweep pushes it as
  soon as a swap is refused rather than at `refund_locktime`. (A swap quoted
  with no client refund key gets the three-leaf script instead, whose refund
  IS timelocked — there the sweep still waits.) The same leaf is what the
  self-payment exception uses to refund a terminally failed payment the moment
  it fails.
- **timelocked non-interactive refund** — Arkade server + emulator covenant
  key ONLY, after `refund_locktime`. Neither the client NOR the solver signs —
  the only refund tier needing no participant at all. Same covenant-tweaked
  cosigner key as **non-interactive refund** above (derived once, shared by
  both leaves, so the two always agree on where the refund goes), but
  timelocked rather than immediate and reachable without the solver's
  cooperation. THE NINTH LEAF — see the note above this list for when it is
  and is not present on a given quote.
- **refund without receiver** — client + Arkade server, after
  `refund_locktime`. The timelocked backstop: no solver signature, no
  emulator — just the trader's own key and the server. (Roles inverted on
  the receive corridors, this same leaf is the SOLVER's recourse, and it is
  what the reference solver's receive-leg refund actually spends.)
- **refund collaborative** — client + solver + Arkade server, immediate, no
  timelock. All three agreeing to cancel right now rather than waiting out
  `refund_locktime`.
- **refund without server** — client + solver, behind a CSV, no server. The
  middle rung: the Arkade server is gone or censoring, but the solver is
  still reachable and willing to cooperate.
- **refund unilateral** — the client alone, behind its own (longest) CSV.
  Needs nobody — not the server, not the emulator, not the solver. The
  client's last-resort recourse if everything else is unavailable or
  censoring.
- **non-interactive claim** — preimage + Arkade server + emulator covenant
  key, pinned to the solver's own `receiver_pk_script` instead of the
  client's refund destination. Lets a claim be pushed without the solver
  being online. Marginal for this corridor's always-on solver — but it is
  exactly the leaf the receive corridors need, where the claiming party is
  the (possibly offline) client. An external service can push the claim on the client's behalf.
- **unilateral claim** — preimage + solver alone, behind a CSV. The solver's
  recourse if the Arkade server disappears after paying the invoice. (The
  leaf exists; the unroll/exit flow to spend it is not yet implemented — a
  censoring Arkade server after payment is the one unmitigated loss.)

Any client reconstructing the address must derive all eight (nine once the
solver has deployed the leaf above) identically (the merkle root commits to
every one, spent or not), or the address will not match. The reference
client's derivation is `examples/lib/swap-client.mjs`'s `deriveLockup`.

Rows quoted without a client refund key — the reference CLI's own
`quote`/`send` self-test commands take this path, no wire family does —
commit to the older three-leaf program instead: **claim**, **unilateral
claim**, and a timelocked **refund** (server + covenant key, anyone can
push, after `refund_locktime`). None of the client-cooperative leaves exist
there.

##### 7.1.1.2 The `unified-htlc-v1` lockup: `UnifiedHTLC`, nine leaves

Under `unified-htlc-v1` each leg uses
`UnifiedHTLC` from `@arkade-os/sdk`, artifact `codeHash`
`sha256:7083c06cdf430682c923fd759ef23bb114dd74a74285d84b54d33bd26ea13d1b`.
As in § 7.1.1.1, `receiver` claims with `P`, `sender` is refunded, and the six
signature leaves keep their roles. In the three covenant leaves the Arkade
server and the emulator covenant key become one key, `X` tweaked by the leaf's
covenant:

| leaf                                  | needs                                             | § 7.1.1.1 role                    |
| ------------------------------------- | ------------------------------------------------- | --------------------------------- |
| `claim`                               | `P`, receiver, `X`                                | claim                             |
| `refund`                              | sender, receiver, `X`                             | refund collaborative              |
| `refundWithoutReceiver`               | sender, `X`, after `refund_locktime`              | refund without receiver           |
| `unilateralClaim`                     | `P`, receiver, after `unilateral_claim_delay`     | unilateral claim                  |
| `unilateralRefund`                    | sender, receiver, after `unilateral_refund_delay` | refund without server             |
| `unilateralRefundWithoutReceiver`     | sender, after `refund_without_receiver_delay`     | refund unilateral                 |
| `nonInteractiveClaim`                 | `P`, `t(X, payReceiver)`                          | non-interactive claim             |
| `nonInteractiveRefund`                | receiver, `t(X, paySender)`                       | non-interactive refund            |
| `nonInteractiveRefundWithoutReceiver` | `t(X, paySender)`, after `refund_locktime`        | timelocked non-interactive refund |

On an ordinary spend, both covenants check output `i`, the spent input's
own index. Batch registration proofs must use the first spent input
(index 1 after the proof input) and pay output 0. The covenants reject
delete proofs and registration proofs that mark an onchain output. The
selected payout must be a v1 witness program.

`payReceiver` pays `receiverScript` at least
`max(minClaimSat, inputValue − claimFeeCapSat)`, with `claimFeeCapSat = 0` on
Arkade, plus at least the bound amount of `asset` when one is bound.
`paySender` pays `senderScript` at least the input value. Both carry
the input's assets to output `i` exactly (`OP_TUNNEL` with the assets flag), so
a covenant spend can neither strip assets sent to the lockup nor mix others in.

| `UnifiedHTLC` argument                           | client funds (§ 7.1.1, § 7.1.3)                 | solver funds (§ 7.1.2)                  |
| ------------------------------------------------ | ----------------------------------------------- | --------------------------------------- |
| `sender`                                         | `client_refund_pubkey`                          | `solver_pubkey`                         |
| `receiver`                                       | `solver_pubkey`                                 | `payout_pubkey`                         |
| `operatorKey` (`X`)                              | `signerPubkey` from the client's own `/v1/info` | the same                                |
| `senderScript`                                   | the witness program of `refund_address`         | `solver_refund_pk_script` minus `5120`  |
| `receiverScript`                                 | `receiver_pk_script` minus `5120`               | the witness program of `payout_address` |
| `minClaimSat`                                    | `from_amount`                                   | `to_amount`                             |
| `claimFeeCapSat`                                 | `0`                                             | `0`                                     |
| `asset`                                          | `profile.asset`, absent on these BTC pairs      | the same                                |
| `preimageHash`, `refundLocktime`, the three CSVs | as on the baseline tree                         | the same                                |

`minClaimSat` is the funding the quote expects, so even a lockup funded short pays
its receiver at least `minClaimSat` through the covenant. The quote states it as
`profile.amount` (§ 4.2). Onchain send's L1 HTLC has its own floor
(§ 7.1.3.1). `profile.asset` is
`{ "id": <asset id, § 2>, "amount": <atomic units, § 2.1> }`. The three pairs
this version serves are BTC on both legs, so it is absent and the contract
binds no asset.

Spend rules:

- The Arkade server co-signs the covenant leaves itself, through `submitTx`;
  the standalone emulator plays no part.
- Every co-signed spend, the solver's ordinary `claim` included, reveals in its
  input's `arkadetweak` PSBT field the hash of each covenant it does not run.
  arkd recognises a tweaked key only by a script hash it knows, and refuses a
  tree whose keys it cannot account for. A CSV spend reveals none.
- A negotiated version is exact. § 7.1.1.1's rule of deriving both the eight-
  and nine-leaf shapes serves clients that name no version and does not extend
  to this tree.

#### 7.1.2 `lightning:BTC->arkade:BTC` — implemented today

The client is paid over Lightning and the sats land on Arkade
(`packages/solver-corridors/src/receive/orchestrator.ts`, `packages/solver-corridors/src/wire/lightningReceivePayloads.ts`).

- **request.profile** carries `payment_hash` (`H = sha256(P)`, generated by the
  client), `payout_address` (the client's Arkade address), and `payout_pubkey`
  (the client's x-only receiver key for a collaborative claim). The client can
  include an optional base64-encoded `claim_packet` sealed to a claim service of
  its choice, except under `unified-htlc-v1` (below). The encoded field must contain 1–2048 characters. Omit it for
  a self-claim.
- **Claim packet format** uses a 1-byte type, a 2-byte big-endian length and
  the value for each TLV. The packet includes ciphertext (`0x01`) and the
  claim service's compressed encryption public key (`0x03`). Senders should
  omit the covenant Arkade script (`0x02`) so the solver can add the script
  matching the funded covenant's `taggedHash("ArkScriptHash", script)`
  commitment. Funding carries the resulting bytes as Arkade extension packet
  type `0x04` and the lockup's tapleaf set on its `PSBT_OUT_TAP_TREE`.
  Additional TLVs are preserved. If the solver cannot attach the supplied
  packet, such as bare ciphertext or malformed TLV, it returns
  `unsupported_payload` before issuing an invoice.

- **quote.profile**: `payment_hash` (echo), the hold `invoice` on `H` (its
  expiry SHOULD equal `valid_until`), `lockup_address` (compare-only — the
  solver's derivation of the funding contract) and `solver_refund_pk_script`
  (compare-only — where the solver's OWN refund pins to; a client
  reconstructing the full tree needs it). Amounts: the client pays the
  invoice in full (`from_amount`); the solver funds the lockup with
  `to_amount` — the amount minus this corridor's fee, fixed at quote time.
  On an exact-in request the invoice MUST ask exactly `from_amount`, which
  equals the requested `amount`. A deployment whose backend WRAPS the invoice
  it publishes — asking a routing reserve above the hold it covers — must
  therefore hold correspondingly less and price `to_amount` off that smaller
  hold, or refuse `payable_amount_unmatchable`; it may never pass the reserve
  on as a larger `from_amount`. Exact-out is unaffected: there the client fixed
  `to_amount` and the reserve rides on the solved-up `from_amount`.
- **Fill**: a payer pays the invoice; the incoming HTLC is now **held**, not
  settled. The solver reads `E` — the real deadline by which the held HTLC
  must be settled — **from its Lightning backend for this payment hash. It
  MUST NOT assume a default**: the backend picks `E` and may pick one shorter
  than its documented norm; a hardcoded guess that runs long is exactly the
  case where the solver pays out and cannot collect
  (`packages/solver-core/src/core/receive.ts`).
- **Settlement** begins when the client spends the lockup using the
  collaborative leaf, or its chosen claim service reads the funding extension
  from Arkade and spends the non-interactive leaf. That leaf pins the payout
  to the client's script. The solver reads `P` from the claim witness and
  settles the held Lightning payment with it.
- Funding gates and the refund locktime derivation for this profile are the
  § 9 receive-side invariants.
- **Under `unified-htlc-v1`** the solver funds the `UnifiedHTLC` tree of § 7.1.1.2, roles inverted: the client
  is `receiver`, the solver is `sender`, and `amount` is `to_amount`. The quote
  MUST bind `profile.refund_without_receiver_delay`. The solver extends its
  solo-refund delay as needed to cover the horizon through `refund_locktime`,
  following the same rounding and clock rules as § 7.1.1. The client MUST
  validate this delay and use it to derive the lockup. The solver uses the
  same delay for the invoice's minimum final CLTV delta and persisted swap.
  A claim service pushes `nonInteractiveClaim` through arkd, which covclaimd
  cannot do (§ 6). `profile.claim_packet` MUST therefore be absent: a request
  carrying it is refused `unsupported_payload`, `error_code`
  `invalid_claim_packet`.

#### 7.1.3 `arkade:BTC->onchain:BTC` — implemented today

The client locks Arkade balance; the solver funds a Bitcoin L1 Taproot HTLC
the client claims on-chain (`packages/solver-corridors/src/send/onchainOrchestrator.ts`,
`packages/solver-corridors/src/wire/onchainPayloads.ts`). Same flow shape as 7.1.1: the client derives
BOTH contracts locally (the Arkade covenant is the same tree as § 7.1.1.1 —
eight leaves, nine once the solver has deployed the timelocked non-interactive
refund leaf; the onchain HTLC is a two-leaf claim/refund P2TR,
`packages/solver-rails/src/onchain/htlc.ts`), funds
only its own derivation, and goes offline. The client reveals `P` by
claiming the onchain HTLC — unlike Lightning, nothing reveals it
automatically — and the solver reads `P` off that witness to claim the
Arkade lockup.

- **request.profile**: `payment_hash` (`H`, client-chosen), `payout_pubkey`
  (the client's x-only key — the onchain HTLC's claim leaf), `refund_address`
  (the client's Arkade address, for the covenant's refund leaves),
  `client_refund_pubkey` (the client's own x-only key for those leaves).
  Natural key: `payment_hash`.
- **quote.profile**: `payment_hash` (echo), `htlc_pubkey` (the solver's
  onchain refund key), `htlc_locktime` (the HTLC's CLTV deadline, absolute
  unix seconds — the solver's own refund path), `min_confirmations`,
  `lockup_address` and `htlc_address` (both compare-only, kept distinct),
  `refund_without_receiver_delay` (the covenant's solo refund delay, extended
  where the base ladder is shorter so the solo refund cannot open before
  `htlc_locktime` + 3 h, the solver's last Arkade claim; the client builds it
  into its derivation), `receiver_pk_script` (compare-only —
  the § 7.1.1.1 role it plays on the covenant). Amounts: the client locks `from_amount`; the solver funds the
  HTLC with `to_amount` — the amount minus this corridor's fee, fixed at
  quote time. A quote whose payout would be below the onchain dust floor is
  refused (`pricing_unavailable`), never funded.
- **Under `unified-htlc-v1`** the
  Arkade lockup is the `UnifiedHTLC` tree of § 7.1.1.2 in § 7.1.1's roles,
  with `minClaimSat = from_amount`. The Bitcoin lockup uses the same tree
  with the terms below.

##### 7.1.3.1 The `unified-htlc-v1` Bitcoin lockup

The solver funds `UnifiedHTLC` on L1. The solver is `sender` and the client is `receiver`. The
leaves are those in § 7.1.1.2, and arkd co-signs through `CosignOnchainTx`.
Both-party and receiver-authorized refunds can return the coin before the
absolute timeout with the receiver's consent. The solo refund opens before
the solo claim, so an arkd outage gives the funder the first unilateral spend.

- **request.profile** adds `payout_pk_script`, the client's L1 destination as
  a hex pkScript, and `max_network_fee`, the most the covenant claim may leave
  to fees, in sats as a canonical decimal string (§ 2.1).
  `payout_pk_script` is a derivation input, not a compare-only field:
  `payReceiver` pins it. It MUST be v1 P2TR (`5120` + 32 bytes), else the
  request is refused `unsupported_payload`, `error_code` `payout_not_taproot`
  (§ 10). `payout_pubkey` stays, as `receiver`.
- **quote.profile** adds `htlc_refund_pk_script`, the solver's P2TR refund
  destination, which `paySender` pins. It is compare-only like
  `receiver_pk_script`: a wrong value only hurts the solver. The quote echoes
  `max_network_fee` as a binding field (§ 4.2) and binds `htlc_refund_delay`
  and `htlc_claim_delay`. Both refund CSVs bind `htlc_refund_delay`, and
  the solo claim CSV binds `htlc_claim_delay`. The
  solver chooses both as it chooses `refund_without_receiver_delay`: each is
  the exact BIP68 delay, in seconds and a multiple of 512, in that field's
  encoding. `htlc_pubkey` stays, as `sender`, and `htlc_address` is still the
  compare-only address.

| `UnifiedHTLC` argument                | carrier                                                      |
| ------------------------------------- | ------------------------------------------------------------ |
| `sender`                              | `htlc_pubkey`                                                |
| `receiver`                            | `payout_pubkey`                                              |
| `operatorKey` (`X`)                   | `signerPubkey` from the client's own `/v1/info`              |
| `preimageHash`                        | as on the two-leaf HTLC: HASH160 of `P`, from `payment_hash` |
| `refundLocktime`                      | `htlc_locktime`                                              |
| `soloRefundDelay`, `jointRefundDelay` | `htlc_refund_delay`                                          |
| `claimDelay`                          | `htlc_claim_delay`                                           |
| `receiverScript`                      | `payout_pk_script` minus `5120`                              |
| `senderScript`                        | `htlc_refund_pk_script` minus `5120`                         |
| `minClaimSat`                         | `to_amount − max_network_fee`, which MUST be positive        |
| `claimFeeCapSat`                      | `max_network_fee`                                            |
| `asset`                               | absent; the L1 asset leg waits on `ArkLabsHQ/arkd#202`       |

**Amounts.** `to_amount` is still what the solver funds the HTLC with.
`payReceiver` requires `output_i.value >= max(minClaimSat, inputValue − claimFeeCapSat)`, so
with `minClaimSat = to_amount − max_network_fee` and `claimFeeCapSat = max_network_fee` the
covenant claim pays the client at least the net and leaves at most
`max_network_fee` to miners or to whoever builds the claim. An exact-out client
asks for `to_amount` = its wanted payout + `max_network_fee`. `paySender`
requires at least the input value, so the refund covenant takes nothing from
the coin and its pusher adds the fee. The signature leaves bind no fee; their
signers choose it.

**The ladder is reversed** relative to the Arkade lockup. The client validates
both delays, builds them into its derivation, and refuses a quote that omits
either or breaks any of these:

- `htlc_refund_delay`, the solver's solo refund, is long enough that it cannot
  open within the claim margin of `htlc_locktime`. It is not floored by the
  operator's `boardingExitDelay`.
- `htlc_claim_delay`, the client's solo claim, is greater than
  `htlc_refund_delay`, in the same unit. With arkd withholding every signature
  the solver's solo refund then opens first; in the other order the client
  could unroll and refund the Arkade lockup and still claim L1 later with `P`.
- Both are in seconds on an arkd whose delays are in seconds.

`htlc_locktime`, the contract's `refundLocktime`, stays a timestamp: an arkd on
seconds refuses a block-height one. It MUST fall inside arkd's co-sign window,
since arkd co-signs nothing once the coin's smallest CSV is within its margin
of maturing. A solver MUST allow for the oldest fill it could fund and the
operator's configured safety margin.

The reference solver sets `htlc_refund_delay` to the time from the quote to
`htlc_locktime` plus the claim margin, rounded up to 512 seconds, and
`htlc_claim_delay` two hours above it. It treats its solo refund as open at
`htlc_locktime + htlc_refund_delay`, the latest it can open for a fill that
confirmed by `htlc_locktime`, and derives `refund_locktime` and the lockup's
solo refund from that time instead of from `htlc_locktime`. It refuses to
fund inside the claim window before `htlc_locktime`, and sends its solo refund
`htlc_refund_delay` after it sees the fill confirm, however late that is. A
fill that is broadcast in time and still unconfirmed is reported to the
operator, as on the two-leaf HTLC, with two times: the last confirmation that
leaves the solo refund room to confirm before `refund_locktime` less the claim
window, and the last after which the solo refund cannot open before
`refund_locktime`. The operator bumps the fill or pays for it with a child:
that is how this solver resolves a late fill. A spend through a refund
covenant, which any party may broadcast, is recorded as the refund once it
confirms. One still unconfirmed when the solo refund is due is replaced with
the solo refund, so a claim cannot replace it after `refund_locktime`. A
covenant refund paid offchain through a batch registration is reported to the
operator.

Before serving this version, the solver MUST bound when the L1 fill can
confirm. Both the Arkade-side absolute refund and its earliest solo refund
must give the solver time to confirm its L1 solo refund after that bound,
with reorg headroom. The Arkade lockup must remain claimable over that window.
If a fill runs late, the solver or its operator must resolve the outstanding
funding transaction before relying on that bound. A solver unable to meet these
requirements does not serve this version.

The solver still reads `P` off the client's L1 claim and claims the Arkade
lockup with it. No claim packet exists for that L1 claim yet (§ 12).

#### 7.1.4 `onchain:BTC->arkade:BTC` — not served

Not served by this solver. Non-interactive boarding is the intended
replacement for moving onchain BTC into Arkade.

**Normative timelock-ordering invariant** for every client-funded HTLC-class
profile:

> The client's refund path opens **last**. The cross-side timeout, plus a
> safety margin, MUST fall strictly before the client's `refund_locktime`.

This is the generalisation of the send leg's rule (worst-case Lightning HTLC
lifetime + margin before the Arkade refund opens, `refundLocktimeFor` in
`packages/solver-core/src/core/send.ts`; the onchain send leg's `htlcLocktimeFor` /
`onchainRefundLocktimeFor` in `packages/solver-core/src/core/onchainSend.ts` are the same rule
with the onchain HTLC's CLTV standing in for the Lightning lifetime): the
solver is exposed between paying the cross side and claiming the client's
lockup, and the client's escape hatch must not open while the solver's
outbound commitment can still be live. For solver-funded contracts the
mirror applies (§ 9: the solver's refund opens before the cross-side
deadline `E`, minus a settle margin).

#### 7.1.5 `arkade:BTC<->ethereum:<asset>` — forward spec

Same flow shape as 7.1.1–7.1.3: hash-locked contract on each side, the client
derives locally, funding is acceptance, the preimage settles both.

**Contract.** Boltz `ERC20Swap` (`BoltzExchange/boltz-core`). Chosen because it
is deployed and running at volume, has **no owner and no fee mechanism** — so
neither side must trust an admin key — and its `claim` takes a **`bytes32`**
preimage, hashed `sha256(abi.encodePacked(preimage))`. That is the same digest
Lightning uses, which is what lets one preimage span both legs, with no text
encoding anywhere on the path.

Not chain-specific: the contract is addressed by configuration, so any
EVM-compatible chain that hosts a deployment can serve this profile.

**No on-chain lock record.** `ERC20Swap` stores `mapping(bytes32 => bool)` — a
bare flag keyed by the hash of every lock parameter, in this order:

```
keccak256(abi.encode(preimageHash, amount, tokenAddress,
                     claimAddress, refundAddress, timelock))
```

`abi.encode`, so addresses are LEFT-padded to 32 bytes; `encodePacked` yields a
plausible key that matches nothing. **Both sides must retain all six values** —
neither party can recover a lock from the chain without them, and a lock that
cannot be addressed can be neither claimed nor refunded.

**The two directions do not carry the same fields**, because every role
reverses with them. Natural key: the payment hash. Common to both quotes:
`payment_hash` (echo), `evm_contract_address`, `evm_chain_id`,
`min_confirmations` and `min_age_seconds` (see acceptance), and
`lockup_address` (compare-only — the solver's derivation of the Arkade
covenant).

`arkade:BTC->ethereum:<asset>` — **the client funds the Arkade covenant**, so
it holds that side's refund role and names where it takes the tokens:

- **request.profile**: `payment_hash` (client-chosen), `evm_claim_address`
  (the client's chosen EVM destination, which receives the claimed tokens),
  `refund_address` (the client's Arkade address) and `client_refund_pubkey`
  (its x-only key, for the covenant's client-side refund leaves).
- **quote.profile**: adds `evm_timeout_block` (a **block height**, see below),
  `receiver_pk_script` (compare-only, the § 7.1.1.1 role: the client's local
  reconstruction must fill in the `nonInteractiveClaim` leaf to compute a
  matching merkle root, and only the solver knows that value), and
  **`evm_refund_address` — the SOLVER's EVM address**, for which see below.
- Exact-in only (`amount_side: "from"`): the two legs are different assets, so
  exact-out would mean inverting a fetched, rounded, directional rate.

**`evm_refund_address` is the SOLVER's on this leg, and the client cannot
settle without it.** Every EVM address field in this section names a ROLE, not
a party: `evm_claim_address` is whoever claims, `evm_refund_address` is whoever
the contract refunds. On this corridor the solver locks, so the solver holds
the refund role — the mirror of `ethereum:<asset>->arkade:BTC`, where the
client locks and sends its own `evm_refund_address` in the REQUEST. That
symmetry is easy to miss, and missing it is how this field came to be omitted
from the quote in the first place: the name reads as "the client's" on both
legs until you notice what it actually tracks.

A client needs it for **two distinct purposes**, and neither is optional:

1. **It is the sixth field of the swap hash.** `ERC20Swap` stores no per-swap
   struct — it keeps `mapping(bytes32 => bool)` keyed by
   `keccak256(abi.encode(preimageHash, amount, tokenAddress, claimAddress,
refundAddress, timelock))`. With five of the six a client cannot compute the
   key, so it cannot read `swaps(key)` to prove the solver ever locked, and has
   no way to check the lock before parting with its preimage.
2. **`claim` takes it as an explicit argument.** In
   `claim(bytes32,uint256,address,address,uint256)` the caller is the claimer,
   so the contract reads `claimAddress` from `msg.sender` and must be told the
   other side. Without this value the client cannot construct the claim call at
   all.

A solver serving this direction MUST send it. Note for implementers of this
spec other than the reference solver — solverd's Go side in particular — that
this field is required on the send quote and is not optional for interop: a
quote without it is one no client can settle.

`ethereum:<asset>->arkade:BTC` — **the solver funds the Arkade covenant**, so
the client must hand over the keys that pin the payout to it, exactly as
§ 7.1.2 does:

- **request.profile**: `payment_hash`, `evm_amount` (atomic units of the token
  the client locks — the amount lives in the profile rather than the
  envelope's `amount`, because it is not denominated in sats), `evm_timeout_block`,
  `evm_refund_address` (where the client's own EVM refund goes), and the
  Arkade-side claim keys **`payout_address`** (the client's Arkade
  destination) and **`payout_pubkey`** (the covenant's `receiver` signing key
  — the same pair the Lightning receive profile asks for, because both
  carry the same covenant). The token is named by the `pair`, so it is not
  repeated in the profile. There is deliberately **no `claim_packet`**: this
  profile uses the client's collaborative claim for the Arkade payout.
- **quote.profile**: adds `evm_claim_address` — the SOLVER's EVM address, and
  a value the client MUST use as `claimAddress` when it locks — and
  `solver_refund_pk_script` (compare-only), which is the leaf this direction's
  client cannot supply for itself: the roles are exchanged, so what it cannot
  know is where the solver's own refund goes.
- Exact-in only here too, and the envelope carries it differently: `amount_side`
  is `"from"` and the envelope's **`amount` is omitted entirely**, because what
  the client gives is a token quantity and `amount` is a JSON number — exact
  only to 2^53−1, which at 18 decimals is 0.009 tokens, rounded inside
  `JSON.parse` before any validator could see it. `evm_amount` carries it as a
  decimal string instead (§ 2.1). This is the one place an EVM profile is
  narrower than its § 7.1.2 sibling, which accepts **either**
  `amount_side` and always carries `amount`: on that corridor both legs are
  sats, so exact-out is a subtraction, while here it would mean inverting a
  fetched, rounded, directional rate.
- **status.profile** (both directions): `payment_hash`, the EVM lock's
  transaction hash, the Arkade lockup txid, `failure_reason`, and — in
  `settled` only — `preimage`.
- **request.profile**: `refund_address` (the client's Arkade address),
  `client_refund_pubkey`, and — for the `ethereum:<asset>->arkade:BTC`
  direction — the client's `evm_refund_address` and the `token_address` it is
  locking. Natural key: the payment hash.
- **quote.profile**: `payment_hash` (echo), `evm_contract_address`,
  `evm_chain_id`, `evm_timeout_block` (a **block height**, see below),
  `evm_claim_address` (whichever side claims on the EVM leg),
  `min_confirmations` and `min_age_seconds` (see acceptance), plus the Arkade
  side's usual `lockup_address` / `receiver_pk_script` for the direction that
  has one.
- **status.profile**: `payment_hash`, the EVM lock's txid, the Arkade lockup
  txid, `failure_reason`, and — in `settled` only — `preimage`.

**Timeouts are block heights, and the ordering is directional.** `ERC20Swap`
denominates its timeout in `block.number` while every deadline in this protocol
is unix seconds. Converting requires a per-chain block cadence, and the safe
direction differs by use: reading someone's timeout assumes the FASTEST cadence
(never believe there is more time than there is), sizing your own assumes the
SLOWEST (expire no later than intended). A single averaged constant is wrong for
one of the two.

The `_block` suffix carries that difference in the field name because the two
units sit **adjacent** in the same quote profile, and nothing else distinguishes
them. A client that reads `evm_timeout_block` as unix seconds — the reasonable
guess, since every other deadline here is — measures its recourse window against
a ~5-million-block integer, concludes it has centuries in hand, and skips the
check protecting it. This is the only block-denominated field in the protocol;
treat an unsuffixed deadline as seconds.

Whichever side locks **second** puts its own money at risk and must therefore
hold the **earlier** deadline, with a margin large enough to observe the
counterparty's claim and get its own confirmed:

```
arkade:BTC->ethereum:<asset>   evm_timeout_block + margin <= refund_locktime
ethereum:<asset>->arkade:BTC   refund_locktime   + margin <= evm_timeout_block
```

A quote whose deadlines cannot satisfy both that margin and a usable client
claim window is unserveable and MUST be refused rather than narrowed.

**Who funds first — and therefore whose deadline `evm_timeout_block` is.** The
ordering above is not a preference; it follows from the funding order, which is
fixed per direction and is the single most load-bearing thing an external client
implementer needs from this section:

- `arkade:BTC->ethereum:<asset>`: **the client funds the Arkade covenant
  first**, and funding is acceptance (§ 5). The solver observes that lockup,
  waits out `min_confirmations` and `min_age_seconds`, and only then calls
  `ERC20Swap.lock`. A solver MUST NOT lock before the Arkade lockup is funded
  for the quoted amount. `evm_timeout_block` is therefore the SOLVER's own deadline,
  chosen by the solver and carried in the **quote**; the client reads it to
  check the ordering above and to size its own claim window.
- `ethereum:<asset>->arkade:BTC`: **the client funds `ERC20Swap` first**, with
  the deadline it chose. `evm_timeout_block` is therefore the CLIENT's own deadline,
  carried in the **request**: the solver validates it, derives its own
  `refund_locktime` from it, and refuses outright if the ordering cannot hold
  (an `evm_timeout_block` already inside the margin is not narrowed, it is refused).
  The solver funds the Arkade lockup second, after the same depth-and-age wait.

Here the deadline governs the client's own
refund, on a chain whose cadence the client is the party funding against, so the
client declares it and the solver only holds the power to refuse — which is all
the ordering invariant needs, since the solver picks `refund_locktime` freely
underneath whatever it accepts.

**Acceptance is depth AND age, not depth alone.** A solver MUST NOT treat a
cross-side lock as funded on confirmation count by itself. On a rollup the
sequencer issues a receipt in 1–2 seconds and a lock may be many confirmations
deep in that sequence while the L1 posting it depends on has not finalised —
twelve confirmations on a 250 ms chain is three seconds of protection. The quote
therefore carries both `min_confirmations` and `min_age_seconds`, and the
observing side waits for the **later** of the two.

**The claim is the receipt, as elsewhere in this class**, but it is an event
rather than a witness: claiming emits
`Claim(bytes32 indexed preimageHash, bytes32 preimage)`, and the counterparty
learns `P` by watching for that log. A log is untrusted input — anyone may emit
that shape from another contract, and the indexed topic is attacker-chosen — so
the observer MUST verify `sha256(preimage)` against the hash it locked against
before acting on it.

**Client migration.** In both EVM directions, `profile.evm_contract_address`
now includes the `0x` prefix. Remove any unconditional prefix added by the
client. For older solvers, add `0x` only to a bare string of exactly 40 hex
digits. Validate the resulting address against the expected deployment.

**Gas and settlement.** The client funds a single refundable Arkade covenant
for exactly `from_amount` on a send. There is no separate payment to the
solver. Setting `rails.evm.<chain>.gasTokenSats` to a positive integer adds
a fixed gas component to the quoted flat fee in both directions. The response
discloses it as `profile.solver_gas_sats`. It is already reflected in
`to_amount`. Omitting the setting preserves the existing fee policy. Each
quote stores its own terms through restart and later configuration changes.

For a native gas token with 18 decimals, the operator sets its value in sats.
A send budgets four calls for a possible allowance reset, approval, lock
and timeout refund. A receive budgets one claim. The optional send allowance
covers the client's own claim. The solver rounds up once using
`ceil((calls × gasLimit + claimGasLimit) × maxFeePerGasCeiling × gasTokenSats / 10¹⁸)`.
Use zero for the claim limit on receives and ordinary sends. The percentage
fee applies to the full input value. The price includes headroom, so it can
exceed actual gas. Operators must refresh the rate, reserve gas for recovery
and account separately for retries and any additional rollup fees.

**Arkade to EVM.** Reconstruct the covenant locally and check the deployment,
net token amount and deadlines before funding. Use a fresh secret. Before
revealing it, verify the exact EVM lock including its beneficiary, amount,
refund address, hash and timeout, with the required depth, age and enough
time and gas to claim. Withhold the secret if the solver never funds. After
the Arkade deadline the client can recover the entire amount with the
operator and its own refund key. If the client abandons a funded swap,
the solver recovers the tokens after the earlier EVM timeout and bears the
network gas and any native allowance.

**Direct claims from zero ETH.** The operator may set `claimGasLimit` for
native solver funding on a compatible Boltz ERC20Swap deployment. This
requires both `gasTokenSats` and `gasRiskBudgetSats`. There is no additional
request parameter. The quote adds the decimal string `profile.claim_gas_wei`,
equal to `claimGasLimit × maxFeePerGasCeiling`. Check the token's claim gas
requirements before enabling it. An account with no native funds needs
the allowance to cover the full gas limit times the chosen maximum fee,
including any other fees the chain requires.

The solver verifies the full Arkade input, records `locking_evm` and checks
collateral again before broadcasting the payable lock. It uses
`lockPrepayMinerfee(bytes32,uint256,address,address,uint256)` with the exact
quoted value. The contract takes the refund address from the solver signer.
The lock and native transfer to the client's address either succeed together
or revert together. There is no follow-up transfer. The wallet verifies the
allowance and lock, signs the five-argument claim and broadcasts it directly.
The solver watches for the verified claim to learn the secret. Never send
the secret privately to the solver. As with ordinary HTLCs, broadcasting
can disclose the secret even if the transaction fails to confirm.

**Signer rotation.** Pause new quotes and drain outstanding swaps before
rotating the solver's EVM signer. If the signer has changed since the quote,
the solver refuses a pending sponsored lock before approval. Keep the original
signer available for refunds of existing locks.

**Solver risk.** The native allowance is spendable as soon as the token
lock lands. The customer can keep it on abandonment. The operator should
size it for one claim and treat the full allowance plus gas as at risk.
`gasRiskBudgetSats` limits new send quotes across the store. Each live priced
quote reserves its quoted gas cost. Collection or a refusal before entering
`locking_evm` releases it. Unsuccessful swaps that reached `locking_evm` keep
their reservation until 24 hours after their last update. Admission checks
this in the same SQL statement that inserts a new quote. Excess returns
`exposure_cap`. Recovery proceeds even when admission is full. This controls
quoted exposure. Actual network bills can differ. Quotes from before gas
pricing have no gas estimate and are excluded.

**EVM to Arkade.** The customer pays the network for approval, lock and
any refund. The solver pays to collect the token once the client takes the
net sats. A token-only wallet needs native gas to start this direction. Use
direct RFQs because the current discovery card cannot express a flat receive
fee denominated in output sats.

**Local example.** With 100,000 sats in one covenant, a 1,000-sat business
fee and 5,320 sats for solver gas and the allowance, the solver locks
0.02342 WETH and sends 0.00013 ETH for the claim. The client starts at
zero ETH, claims directly, then unwraps 0.0003 WETH to pay for the return
swap. Selling the remaining 0.02312 WETH yields 90,355 sats in the fixture.

`test/e2e/evmGas.e2e.test.ts` runs both directions and checks abandonment by
each side. On a dedicated disposable stack set `EVM_DEMO_MINE_REFUND=1` to
mine regtest blocks and exercise both Arkade refunds. Bitcoin Core's clock is
restored and the mined blocks remain. The test shortens timing for regtest.

### 7.2 Atomic class (`arkade:X->arkade:Y`) — settlement confirmed; served over RFQ today (§ 7.2.1)

Both assets live in the same Arkade, so nothing can be half-done. But the
settlement is **not a co-signed transaction**, which is what an earlier revision
of this section assumed — and that assumption is what left § 12 asking for a
partially-signed-transaction encoding. There is no such encoding.

**The offer IS the contract, and the CLIENT funds it.** The package calls this
_Arkade Intents_, and states the flow plainly: _"The user funds this contract; a
solver fills it through `fulfill`."_ So acceptance here is funding, exactly as it
is for the HTLC class — the client deposits into an `ArkadeProgramScript`
covenant that binds what any spend of it must deliver, and the solver takes the
deposit only by delivering.

The `maker*` argument names below are the FUNDING side's position in the script,
not a product role — the funder is the client here, not a market maker.

**Both ways out are asymmetric, and neither is a bare unilateral broadcast.**

- **`fulfill`** is signed by the **Arkade Service alone**, co-signed only after
  it has executed the covenant — which constrains the spend to pay output 0 at
  least `wantAmount` to `makerWP`. A solver cannot take the deposit without
  delivering. No client signature and no client availability are required,
  which is the sense in which the fill is non-interactive. On the directed
  versions that asset RFQ quotes, `fulfill` also needs the quoting solver's
  signature (§ 7.2.1).
- **`cancel`** is a **2-of-2 of the funder and the Arkade Service**. No solver
  signature is involved, so the refund never depends on the counterparty being
  reachable — but it is cooperative, and it RACES a fill rather than
  pre-empting one. An offer being filled in the same moment is spent by
  `fulfill` first, and the cancel then fails with "no spendable VTXO at the swap
  address", which means the swap completed rather than that anything broke.

**Neither program carries a timelock.** An unfilled deposit keeps its place at
the swap address instead of expiring: no deadline to miss and no `expired` state
to unwind, at the cost of the refund being something the funder asks for rather
than something a clock delivers. That is why this class has no `refund_locktime`
— not because nothing can be refunded.

`@arkade-os/swap`'s `offerVtxoScript` builds it from `swapPrograms.wantBtc` or
`swapPrograms.wantAsset`, bound to:

| argument                                | what it binds                                                               |
| --------------------------------------- | --------------------------------------------------------------------------- |
| `makerWP`                               | the client's witness program — `makerPkScript` minus its 2-byte prefix      |
| `wantAmount`                            | what the spend must pay the client                                          |
| `wantAssetTxid` / `wantAssetGroupIndex` | asset wants only; the txid is pushed **REVERSED**, into internal byte order |
| `server`, `user`                        | the Arkade Service key, and the client's own key                            |

So the covenant enforces _"whoever spends this pays `wantAmount` to `makerWP`"_.
That is why there is nothing to unwind: an unfilled offer was never
half-anything.

- **The solver's spend is the acceptance**, not a countersignature — the same
  shape as funding-is-acceptance in the HTLC class (§ 5), reached differently.
- **The client learns the outcome from the chain.** `classifySpend` reads a
  spend of the offer output as `fulfilled`, `cancelled`, or `indeterminate` —
  the literals as the SDK exports them (`SpendKind`), not the verb forms, so a
  `switch` written against this paragraph has no unreachable branch. No message
  from the solver is required for the client to know what happened.
- **`cancelOffer` is the client's reclaim path**, which is what this class has
  instead of a refund timelock. The quote still carries no `refund_locktime`,
  but the reason is not "nothing can be refunded" — it is that the client can
  withdraw an unfilled offer at will.
- **A registered offer resolves its outputs from the contract repository**
  rather than a direct indexer query; `cancelOffer` documents exactly that, with
  the indexer left as a fallback for offers predating registration. Anything
  reading an offer's funding must go through the same registration or it is
  holding a second view of the chain that nothing else in the process shares.
- The quote's binding fields remain the amounts, `solver_pubkey` and
  `valid_until`, and `offerTermsFromQuote` derives the offer's `wantAmount` from
  the quote's `to_amount` — so the quote precedes the offer rather than
  describing a transaction.
- This class is where the ~30-second `valid_until` windows apply: for a
  cross-asset pair the solver is short the market for the whole window.

**The offer is published by the funding transaction that creates it.** There is
no separate delivery step and no message: `createOffer` returns an EXTENSION
alongside the address, and the funder embeds it in the same send that deposits —

```ts
const o = await createOffer(wallet, ARK, { wantAmount: 1000n, wantAsset })
await wallet.send({ address: o.address, amount: 1000, extensions: [o.extension] })
```

— so the TLV packet rides on chain with the deposit, and a solver reads offers
off the transaction stream with `decodeOffer`. The restore scan does exactly
that, reading the same bytes back off the funding tx.

Two consequences worth stating for an implementer. `createOffer` broadcasts
nothing and is pure derivation, so **nothing exists on chain until the deposit
lands** — and identical offers derive an identical address, which is why the
FUNDING TXID rather than the address identifies a deposit. And the covenant is
registered with the funder's own contract manager before the address is returned,
so the deposit is watched from the moment it arrives.

**Confirmed against `@arkade-os/swap@0.0.9` as shipped** —
`swapPrograms`, `offerVtxoScript`, `classifySpend`, `cancelOffer`,
`offerTermsFromQuote` — rather than designed in this document. The offer packet
is TLV, type `3`, with tagged fields for `swapPkScript`, `wantAmount`,
`wantAsset`, `makerPkScript`, `makerPublicKey`, `emulatorPubkey` and
`offerAsset`; `encodeOffer` refuses a packet naming both a want asset and an
offer asset, or neither.

#### 7.2.1 `arkade:X->arkade:Y` over RFQ — implemented today

Everything above describes the settlement. This describes reaching it by
NEGOTIATION, which is the primary path: § 0 makes RFQ "the standard negotiation
layer for **all** swap corridors: Lightning, cross-chain, and arkade-to-arkade".
The two paths coexist permanently and neither replaces the other. Reference
implementation: `packages/solver-core/src/core/assetRfq.ts` (the decisions),
`packages/solver-corridors/src/asset/assetRfqOrchestrator.ts` (the state
machine), `packages/solver-corridors/src/corridors/assetRfq.ts` (the corridor),
`packages/solver-corridors/src/wire/assetRfqPayloads.ts` (the wire).

**The one difference that matters is WHO NAMES THE PRICE.** On the packet path a
maker publishes an offer at a price of its own choosing and a solver decides
whether to take it; the solver's price gate is a feed and a tolerance. Over RFQ
the client asks first and the solver answers with a **binding, signed price** it
chose, and the client then funds an offer carrying exactly those terms. Nothing
else about the settlement changes: the same covenant, the same `fulfill`, the
same `cancel`.

**The solver remains the TAKER, and this is a money constraint rather than a
convention.** § 7.2 is explicit that "the offer IS the contract, and the CLIENT
funds it", so a solver serving this corridor over RFQ still never publishes an
offer and never funds a covenant. That matters because an offer is a **standing
on-chain commitment with no intrinsic expiry** — it sits at an address while the
market moves, and a rational counterparty fills it only once it has turned
against the writer, which is a free option written to the world. A quote is
neither standing nor on chain: it expires at `valid_until`, and until the client
itself deposits, nothing exists anywhere that anyone could take. A solver MUST
NOT publish standing offers in order to serve this corridor.

**Pairs.** The corridor quotes BTC/asset and pairs of two distinct Arkade
assets. Each asset leg is a literal lowercase 68-hex asset ID per § 2. Two
asset legs require `asset-swap-directed-nonce` or
`asset-swap-directed-nonce-v2`. The covenant binds the payout asset and amount. The solver checks the funded output against the input asset
and amount in the recorded quote before filling.

**Both amount sides.** `amount_side` is `"from"` or `"to"`. § 4.2 gives how
exact-out resolves `from_amount`.

**Amounts are the § 2.1 string form and nothing else.** A JSON number is refused
rather than accepted under the `v: 1` carve-out, because that carve-out is
bounded to assets of 8 decimals or fewer and an Arkade asset's precision is
declared at its own genesis — so losslessness cannot be checked here. This
corridor is new and has no client already sending numbers.

- **request.profile**: `maker_pk_script` (the client's own taproot scriptPubKey,
  34 bytes hex — the covenant's `makerWP` is this value minus its 2-byte prefix,
  and it is where the fill MUST pay) and `maker_public_key` (the client's x-only
  key, the `cancel` path's `user` signer). Both are the CLIENT's position in the
  offer script, which is what makes the swap trustless for it. Natural key:
  `rfq_id` alone, per § 4.5 — this profile has no payment hash.
- **quote.profile**: `offer_address` and `offer_pk_script`, both **compare-only**
  (§ 6). There is **no `refund_locktime`** at top level; § 4.2 already makes it
  HTLC-class only, and § 7.2 gives the reason — neither program carries a
  timelock, so there is no such deadline to name.
- **status.profile**: `offer_address`, `fill_txid` once one exists, and
  `failure_reason`. The receipt here is the **fill txid**, not a preimage: there
  is no hash lock in this class, and `classifySpend` lets the client read the
  outcome off the chain without asking anyone.

**The address is the commitment, which is what removes the need for an accept
message.** `offerVtxoScript` compiles the covenant from `(makerWP, wantAmount,
wantAsset, server, user)`, so BOTH SIDES derive the same address from the quote's
own `to_amount` plus the client's two profile fields — and a deposit funded on
terms the solver did not quote derives a DIFFERENT address, which the solver is
not watching. Neither side has to trust the other's arithmetic. Funding is
acceptance, exactly as in the HTLC class.

The emulator key is the client's own fetch, per § 6's corollary — it is not
carried in the quote. A disagreement between the two sides' emulator keys
surfaces as an address mismatch, which is a refusal to fund rather than a loss.

**Flow.** Client requests → solver quotes and starts watching the address it
derived → client funds that address, embedding the offer extension on the
funding transaction → solver observes the deposit, re-checks its gates, and
spends through `fulfill`, paying the client in the same transaction. The client
may go offline after funding; the fill needs no client signature.

**Contract versions `asset-swap-directed-nonce` and `asset-swap-directed`.** In
both versions, `fulfill` needs a third signature from `taker`, the quote's
`solver_pubkey`, so only the solver
that quoted a deposit can fill it. A third party reading the funding packet
cannot, and `cancel` and the exit leaf are unchanged, so an unfilled deposit is
still the client's to reclaim. The client derives the address with that key, and
the quote echoes `contract_version`. Clients that support both prefer
`asset-swap-directed-nonce`. It commits to `SHA256(UTF8("arkade/asset-rfq-nonce/v1") || hex_decode(rfq_id))`
in the fulfillment covenant. Independent requests with identical trade terms
then derive different scripts. The funding packet carries the commitment for
recovery. The RFQ identifier stays in the negotiation, and reuse of that ID
still refuses as `quote_conflict`. A request naming no `contract_versions` is
refused as `unsupported_pair`, and one naming only versions this solver does not
serve gets `contract_version_unsupported` (§ 10). `asset-swap-v2` is still
derived, but only to settle deposits quoted before this, and a stored
`asset-swap-v3` row reads as an unsupported version and is never derived. Public
offers on the packet path (§ 7.2) are unchanged. The watcher skips packets
directed at another solver and leaves nonce-bearing deposits to the RFQ handler.

To pause new nonce-bearing quotes, remove `asset-swap-directed-nonce` and
`asset-swap-directed-nonce-v2` from `rfq.contractVersions`. Keep a solver build
that can read both versions while existing deposits can still settle or be recovered.

**Contract version `asset-swap-directed-nonce-v2`.** The same nonce covenant,
read with a single operator key. `fulfill` takes the `taker` signature and one
co-signature from arkd on its own key tweaked by `fulfill`. No emulator key
appears in any leaf, so the address does not depend on a co-signer key, and the
solver ignores `profile.emulator_pubkey` for this version. `cancel` and the exit
leaf are unchanged. The solver takes the client's first listed version it
serves, and clients list this one last, so a deployment serving all three gives
it only to a client that names it first. Filling it needs an arkd that
runs Arkade Script in its signer. Against an arkd that cannot co-sign it, leave
it out of the configured version list: its deposit could not be filled and
would stay the client's to cancel.

**Late funding, and who can undo it.** § 5's rule holds: a deposit first
observed after `valid_until` MUST NOT be filled. It bites harder here than on a
same-asset corridor, because the solver is short the market for the whole
window. But the § 5 phrase "and refunded at the contract's refund path" does
**not** describe an action the solver can take: `cancel` is a 2-of-2 of the
FUNDER and the Arkade Service, and the solver holds neither key. So the solver
refuses and stops, and the CLIENT reclaims its own deposit with `cancelOffer`
whenever it likes — which it can always do, needing nothing from the solver.
A solver serving this corridor therefore has no refund sweep and no
operator-forced refund, and their absence is a fact about the covenant rather
than a missing feature.

**Discovery.** A signed solver card can list two distinct Arkade asset IDs and
the enabled RFQ directions when the nonce contract version is available and
`relay.url` identifies the relay that receives directed requests.
Open RFQs use those directions for indicative bids. A client selects a solver
and negotiates the binding quote via directed RFQ. A client that knows the
solver's key, a relay and the pair can also send a directed RFQ when the
market's feed cannot be represented in the card schema.

## 8. Lifecycle

One state vocabulary for all profiles:

```
refused    terms declined pre-contract; no exposure ever existed
quoted     binding terms issued; awaiting funding/fill until valid_until
expired    valid_until passed with no conforming, in-time fill — nothing funded, funded too late, or funded incompletely (any funds observed take the refund path)
funded     the settlement contract is funded (HTLC class only)
filling    the solver's outbound fill is in flight
filled     the outbound fill is no longer in flight; solver collecting (the receipt may not be on disk yet)
settled    both sides done; receipts (preimage) published
refunded   the contract's refund path executed
stuck      exposure exists and progress is impossible without a human
```

Mapping to the reference implementation's store states. Each corridor keeps
its own state machine (its own table, its own names); the mappers live in
`src/wire/*.ts` (`rfqStateFromRow` and siblings). The send leg
(`SendSwapState` in `packages/solver-corridors/src/db/swaps.ts`):

| RFQ state  | send-leg state                                      | note                                                                                                                                          |
| ---------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `refused`  | `refused`                                           |                                                                                                                                               |
| `quoted`   | `quoted`                                            |                                                                                                                                               |
| `expired`  | `refused` (free-text reason, e.g. `lockup timeout`) | the store folds expiry into `refused`, distinguished by the reason                                                                            |
| `funded`   | `funded`                                            |                                                                                                                                               |
| `filling`  | `paying`                                            | Lightning payment in flight                                                                                                                   |
| `filled`   | `paid`, `claiming`                                  | outbound fill no longer in flight, solver collecting; preimage on disk from `claiming` onward (`paid` = payment id known, preimage maybe not) |
| `settled`  | `claimed`                                           | preimage published in the claim witness                                                                                                       |
| `refunded` | `refused` + refund outcome recorded                 | the refund is an outcome fact on the terminal row, not a state                                                                                |
| `stuck`    | `stuck`                                             |                                                                                                                                               |

The other two corridors (`packages/solver-corridors/src/db/receiveSwaps.ts`, `packages/solver-corridors/src/db/onchainSwaps.ts`):

| RFQ state             | Lightning receive                                 | onchain send                           |
| --------------------- | ------------------------------------------------- | -------------------------------------- |
| `quoted`              | `quoted`                                          | `quoted`                               |
| `funded`              | `armed` (client's HTLC held)                      | `funded` (client's lockup seen)        |
| `filling`             | `funded` (solver's lockup broadcast), `refunding` | `funding_onchain`, `refunding_onchain` |
| `filled`              | `claimed`                                         | `awaiting_claim`, `claiming`           |
| `settled`             | `settled`                                         | `claimed`                              |
| `refunded`            | `refunded`                                        | `refunded`                             |
| `refused` / `expired` | `refused` (reason-refined)                        | `refused` (reason-refined)             |
| `stuck`               | `stuck`                                           | `stuck`                                |

The atomic class over RFQ (`packages/solver-corridors/src/db/assetRfqSwaps.ts`):

| RFQ state | asset-RFQ state | note                                                                                                                                                      |
| --------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quoted`  | `quoted`        | terms issued; awaiting the client's deposit until `valid_until`                                                                                           |
| `funded`  | `funded`        | a deposit matching the quoted terms sits at the offer's script. Funding is still how a client accepts here, so the word is exact despite § 8's HTLC gloss |
| `filling` | `filling`       | `fulfill` submitted — the only state in which solver capital is committed                                                                                 |
| `settled` | `filled`        | NOT `filled`: `fulfill` pays the client and takes the deposit in ONE transaction, so there is no interval of "fill landed, solver still collecting"       |
| `expired` | `refused`       | folded into `refused` and distinguished by the reason, as the send leg does                                                                               |
| `refused` | `refused`       |                                                                                                                                                           |
| `stuck`   | `stuck`         |                                                                                                                                                           |

There is deliberately **no `refunded`** state on this corridor. The refund is
`cancel`, a 2-of-2 of the funder and the Arkade Service, which the solver cannot
perform — so an unfilled deposit is the client's to withdraw, and recording
`refunded` would claim an action the solver never took (§ 7.2.1).

Normative solver invariants (both are load-bearing in the reference
implementation and MUST hold in any implementation):

- **Single-writer CAS transitions.** Every state change is a
  compare-and-swap on `(id, expected_from_state)` over a **closed** edge set;
  exactly one writer wins a race, anything outside the edge set fails loudly.
  This is what stops two workers double-paying one invoice and stops any
  retry tool walking a swap backwards into re-paying
  (`LEGAL_EDGES` + `transition()` in `packages/solver-corridors/src/db/swaps.ts`).
- **Stuck-over-silence.** A swap in an exposed state (`filling` onward) that
  cannot make progress MUST escalate to `stuck` — visibly, for a human — and
  MUST NOT be flattened into a generic failure state or silently retried
  forever. `refused` is reserved for swaps that never created exposure.

## 9. Safety invariants

These are **invariants, not tunables**. A deployment that could switch them
off could lose money, so there is no switch (`packages/solver-core/src/core/send.ts`,
`packages/solver-core/src/core/receive.ts`, `packages/solver-core/src/core/onchainSend.ts`). Every gate is **re-evaluated at action time** —
immediately before the irreversible step it guards; quoting, funding and
filling are separated by network waits, and a check that passed at quote time
can be false by the time money moves. A quote-time pre-check is permitted and
the reference does one (`evaluateSendAcceptance`, `packages/solver-core/src/core/send.ts`), but it is
never sufficient. Note how narrow that pre-check is: the ONLY expiry a quote is
refused for is an invoice with no fundable window left at all. A solver SHOULD
NOT impose a quoting floor on invoice expiry beyond that. Shorten `valid_until`
to fit the invoice instead (`lockupDeadlineFor` does exactly this — the funding
window is `min(quotedAt + DEFAULT_LOCKUP_TIMEOUT, invoice_expiry -
MIN_INVOICE_WINDOW)`), because the invoice clock bounds one thing only: whether
the PAYEE still accepts the payment. What guards the money is the payee's CLTV
delta held against `refund_locktime`, and no term of that reads invoice expiry.
A floor there only refuses invoices the solver could have served — the reference
carried two such floors (17 min, and before it 92 min, the latter derived from
`MIN_CLAIM_WINDOW`, which bounds `refund_locktime - now` and says nothing about
the invoice) and both refused ordinary payee invoices.

| invariant                      | value                     | guards                                                                                                                                                                                                                                                                                                                      |
| ------------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MIN_CLAIM_WINDOW`             | 90 min                    | never fill within 90 min of the client's refund path opening. 90 because the refund CLTV matures against **median-time-past** (BIP-113), which lags wall clock by ~1 h on mainnet — a wall-clock margin smaller than the MTP lag is no margin at all. The same figure is the client-side funding gate ("headroom ≥ 90 min") |
| `MIN_INVOICE_WINDOW`           | 2 min                     | never pay a BOLT11 that could lapse mid-attempt                                                                                                                                                                                                                                                                             |
| `MIN_SETTLE_WINDOW`            | 90 min                    | receive direction: never fund unless ≥ 90 min remain before `E`.                                                                                                                                                                                                                                                            |
| `SETTLE_SAFETY_MARGIN`         | 15 min                    | receive direction: the funder's refund opens at least this long before `E`, so funds are recoverable while settlement is still possible                                                                                                                                                                                     |
| `MAX_REFUND_HORIZON`           | 2 h                       | `lightning:BTC->arkade:BTC` only: cap on how long one swap may park solver capital (`refund_locktime ≤ now + 2 h`)                                                                                                                                                                                                          |
| `REFUND_SAFETY_MARGIN`         | 2 h                       | send direction: margin on top of the worst-case cross-side HTLC lifetime before the client's refund opens                                                                                                                                                                                                                   |
| route CLTV budget              | 432 blocks @ 10 min/block | conservative over-estimate of route-added CLTV when deriving `refund_locktime` from an invoice's final CLTV delta                                                                                                                                                                                                           |
| `ONCHAIN_CLAIM_MARGIN_SECONDS` | 90 min                    | onchain send: the client's claim-window floor, doubled into `htlcLocktimeFor` so the client's own `claim_window_too_short` guardrail passes with margin                                                                                                                                                                     |
| `ONCHAIN_ORDER_MARGIN_SECONDS` | 2 h                       | `arkade:BTC->onchain:BTC`: the timelock-ordering margin — the client's Arkade refund opens at least this long after the onchain HTLC's deadline                                                                                                                                                                             |
| `MAX_MIN_CONFIRMATIONS`        | 6                         | cap on the `min_confirmations` a quote may carry                                                                                                                                                                                                                                                                            |
| `ONCHAIN_DUST_SATS`            | 330                       | onchain send: a payout below the taproot dust floor is unquotable (`pricing_unavailable`) and a claim/refund spend that would leave a sub-dust output is refused rather than broadcast; it additionally reserves the refund spend's own fee at quote time                                                                   |

Additionally:

- `refund_locktime` for a client-funded Lightning send is
  `max(now + (final_cltv + 432) · 600 + 2 h, now + unilateral_claim_delay + 2 h)`
  — the second bound covers the solver's server-independent recourse window.
- **Exposure cap.** The solver bounds the sum of amounts across all
  non-terminal swaps and refuses new quotes above it with reason
  `exposure_cap`. This is the only invariant with **no action-time
  counterpart** — it is enforced once, at quote time (each quote is capacity
  the solver may have to honour).
- **Per-corridor policy.** Amount ranges and fees are per corridor in the
  reference implementation (`<CORRIDOR>_MIN_SATS`/`_MAX_SATS`,
  `<CORRIDOR>_FEE_BPS`/`_FEE_FLAT_SATS`, and `<CORRIDOR>_ENABLED` to darken a
  corridor entirely — an unserved corridor refuses `unsupported_pair`); the
  fee lives in the quote's two amounts per § 4.2 and is fixed at quote time.
- **`unified-htlc-v1` onchain sends** (§ 7.1.3.1). Up to `max_network_fee` of the L1 payout may go to miners or
  to whoever builds the claim; the refund covenant takes nothing from the coin,
  and its pusher adds the fee. The L1 ladder holds: `htlc_claim_delay` is greater
  than `htlc_refund_delay`, and `htlc_locktime` falls inside arkd's co-sign
  window. The normative timelock-ordering invariant (§ 7.1.4) is unchanged
  and still governs the Arkade lockup.

## 10. Refusal reasons

Closed set. Solvers MUST emit only these; clients MUST treat any unknown
reason as a generic decline (no retry semantics inferred).

| reason                | meaning                                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `unsupported_pair`    | pair not served (including asset/network combinations the solver does not offer)                                                                                                                             |
| `unsupported_payload` | malformed request, unknown fields, or a profile input the solver cannot serve (e.g. a zero-amount invoice, an undecodable refund address)                                                                    |
| `amount_out_of_range` | outside the solver's min/max for the pair                                                                                                                                                                    |
| `exposure_cap`        | solver at aggregate capacity right now                                                                                                                                                                       |
| `invoice_expired`     | the supplied invoice is expired or expires too soon to swap safely                                                                                                                                           |
| `quote_conflict`      | the `rfq_id` or natural key is already bound to a different or already-progressed negotiation (§ 4.5)                                                                                                        |
| `pricing_unavailable` | the solver cannot price this swap — no market data, or the corridor's configured fee leaves nothing servable at this size (the fee consumes the amount, or the payout would be under the onchain dust floor) |
| `rate_limited`        | the requester has opened too many quotes recently — back off and retry later                                                                                                                                 |

A refusal MAY add client-safe diagnostic fields without changing `reason`:

```json
{
  "v": 1,
  "type": "rfq_refusal",
  "rfq_id": "9f2c…a1",
  "reason": "unsupported_payload",
  "error_code": "invoice_cltv_too_large",
  "field": "profile.invoice",
  "actual": 624,
  "limit": 288,
  "unit": "blocks"
}
```

`error_code` is OPTIONAL and comes from the closed set below. Clients that do
not recognise it MUST fall back to `reason`; response tolerance (§ 1) requires
older clients to ignore every added field. `field` is an OPTIONAL dotted request
path. `actual`, `expected` and `limit` are OPTIONAL integers whose meaning is
fixed by the code; `unit`, when present, is `blocks`, `characters` or `sats`.

| `error_code`                   | client action                                                                                         |
| ------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `amount_side_unsupported`      | use the amount side required by this profile                                                          |
| `contract_version_unsupported` | list a contract version this solver serves for the pair (§ 4.1), or use another solver                |
| `exact_out_unsupported`        | request exact-in terms for this pair (the EVM corridors; the Arkade asset corridor serves both sides) |
| `invalid_amount`               | correct the amount's encoding or value                                                                |
| `invalid_payout_address`       | provide a payout address valid for the requested corridor                                             |
| `invalid_refund_address`       | provide a refund address valid for the requested corridor                                             |
| `invoice_amount_mismatch`      | make `amount` equal the BOLT11 amount, or omit the restatement                                        |
| `invoice_cltv_too_large`       | use another solver or an invoice whose CLTV is within `limit`                                         |
| `invoice_malformed`            | replace the BOLT11                                                                                    |
| `invoice_missing_amount`       | provide an amount-bearing BOLT11                                                                      |
| `invoice_missing_network`      | provide a BOLT11 that names a network                                                                 |
| `invoice_missing_payment_hash` | provide a BOLT11 containing a payment hash                                                            |
| `invoice_missing_timestamp`    | provide a BOLT11 containing a timestamp                                                               |
| `invoice_mixed_case`           | use one Bech32 case consistently                                                                      |
| `invoice_sub_satoshi_amount`   | use an invoice whose amount is a whole number of sats                                                 |
| `invoice_too_long`             | use an invoice no longer than `limit` characters                                                      |
| `invoice_wrong_network`        | use an invoice for the pair's network                                                                 |
| `payout_not_taproot`           | use a v1 P2TR `payout_pk_script`, or request the baseline (§ 7.1.3.1)                                 |
| `unsupported_emulator_pubkey`  | omit `emulator_pubkey`, or on a baseline contract name a server signer key with no cutoff (§ 6)       |

Solvers MUST NOT return free-form diagnostic text, raw request values, backend
errors, inventory levels or pricing configuration in a refusal. Those belong in
operator diagnostics. The structured fields above describe only the requester's
own input and stable public validation bounds.

The reference implementation's internal refusal names map onto the closed set
(`toRfqReason`, `packages/solver-corridors/src/wire/payloads.ts` — anything unrecognised degrades to
`unsupported_payload` rather than leaking a non-spec string):

| internal                     | RFQ v1                |
| ---------------------------- | --------------------- |
| `wrong_network`              | `unsupported_payload` |
| `zero_amount_invoice`        | `unsupported_payload` |
| `invalid_refund_address`     | `unsupported_payload` |
| `invalid_payout_address`     | `unsupported_payload` |
| `payout_not_taproot`         | `unsupported_payload` |
| `invalid_claim_packet`       | `unsupported_payload` |
| `unsupported_payload`        | `unsupported_payload` |
| `invoice_expired`            | `invoice_expired`     |
| `invoice_expires_too_soon`   | `invoice_expired`     |
| `amount_out_of_range`        | `amount_out_of_range` |
| `fee_consumes_swap`          | `pricing_unavailable` |
| `payout_below_dust`          | `pricing_unavailable` |
| `recourse_window_unservable` | `pricing_unavailable` |
| `payable_amount_unmatchable` | `pricing_unavailable` |
| `execution_unavailable`      | `pricing_unavailable` |
| `duplicate_swap`             | `quote_conflict`      |
| `provider_at_capacity`       | `exposure_cap`        |
| `rate_limited`               | `rate_limited`        |

`payout_not_taproot` is specified for `unified-htlc-v1` onchain sends (§ 7.1.3.1) and NOT
yet implemented: no corridor raises it today.

`payable_amount_unmatchable` is the Lightning receive leg's exact-in guard: a
deployment whose backend wraps the hold invoice it publishes could not find a
hold amount whose wrapped invoice asks exactly the requested `amount`. Unlike
`recourse_window_unservable` it is per-request, so a client may retry.

`execution_unavailable` is the EVM send leg's "the payout cannot be prepared
right now": the chain could not be asked for what the claim check needs, or the
payout provider would not hold these terms. The request is well-formed, so it
is `pricing_unavailable`, which a client may retry, and not
`unsupported_payload`.

`recourse_window_unservable` is the one mapping that is a judgement rather than
a rename. It means the operator's Arkade exit delay is too long for any invoice
to carry a final CLTV delta a stock payer will route, so no request on that
corridor can be served until the deployment changes. The closed set has no name
for "unservable as configured"; `pricing_unavailable` is used because the two
alternatives are actively misleading — `unsupported_payload` blames a request
that was well-formed, and `unsupported_pair` contradicts a registry card that
still advertises the pair, inviting a client to drop the solver permanently.
A client seeing it should back off, not rewrite its request.

## 11. Solver implementation checklist

What a from-scratch solver bot needs, in dependency order. Items marked (ref)
have a tested reference in this repo.

1. **Transport** — outbound WebSocket to relays; reconnect arming on **both**
   `error` and `close` with backoff; subscription replay on every reconnect;
   bounded outbound queue for events published while disconnected (ref:
   `packages/solver-transport/src/relay/connection.ts`, killed-and-restarted-broker test in
   `test/relay/websocket.test.ts`).
2. **NIP-44** — encrypt/decrypt kind-24859 content; validate event signatures;
   address by `p` tag.
3. **Strict parsing** — schema-validate requests, reject unknown fields with
   `unsupported_payload`; ignore stray events silently (ref:
   `packages/solver-transport/src/ingress/relay.ts`).
4. **Idempotent store** — UNIQUE on the natural key; duplicate request →
   re-emit the existing quote while `quoted`, `quote_conflict` once the swap
   has progressed; a `refused`/`expired`/`refunded` prior releases the key
   (ref: `packages/solver-corridors/src/db/swaps.ts`, `packages/solver-transport/src/ingress/relay.ts`).
5. **Pricing & validity sizing** — resolve both amounts, fee in the spread;
   size `valid_until` to the pair class (~30 s cross-asset, minutes
   same-asset).
6. **Gates at action time** — the § 9 invariants, each checked immediately
   before the step it guards, clock injected for testability (ref:
   `packages/solver-core/src/core/send.ts`, `packages/solver-core/src/core/receive.ts` — pure functions, no I/O).
7. **State machine** — closed edge set, single-writer CAS transitions,
   crash recovery by re-reading rows (the row is the truth; commit intent
   before every irreversible side effect), stuck-over-silence (ref:
   `packages/solver-corridors/src/db/swaps.ts`, `packages/solver-corridors/src/send/orchestrator.ts`).
8. **Per-profile settlement** — the § 7 mechanics for each pair served;
   derive-locally/compare-only on every contract; preimages only ever read
   from public settlement artifacts. On the atomic class (§ 7.2.1) there is no
   preimage and no timelock: derive the offer covenant from the terms you
   quoted, watch THAT address, and never fill a deposit observed after
   `valid_until` — you cannot refund it, and the client does not need you to
   (ref: `packages/solver-corridors/src/asset/assetRfqOrchestrator.ts`).
9. **Solver card** — publish the signed card as kind 38859, `d` = network,
   and re-send it at least every 30 minutes; list its key in the
   solver-registry as a full card or a pointer (§ 3.1) — an unlisted key's
   card is ignored.
10. **(Optional) Open-RFQ bidding** (§ 4.6) — subscribe by the exact
    advertised directional CAIP-19 pair, price side-effect-free previews with
    the live resolvers and seal each signed-card `rfq_bid` to the broadcast's
    author with the open event reply binding. One bidder shares the configured
    work budget across directions and refreshes subscriptions every thirty
    seconds. The directed path is unchanged (ref:
    `packages/solver-core/src/core/openRfq.ts`,
    `packages/solver-transport/src/ingress/openRfq.ts`).

## 12. Open questions

- **Kind numbers.** `24859`, `24860` and `38859` are provisional; final
  numbers — and the open-RFQ `t`-tag convention — need coordination (and
  possibly a NIP). The RANGES are settled and should survive whatever numbers
  are agreed: negotiation is ephemeral, the advertisement is addressable. Only
  the digits are open.
- **Quote bonding.** A quote is signed but costless; whether solvers should
  bond against reneging on observed-in-time funding (and how slashing would
  work) is open. Indicative open bids (§ 4.6) are not executable commitments;
  the subsequent directed quote is the binding artifact.
- **Atomic-class fill format — the encoding question was the wrong question.**
  There is no partially-signed transaction and no `rfq_fill` — the message does
  not exist, and `@arkade-os/swap@0.0.9` never constructs one. The CLIENT funds
  an `ArkadeProgramScript` covenant binding `makerWP` and `wantAmount`,
  publishing the offer packet as an extension on that very funding transaction;
  a solver reads it off the transaction stream and fills it through `fulfill`,
  which the Arkade Service signs alone after executing the covenant. Refund is
  `cancel`, a 2-of-2 of the funder and the Service, with no timelock (§ 7.2).
  **Resolved since**: a solver does NOT publish offers of its own. Serving this
  class over RFQ (§ 7.2.1) gets the solver a price it chose without one, because
  the client funds an offer carrying the quoted terms — where a published offer
  would be a standing on-chain commitment with no expiry, i.e. a free option.
- **Canonical Ethereum HTLC contract — RESOLVED for 7.1.5**: Boltz
  `ERC20Swap`, addressed by configuration so any EVM chain can serve it. Still
  open: whether a published third-party audit is required before mainnet.
  Neither surveyed candidate has one — Boltz is battle-tested by volume, the
  alternative ships only automated analysis and says itself that it "should
  undergo professional security audit before use in production with significant
  funds". **This one is gated, not deferred**: an operator MAY enable an EVM
  corridor on mainnet before the question is answered, but only with the
  corridor's `_MAX_SATS` bound (§ 9) set to an amount it would accept losing
  outright to a contract defect, because the aggregate exposure cap does not
  distinguish a corridor's contract risk from any other's. Raising that bound is
  the decision this entry gates, and answering the audit question is what closes
  it. Also open: per-chain `min_confirmations` / `min_age_seconds` norms, which
  cannot be a single figure across chains.
- **Multi-solver fan-out** is resolved by the open-RFQ flow (§ 4.6):
  broadcast, sealed bids, directed close; losing bids expire with no
  notification. Still open from that design: whether a shared bus may
  itself pick the winner (thin-client UX) — that variant needs
  public-and-signed bids so the pick is auditable, i.e. the registry spec's
  dormant quote layer plus a matcher. The § 2 leg-ordering rule for registry
  markets with both or neither side arkade remains separate from open
  discovery, whose directional pair is never sorted.
- **Key separation.** v1 assumes one solver key for transport identity and
  settlement; splitting them (hot Nostr key, cold settlement key) needs a
  binding proof in the card or quote.
- **Cross-corridor asset identity.** § 2 gives each asset one canonical id,
  but the same economic asset has a different native identity on every
  corridor it exists on: an ERC20 contract address on `ethereum`, an Arkade
  AssetId on `arkade`, a 32-byte id on a Liquid-like corridor. Nothing in this
  spec binds those together, so `ethereum:USDT->arkade:USDT` asserts "same
  asset" on the strength of a shared ticker. What is needed is an explicit
  equivalence registry — one canonical asset, a per-corridor native id, and a
  per-corridor decimals — maintained as configuration by whoever operates the
  registry, never derived from chain metadata (§ 2.1). Until that exists a
  solver serving a cross-corridor same-asset pair is trusting its own config,
  and a wrong-issuer id is a swap into a worthless lookalike rather than a
  refusal. A CAIP-19 pair (§ 2.2) removes the shared ticker: each leg names its
  own native id. Whether two native ids are one asset is still configuration.
- **Routing.** § 2 says new corridors and assets extend the registries without
  changing the protocol. That holds for EDGES and not for ROUTES. Every
  message here names exactly one `pair`, so a trade that transits an
  intermediate asset — `ethereum:USDT -> arkade:USDT -> <other>:USDT` — has no
  representation: no route field, no per-leg amounts, no composed
  `valid_until`, and no statement of which party holds an intermediate asset
  if one leg settles and the next does not. Note that a solver holding
  inventory on both edges settles such a trade as TWO contracts, one inbound
  and one outbound, with the middle as a book entry — in which case the
  existing single-pair messages suffice and only the quoting layer needs to
  know a route existed. A representation is needed only where an intermediate
  leg is sub-contracted to a third party, and that case also imports a
  decreasing timelock ladder whose per-hop cost on an Arkade leg is bounded
  below by the operator's own unilateral exit delay. Neither the
  representation nor the ladder is specified here.
- **L1 claim packet for `unified-htlc-v1`.** The client claims the Bitcoin
  payout itself until there is a claim packet for a third-party service.
