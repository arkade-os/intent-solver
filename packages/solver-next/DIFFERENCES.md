# Where the model decides differently from today's code

The model in this package is compared with production's planners on random rows
and, in the shadow, on live ones. It is meant to decide the same. This file lists
the places where it does not, on purpose.

A difference belongs here only with a reason. One that is not listed is a bug in
the model: the differential tests fail on it, and the shadow counts it as
`different` rather than `onPurpose`.

The tests are the authority. Each entry names the test that pins it, and
`onchainSendVsToday.test.ts` fails if one of its names is missing from this file.

Each entry says which way it leans:

- **safer**: the model refuses or waits where today's code acts. The worst it
  can do is turn down a swap that would have gone through.
- **same**: the same outcome, at another moment or in other words.
- **bolder**: the model sends value or ends a swap where today's code would
  not. These need research and the owner's explicit yes.

Status: **agreed** means the owner accepted the change of behaviour. **open**
means it is implemented and pinned but not yet accepted. A `safer` entry is
accepted once live rows show what it costs: how many swaps that went through it
would have turned down. Nothing listed here acts on a swap until its route is
switched to the model.

## Lightning receive

Pinned by `test/next/application/lightningReceiveVsToday.test.ts`.

| Difference                                                                                       | Why                                                                                                                     | Leans | Status |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ----- | ------ |
| refund open and our output still there: today starts the refund and reads the claim a tick later | Same outcome, one pass apart.                                                                                           | same  | agreed |
| our output is neither spent nor spendable: a refund the server finished cannot have spent it     | A refund id on the row is not proof that our refund landed. Only the wallet's own record of the finished refund counts. | safer | agreed |

## Lightning send

Pinned by `test/next/application/lightningSendVsToday.test.ts` and, on live rows,
by `packages/solver-app/src/ops/sendShadow.ts`.

| Difference                                                                    | Why                                                                                        | Leans  | Status |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------ | ------ |
| a row holding the preimage that opens its hash is claimed, whatever its state | The preimage is the proof of payment. Only a hand edit leaves such a row in another state. | bolder | agreed |
| a payment the node returned, found by its hash, ends as refused               | It ends the way the same payment found by its id ends.                                     | bolder | agreed |

## Onchain send

Pinned by `test/next/application/onchainSendVsToday.test.ts`. The names are the
test's own. On live rows `packages/solver-app/src/ops/onchainSendShadow.ts`
counts the ones it can recognise under the same names; the rest it cannot meet,
because the planner decides them without a read the model needs.

### The planner says one thing and the orchestrator then does another

The model says in one place what today takes two.

| Difference                                                                                                 | Leans | Status |
| ---------------------------------------------------------------------------------------------------------- | ----- | ------ |
| a funding sent again after the gates closed is parked: the orchestrator does that after the planner        | same  | open   |
| a funding another pass may be signing waits out its lease: the orchestrator yields there after the planner | same  | open   |
| claiming without a preimage fails, as the orchestrator fails it                                            | same  | open   |
| a confirmed refund that anyone may send is recorded at once, not a pass later                              | same  | open   |
| an unconfirmed refund that anyone may send, before ours is due: waits as today does one pass later         | same  | open   |

### A rule checked at the quote is checked again before funding

| Difference                                                                                        | Leans | Status |
| ------------------------------------------------------------------------------------------------- | ----- | ------ |
| the client could refund alone before the quoted refund: refused as a Lightning send is            | safer | open   |
| the client refund opens under 4h after ours: the order of the timelocks is checked at funding too | safer | open   |
| the batch of the lockup expires too soon: weighed at funding too, not only at adoption            | safer | open   |
| the lockup is no longer the outputs adopted: nothing is funded against it                         | safer | open   |

### Rows only a hand edit produces

| Difference                                                                                       | Leans | Status |
| ------------------------------------------------------------------------------------------------ | ----- | ------ |
| a refund not open yet is not sent: it is not final                                               | safer | open   |
| a late claim found while refunding is warned too                                                 | same  | open   |
| a refused row with a payout at its HTLC address and no funding on record: nothing is handed back | safer | open   |
| a payout already at the HTLC address of a row not yet funding: taken as the funding              | safer | open   |

### A refused row that names a funding

Pinned by `test/next/application/onchainSend.test.ts`. Only a hand edit leaves
such a row, and today it is over. Here it is read as still running: the lockup
is not handed back while our HTLC may be out, the HTLC is refunded when its time
comes, and a claim of it is answered.

| Difference                                                                                                | Leans  | Status |
| --------------------------------------------------------------------------------------------------------- | ------ | ------ |
| a refused row that names a funding is still running: its HTLC is refunded, or its claim answered          | bolder | open   |
| a refused row with a signed funding no node has: sent again while every gate holds, else left to a person | bolder | open   |
| a row set back to before its funding that keeps a signed funding: that one is sent, a tick sooner         | bolder | open   |

### Where the approval is asked

`decide` asks for the approval before every fill, a resend included.

| Difference                                                            | Leans | Status |
| --------------------------------------------------------------------- | ----- | ------ |
| a held swap is not sent again either                                  | safer | open   |
| short lockup on a held swap: refused without waiting for the approval | safer | open   |

### The words differ, the decision does not

| Difference                                                              | Leans | Status |
| ----------------------------------------------------------------------- | ----- | ------ |
| both windows closed: named by the HTLC, whose refusal is recorded first | same  | open   |
| short lockup with the refund window closed: named by the lockup         | same  | open   |

## Asset RFQ

Pinned by `test/next/application/assetRfqVsToday.test.ts`. The names are the
test's own. Today's side is the service itself, driven one tick over a prepared
row: this route has no planner to ask. On live rows
`packages/solver-app/src/ops/assetRfqShadow.ts` counts all three under the same
names. The first it recognises on the pass that sees the short deposit, and it
logs a swap that today's later pass fills after all.

| Difference                                                                                               | Why                                                                                                                 | Leans | Status |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----- | ------ |
| a short deposit is refused when it is first seen: today records it as funded and refuses it a pass later | Same outcome, one pass apart. A deposit made whole between the two passes is filled today and is refused here.      | safer | open   |
| the inventory is short and something else stops the fill too: named by the inventory, recorded first     | Refused either way. Today names the lapsed quote or the short deposit instead.                                      | same  | open   |
| a fill not yet submitted on a row that names a fill transaction is parked, not walked back               | Only a hand edit leaves such a row. A transaction on record may have been sent, so nothing is filled a second time. | safer | open   |
