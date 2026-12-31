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

### Driven by `advance`

Pinned by `test/next/application/lightningReceiveAdvanceVsToday.test.ts`, which
runs `SwapService.advance` and today's orchestrator over the same table and the
same rails. The names are the test's own. A row coupled to a send swap of ours
is skipped there: the model does not drive it yet.

| Difference                                                                                                       | Why                                                                                                                                 | Leans  | Status |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------ | ------ |
| a row with the preimage put back before its funding by hand: refused as today, then left to a person             | The preimage says the client took our lockup. A refused swap that holds it is not over, so a person looks at it.                    | safer  | agreed |
| an invoice that expired unpaid: cancelled only while the node calls it pending                                   | Today cancels whatever the node holds. A cancel sent to a hold that was paid in the meantime would drop a payment.                  | safer  | open   |
| a funding the wallet did not submit: the lease is given back and the pass throws, in other words                 | The port says "nothing left" with a value, so the wallet's own sentence is not carried. The retry is the same.                      | same   | open   |
| a hold that already reads settled: recorded settled without settling it again                                    | The hold is read before a settle is repeated. Today sends the settle again and reads only when that fails.                          | same   | open   |
| a settle whose answer was lost: read off the node at once, where production reads on its second try              | Same outcome, one pass sooner.                                                                                                      | same   | open   |
| a hold the node calls settled after a settle that failed: recorded settled, where production halts               | Today reads the hold only on a repeated settle, so a first try that fails past the hold's expiry halts a swap that is in fact paid. | bolder | open   |
| a row put back before its funding by hand that still names its lockup: the one on record stays the funding       | Today adopts any output holding exactly the payout. The transaction the row names is the funding, and its claim is answered.        | bolder | open   |
| a row put back before its funding by hand, and a stray output at its lockup: the one on record stays the funding | The transaction the row names is the funding, whatever else reached the address.                                                    | bolder | open   |

Not a class of the test, and deliberate all the same:

- A refused swap whose hold was paid is not cancelled. Today does not cancel it
  either: the payment fails back to its payer when its HTLC expires.
- The note of how much CLTV headroom an armed hold had is not written to the
  event log.
- A lockup that left the Arkade tree is not refunded on Bitcoin by this route yet. The swap is left to a person as soon as its refund is tried.

## Lightning send

Pinned by `test/next/application/lightningSendVsToday.test.ts` and, on live rows,
by `packages/solver-app/src/ops/lightningSendShadow.ts`.

| Difference                                                                                            | Why                                                                                                                                                                                               | Leans  | Status |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------ |
| a row that denies the preimage it holds is claimed, not paid or refused again                         | The preimage is the proof of payment. Only a hand edit leaves such a row in another state.                                                                                                        | bolder | agreed |
| a row set back by hand after its claim is read as claimed, or halts on what is left                   | A claim on record is not undone by a state written over it. What the claim left behind is for a person.                                                                                           | safer  | open   |
| a payment the node returned, found by its hash, ends as refused                                       | It ends the way the same payment found by its id ends.                                                                                                                                            | bolder | agreed |
| a deposit is not handed back while our node holds a payment on its hash that the row has no record of | Before a deposit goes back the node is asked by the hash. Today asks only by the payment the row names.                                                                                           | safer  | open   |
| a payment that failed as it was sent, on a node whose wallet cannot be read: not believed             | A failure is believed only from the node that paid. Today holds a failure it polls to that, and takes the answer of the call that sent the payment as it is.                                      | safer  | open   |
| an invoice our own node issued is refused, not paid                                                   | A swap has two legs and one hash. Today pays it and couples two swaps; that route comes back as one swap before go-live.                                                                          | safer  | open   |
| a lockup unrolled to Bitcoin is left to a person at once, in words of its own                         | Taking it is a spend on Bitcoin, which the model does not make yet. Today waits, or halts later in other words. Met on the onchain send too.                                                      | safer  | open   |
| a swept lockup of a refused swap is left to a person                                                  | Handing it back takes a claim from the operator, which the model does not make yet. Today hands it back in a later pass of its own. No comparison meets it: the rails of the tests sweep nothing. | safer  | open   |
| a deposit handed back on a row that already says someone else took one: the first outcome stays       | The outcome of a refund is written once and not taken back, and the refund's transaction is on record beside it. Only a hand edit makes such a row hand back a second time.                       | same   | open   |
| a payment just sent again is given its minute to show on the node before anything more is done        | Each send is saved before it leaves, and the minute counts from the last one. Today it counts from the first.                                                                                     | safer  | open   |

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

