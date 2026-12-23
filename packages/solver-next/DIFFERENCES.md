# Where the model decides differently from today's code

The model in this package is compared with production's planners on random rows
and, in the shadow, on live ones. It is meant to decide the same. This file lists
the places where it does not, on purpose.

A difference belongs here only with a reason. One that is not listed is a bug in
the model: the differential tests fail on it, and the shadow counts it as
`different` rather than `onPurpose`.

The tests are the authority. Each entry names the test that pins it, and
`onchainSendVsToday.test.ts` fails if one of its names is missing from this file.

Status: **agreed** means the owner accepted the change of behaviour. **open**
means it is implemented and pinned but not yet accepted.

## Lightning receive

Pinned by `test/next/application/lightningReceiveVsToday.test.ts`.

| Difference                                                                                       | Why                                                                                                                     | Status |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ------ |
| refund open and our output still there: today starts the refund and reads the claim a tick later | Same outcome, one pass apart.                                                                                           | agreed |
| our output is neither spent nor spendable: a refund the server finished cannot have spent it     | A refund id on the row is not proof that our refund landed. Only the wallet's own record of the finished refund counts. | agreed |

## Lightning send

Pinned by `test/next/application/lightningSendVsToday.test.ts` and, on live rows,
by `packages/solver-app/src/ops/sendShadow.ts`.

| Difference                                                                    | Why                                                                                        | Status |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------ |
| a row holding the preimage that opens its hash is claimed, whatever its state | The preimage is the proof of payment. Only a hand edit leaves such a row in another state. | agreed |
| a payment the node returned, found by its hash, ends as refused               | It ends the way the same payment found by its id ends.                                     | agreed |

## Onchain send

Pinned by `test/next/application/onchainSendVsToday.test.ts`. The names are the
test's own.

### The planner says one thing and the orchestrator then does another

The model says in one place what today takes two.

| Difference                                                                                          | Status |
| --------------------------------------------------------------------------------------------------- | ------ |
| a funding sent again after the gates closed is parked: the orchestrator does that after the planner | open   |
| claiming without a preimage fails, as the orchestrator fails it                                     | open   |
| a confirmed refund that anyone may send is recorded at once, not a pass later                       | open   |
| an unconfirmed refund that anyone may send, before ours is due: waits as today does one pass later  | open   |

### A rule checked at the quote is checked again before funding

| Difference                                                                                        | Status |
| ------------------------------------------------------------------------------------------------- | ------ |
| the client could refund alone before the quoted refund: refused as a Lightning send is            | open   |
| the client refund opens under 4h after ours: the order of the timelocks is checked at funding too | open   |
| the batch of the lockup expires too soon: weighed at funding too, not only at adoption            | open   |
| the lockup is no longer the outputs adopted: nothing is funded against it                         | open   |

### Rows only a hand edit produces

| Difference                                         | Status |
| -------------------------------------------------- | ------ |
| a refund not open yet is not sent: it is not final | open   |
| a late claim found while refunding is warned too   | open   |

### Where the approval is asked

`look` asks for the approval before every fill, a resend included.

| Difference                                                            | Status |
| --------------------------------------------------------------------- | ------ |
| a held swap is not sent again either                                  | open   |
| short lockup on a held swap: refused without waiting for the approval | open   |

### The words differ, the decision does not

| Difference                                                              | Status |
| ----------------------------------------------------------------------- | ------ |
| both windows closed: named by the HTLC, whose refusal is recorded first | open   |
| short lockup with the refund window closed: named by the lockup         | open   |
