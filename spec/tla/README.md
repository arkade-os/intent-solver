# TLA+ models of the swap corridors

Formal models of the solver's five corridors — LightningSend, LightningReceive,
OnchainSend, EvmSend, EvmReceive — checked with TLC. Each module
models the corridor's row as a state machine with N concurrent workers, each
Worker's read separated from its write, and Worker crashes between the store CAS
and the irreversible side effect. The claim under test is the one the TypeScript
itself makes (the module header of `packages/solver-app/src/worker.ts`):
money-safety rests on the store's compare-and-swap alone, not on the in-process
`inFlight` Set, and therefore survives a rewrite with more processes.

## How the source citations work

The modules point at the TypeScript they specify by **stable anchor, not line
number**: a package-qualified path (`packages/<pkg>/src/…`) plus a symbol — a
function, a method, a `case` arm, an exported constant, or one of the EVM
planners' numbered `RULE`s. Several modules bind a short name once in their
header (`plan`, `orchestrator`, `broadcast`) and use it throughout.

A path may also be written relative to a `packages/<pkg>/src/` heading in the
module's own header table — `arkade/wallet.ts` in `OnchainSend.tla` resolves
against the `packages/solver-arkade/src/` heading near the top of that file. The
rule that makes this safe rather than merely short is: **every bare relative
path in a module sits under a group that module's header declares.** That holds
for all of them today, and it is checkable — take each bare `a/b.ts`, join it
to each `packages/*/src/` heading in the same file, and one of them must exist.
A citation that cannot be resolved that way is the bug; add the group to the
header rather than leaving the path dangling.

Line numbers are deliberately absent. They were the previous convention, and
after the workspace split they resolved silently to unrelated code in the same
file: every one sampled landed somewhere other than what its own prose
described. A symbol survives the next refactor, and when it does not it fails
loudly under `grep` rather than pointing somewhere plausible and wrong.