### After our refund of the HTLC

| Difference                                                                                                     | Leans | Status |
| -------------------------------------------------------------------------------------------------------------- | ----- | ------ |
| the lockup goes back after our refund only while a confirmed refund spends the HTLC                            | safer | open   |
| a refund on record whose HTLC now shows the preimage: left to a person once, where production fails each sweep | same  | open   |

### Rows only a hand edit produces

| Difference                                                                                       | Leans | Status |
| ------------------------------------------------------------------------------------------------ | ----- | ------ |
| a refund not open yet is not sent: it is not final                                               | safer | open   |
| a late claim found while refunding is warned too                                                 | same  | open   |
| a refused row with a payout at its HTLC address and no funding on record: nothing is handed back | safer | open   |
| a payout already at the HTLC address of a row not yet funding: taken as the funding              | safer | open   |
| a refunded row a hand took the refund off: the lockup is kept                                    | safer | open   |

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

| Difference                                                                                                                        | Leans | Status |
| --------------------------------------------------------------------------------------------------------------------------------- | ----- | ------ |
| a held swap is not sent again either                                                                                              | safer | open   |
| short lockup on a held swap: refused without waiting for the approval                                                             | safer | open   |
| a held swap under the boarding exit delay: refused without waiting for the approval                                               | safer | open   |
| a held swap that began to fund a lockup another swap took: waits for the approval, where production leaves it to a person at once | same  | open   |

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

### Driven by `advance`

Pinned by `test/next/application/assetRfqAdvanceVsToday.test.ts`, which runs
`SwapService.advance` and today's orchestrator over the same table and the same
rails. It meets the three differences above again, the third also on a funded
row that names a fill transaction: a fill of it that the server does not take
stays started and is parked on the next pass. These two are its own:

| Difference                                                                                            | Why                                                                                                               | Leans | Status |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----- | ------ |
| a fill the server did not take: taken back and the pass throws, where production notes it and goes on | The row ends the same. The model has no note to write to: the error is thrown to whoever advances the swap.       | same  | open   |
| another deposit seen on a pass that does not fill is put on record at once, not when the fill starts  | A swap records what its rail shows on every pass. Today writes the deposit it sees only with the step that fills. | same  | open   |

Not a class of the test, and deliberate all the same:

- A deposit that is short when first seen is refused with that deposit on
  record. Today's row names it too, from the pass before.
- The price a fill is marked at is not written: it is a figure for the books,
  and the model has no market to ask yet.
- Today takes one step a tick, so a deposit is seen on one tick and filled on
  the next. Whatever advances the model decides that pace; the test stops it
  where today stops.

## Where production does not give one answer

The model has to be deterministic: from one row and one reading of the rails it
takes one step. These are the places where production takes different steps on
its different paths, or leaves a row with no step at all. Each needs the owner's
decision before its route is switched to the model.

| Case                                                                                                           | Production                                                                                                                         | The model today                                        | Proposed                                                   | Status |
| -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------- | ------ |
| a lockup claimed in two transactions (more outputs than one spend takes, or one left out as expiring too soon) | one column for the claim: the shared claim path writes the later transaction, the batch path of the Lightning send keeps the first | writes the later one, on every route                   | keep both, once the swap's facts have a table of their own | open   |
| a refused swap that holds the preimage, on any route                                                           | hands the lockup back, or writes it down as taken by someone else                                                                  | halts with a reason of its own, and hands nothing back | do not hand it back, and leave the swap to a person        | agreed |