| File | What it is |
|---|---|
| `SwapCore.tla` | Shared machinery: the CAS, the worker/crash model, the clock, the contested-outpoint chain. Header documents traps T1–T4. |
| `LightningSend.tla` | quoted → funded → paying → paid → claiming |
| `LightningReceive.tla` | quoted → armed → funded → claimed → settled |
| `OnchainSend.tla` | The L1 HTLC leg and its mempool race. Timing invariants are conditional on the `(A2) Urgent` assumption — read that note before trusting any timing pass. The send-time `refunded` record is FIXED, so `OnchainSend_UnconfirmedRefund.cfg` mutates a guard the code really ships; `OnchainSend_MempoolRace.cfg` is kept as the residual RBF race, which the fix makes loud rather than silent. Funding pre-commits: the signed tx is recorded with a CAS before broadcast, so the shipped cfgs are green with `FundIsIdempotent = FALSE` and the fund lease has a TTL — `OnchainSend_LeaseStrand.cfg` is green. `_RecordNotCas` and `_RefuseRecorded` show the TTL is safe only while every write that can end `funding_onchain` also requires `funding_tx IS NULL`. |
| `EvmSend.tla` | The planner/shell split and the height-vs-wall margin. F2, F3, F5 and F6 are FIXED, so `EvmSend_BlindScan`, `EvmSend_NoReceipt`, `EvmSend_LockStrand` and `EvmSend_LostRefund` all mutate guards the code really ships. F4, the late lock, is the one still open — `LockLandsPromptly` is an assumption, not a guard, so read the findings before trusting a pass. The shipped watch on a closed row makes a late lock an operator event rather than a silent one; it does not move `NoNetLoss`, and `EvmSend_LateLock.cfg` still fires it. |
| `EvmReceive.tla` | The mirror corridor: the solver funds against a lock it does not control. The parked `refunding_arkade` with an unspent covenant (F4) is a double loss under a patient client. |
| `OfferFill.tla` | Not a corridor and not on `SwapCore`: the fill both asset loops share, fillable (or funded) → filling → filled, with the `fill_phase` latch that makes a walk-back out of `filling` safe and the sweep that resolves a crashed attempt. One row, two processes, crashes, and a process still on the version before `fill_phase`. See [OfferFill](#offerfill-the-fill-latch). |
| `SettlementCoverage.tla` | Shared collateral ownership across send corridors, coverage at dispatch, and verified EVM collection. See [Send settlement coverage](#send-settlement-coverage). |

Bugs the models prove in the shipped TypeScript are named F1... per module in
the module comments (each module numbers its own findings); the ones ranked
highest are tracked as GitHub issues so they outlive this directory.

## Prerequisites

- Any recent JDK (verified on Temurin 25).
- `tla2tools.jar` from the [TLA+ releases page](https://github.com/tlaplus/tlaplus/releases)
  (the `tla2tools.jar` asset). It needs no install — keep it anywhere and put
  it on the classpath.

## Running a model

From this directory (`spec/tla`):

```sh
java -XX:+UseParallelGC -cp /path/to/tla2tools.jar tlc2.TLC -config LightningSend.cfg LightningSend
```

- The positional argument is the **module** (the `.tla` file); the cfg is
  named with `-config`. Almost every cfg here has a different name from its
  module, so give both. Passing `Foo.cfg` positionally makes TLC look for
  `Foo.cfg.cfg`.
- `-workers N` sets the worker count. TLC defaults to **one**, and several of
  these models do not finish there, so each checkpoint records the count and
  the TLC version its figures came from: the older ones used 2, LightningSend's
  use 16.
- **Only a GREEN run has reproducible counts.** It explores the whole state
  graph, so `distinct` and `depth` are properties of the graph (`generated` is
  not — it moves with the worker count). A run that stops at the first
  violation has none: the discovery order varies per run, so quote the
  violated **invariant name**, not the numbers. `LightningSend.tla`'s
  checkpoint comment shows the spread that measuring this produced.
- `-coverage 1` after a green run prints how many times each action fired —
  the check that no action is dead spec.
- TLC writes its state queue and fingerprints to `states/` in the cwd —
  gitignored, and safe to delete at any time; it regenerates on every run.
- Syntax-check a module without model checking:
  `java -cp /path/to/tla2tools.jar tla2sany.SANY LightningSend.tla`

## What the cfgs are

Every module ships one green cfg (`LightningSend.cfg`, …) — the corridor as
shipped — plus scenario and mutation cfgs:

- **Mutation cfgs** (`_Broken`, `_DoubleFund`, `_StaleIndexer`, `_ZeroConf`,
  `_Censored`, `_Overexposed`, …) flip one guard constant to delete one real
  guard — usually a `Break<Guard>`, sometimes a behaviour flag such as
  `FundIsIdempotent` or `IndexerNeverLies`. Each header names the source
  file and symbol the constant abstracts and states the expected violated
  invariant. A spec that stays green when a guard is deleted proves nothing;
  these runs are the evidence the invariants have teeth. The flip is the only
  intended difference, but some cfgs also carry smaller bounds so the flip has
  room to bite — every `LightningReceive` cfg but `_RecourseMargin` and its
  control does, and `LightningReceive.cfg`'s header explains that bound set and
  why it does not launder the results.
- **Control cfgs** (`_BrokenControl`, `_OverexposedControl`) re-run the
  mutation with the guard restored and must be GREEN. The control is what
  makes the paired violation a proof about the guard rather than about the
  constants around it.

Every mutation cfg states its expected verdict in its header — normally an
`EXPECTED RESULT` line, though `OnchainSend_RefundTiming.cfg` says `EXPECTED
TO STAY GREEN` on its first line instead; the per-module green cfgs also say
so in their first line. The modules' checkpoint comments record the per-cfg
results. Read each header to classify the run, and run `_Sim.cfg` files only
with simulation enabled.
After touching a module or any of its cfgs, re-run the module's full set and
confirm every result still matches its header.

**A suffixed cfg is not automatically an expected violation.** Seven carry
neither the bare module name nor `Control` in the filename and are still
documented GREEN — `OnchainSend_RefundTiming`, `OnchainSend_Liveness`,
`OnchainSend_LeaseStrand`,
`LightningReceive_Censored`, `LightningReceive_SettleNotIdempotent`,
`EvmSend_LostPatch` and `EvmReceive_LostSpend`. The last two are controls in
everything but the name. Sweeping the set on the rule "suffix ⇒ must violate"
raises a false alarm on all seven; read the header, not the filename.

## Reading the results

- **Green:** `Model checking completed. No error has been found.` followed by
  the generated/distinct/depth numbers. Paste them into the module's
  checkpoint comment next to the cfg that produced them.
- **Mutation:** TLC stops at the first violated invariant and prints the
  counterexample trace (`Error: Invariant X is violated`, ending in the state
  dump). That early stop is the expected outcome for every cfg whose header
  says so — do not "fix" the spec until it goes away; fix the guard in the
  TypeScript, or accept the finding and track it.
- **Compare the invariant NAME, not just green-vs-red.** Because TLC stops at
  the first violated invariant, and 24 of the 25 cfgs whose header expects
  `NoNetLoss` list `NoSilentLoss` above it in `INVARIANTS`, a regression can
  change WHICH invariant fires while the verdict stays `VIOLATED` and the
  sweep still looks healthy. `EvmSend_LateLock.cfg`'s header records that
  having happened once, in the other direction.
- A liveness violation prints as `Error: The following behavior violates
  property Liveness` with the infinite-cycle suffix marked `<Stuttering>`-free.
  No cfg in the current set violates liveness: the canonical example was
  `LightningReceive_Censored.cfg`, which went GREEN once the covenant's solo
  exit was modelled — its header keeps the history and what still holds of
  the shipped TypeScript.

## Adding a guard or a mutation

1. Each guard has a `Break<Guard> = TRUE/FALSE` constant in the `.tla`; the
   green cfg pins it FALSE and the mutation cfg flips it TRUE. To model a
   newly shipped guard, add its own Break constant where the guarded action
   lives, following the existing pattern.
2. Copy the module's green cfg, change the one constant, and write a header
   saying which line of real code the flip deletes and which invariant must
   fall. If the mutation changes anything beyond a boolean flip (deadline,
   cap, horizon), also ship the paired `_Control` cfg with the guard restored.
3. Only the **relative ordering** of deadlines is modelled, because that
   ordering is all the guards compare (see `LightningSend.cfg`'s header for
   the worked example). Keep that when picking constants.
4. Regenerate the checkpoint: run the green cfg, paste the numbers into the
   module comment, and note the cfg name, flags, and runtime next to them.

Do not, under any circumstances:

- Add `SYMMETRY` — unsound together with the per-swap fairness conditions;
  produces counterexamples whose cycle exists only in the quotient graph
  (trap T4, verified on LightningSend).
- Merge or reorder fairness groups — the split exists for a
  real reason (trap T2).
- Raise the swap/worker counts to look thorough — every finding lives in the
  read / side-effect / CAS interleaving, which is fully reachable with two
  workers on one row inside a single tick. Bigger models cost hours and add
  no interleavings.

When the TypeScript changes a guard the specs cite, update the model, the
cfg headers' references, and the checkpoint comment in the same commit. If
you rename a cited function, `grep` the symbol across `spec/tla/` — that is
what the anchors are for.

## OfferFill: the fill latch

`fill_phase` marks how far an attempt holding a `filling` row got: `selecting`
(nothing sent), `submitting` (set by one compare-and-swap right before
`fillOffer`, after which arkd may have the fill), or NULL (written by a version
that predates the column). A walk-back and the sweep's recovery move only a
`selecting` row and clear the phase; anything else is escalated to `stuck`.

A `submitting` row has one exception, and only because arkd answered: a
submission it REFUSED with `VTXO_ALREADY_SPENT` accepts nothing, so that row
provably never spent. It ends terminal when the refusal named the deposit
(someone else took it) and walks back to re-select when it named one of our own
coins. The proof is the whole licence — `_RejectedProof` is what happens
without it.

```mermaid
stateDiagram-v2
    state "filling · selecting" as selecting
    state "filling · submitting" as submitting
    state "filling · no phase" as legacy
    [*] --> ready
    ready --> selecting: Claim [CAS state = ready]
    selecting --> submitting: Mark [CAS phase = selecting]
    selecting --> ready: revertUnsubmitted [CAS phase = selecting, clears it]
    selecting --> stuck: fail [plain throw, or the budget is spent]
    submitting --> filled: Finish [after Submit]
    submitting --> stuck: fail [fillOffer threw] / Recover [crash]
    submitting --> refused: ResolveRejected [arkd refused, deposit spent]
    submitting --> ready: ResolveRejected [arkd refused, our own coin spent]
    legacy --> stuck: Recover [an older version may have sent]
    ready --> refused: Expire
    filled --> [*]
    stuck --> [*]
    refused --> [*]
```

`NoDoubleFill` fails if any one of these is removed: the phase condition on the
latch (`_NoLatch`), the phase condition on the walk-back (`_RevertGuard`),
clearing the phase on a walk-back while an older process is still running
(`_RevertReset`, with `_RevertResetControl` green), and escalating rather than
walking back a phase-less row (`_LegacyReverted`, with `_Upgrade` green).
`_NoRecovery` is the hole the recovery closes: a process that dies between the
claim and the walk-back leaves the row `filling` forever (`FillingResolves`).
`_LateTypedControl` stays green: once the walk-back requires `selecting`, a
typed refusal raised after the submission finds nothing to move.

`_RejectedProof` is the new one, and it prices the classification: claim a
rejection over a submission arkd may have TAKEN — which is what matching on the
message prose, or on an outpoint list naming the deposit beside one of our own
coins, amounts to — and `NoDoubleFill` falls. `_RejectedGuardControl` is green
and that is itself the finding: dropping `fill_phase = 'submitting'` from the
two rejected exits is NOT observable, because the latch already decides who can
reach a rejection, so unlike `_RevertGuard` one phase earlier that guard is
symmetry rather than necessity.

The cfgs carry `EXPECTED RESULT` headers that the tla-model skill's `sweep`
also reads; run them from this directory like any other module, or sweep a
directory holding only the `OfferFill*` files.

## Send settlement coverage

Two send rows share one lockup script in `SettlementCoverage`. A single
owner persists across worker pauses and resumes. The prepared row carries a
bounded set of equal-value funding units. The EVM row can record several
receipts, and a unit contributes to the total only once.

```mermaid
stateDiagram-v2
    [*] --> Quoted
    Quoted --> Reserved: acquire the script's owner
    Reserved --> Prepared: record eligible inputs
    Prepared --> Dispatched: recheck the recorded coverage
    Prepared --> Refused: prove dispatch has never happened
    Dispatched --> Dispatched: confirm disjoint collected inputs
    Dispatched --> Complete: full EVM amount confirmed
```

The `prepared` state represents the portion of `locking_evm` before a lock
submission. The model tracks dispatch separately to check guarded refusal.
`Dispatch` abstracts the final coverage observation and handoff, and receipt
verification is an input. The model tracks which inputs a receipt can credit.
It has no refund deadline or delayed indexer observations, so it cannot check
whether a journaled attempt can be replayed as inputs age or must remain
pending after the deadline. The EVM send tests cover those retry decisions.

| Configuration | Invariant checked by the guard |
| --- | --- |
| `_Ownership` | `ExclusivePayout` |
| `_Cover` | `PayoutRequiresLiveCover` |
| `_Collection` | `CompleteRequiresFullCollection` |
| `_Refusal` | `RefusalRequiresUnsent` |

Run `SettlementCoverage.cfg` with TLC for exhaustive safety checking. Each
mutation cfg turns off one guard and is expected to violate the named
invariant. `_Sim.cfg` widens the bounds to four rows and uses TLC simulation.
