# intent-solver: architecture draft

Grounded in the code of this package after the design debate (decisions in section 11). This is a new solver on the open RFQ protocol, not a migration of `packages/`: it starts fresh and reuses pieces from there where they fit. Unbuilt parts are marked **later**.

## 1. The model in one paragraph

People post **intents**. A **strategy** (a pure function, one per kind of intent) answers an intent with a **plan**: legs of value coming in and going out on rails, tied by a **link** (`hashlock` or `atomic`). When we quote, the plan becomes a **Solution**, our commitment, persisted at once. The client accepts by funding the in-leg contract; there is no accept message. The **solver** quotes with its strategies and drives every solution on every rail: `nextStep()` picks the step and `refusal()` says whether we may not. A swap is one kind of plan among others.

## 1a. Why these abstractions

Today each pair of chains is a corridor in `packages/`: its own state machine, tables, orchestrator and operator refund command. Every money rule is written once per corridor, and so is every fix: the refund that could pay a client twice was fixed in #301, then again in #317 ("a stuck row conflates paid and unpaid outcomes"). In this model, per-pair code disappears; what remains per rail lives in its adapter. Cost grows with rails, not with pairs.

| Abstraction               | What it solves                                | The obvious alternative, and why it loses                                                                                      | Evidence in the code                                                                                                                                                      |
| ------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Intent (a value)          | One input shape for any request               | An intent record with a lifecycle: the intent is the client's and may go to other solvers; our state is our commitment         | No intent table; `swap` and `trade` go through one `quote()`                                                                                                              |
| Strategy, Plan            | Where knowledge of an intent kind lives       | A corridor per pair, each rewriting the money rules                                                                            | `hashlockSwap` (40 lines) quotes five pairs; `atomicTrade` is 20; `propose` is synchronous, so it cannot wait on a rail                                                   |
| Solution, one row         | One consistent record of what we hold and owe | A row per leg, or a stored status: rules read every leg and D1 has no transaction (G4); a stored status goes stale, as in #317 | `position` is computed; the race test pays once                                                                                                                           |
| Leg, 7 states             | One vocabulary for value on any rail          | A named state per corridor step, mixing rail, direction and step                                                               | Three "begun" marks give crash safety; the wire's states are derived (§7)                                                                                                 |
| Link, 2 kinds             | What makes several legs safe together         | A general condition graph: the protocol's two settlement classes (hashlock, atomic) cover every swap                           | `refusal()` branches on the link; `nextStep()` never does; a spike added a third kind (a burn proven to a pool) with one rule and no change to `nextStep()` or the solver |
| Rail, `Observation`       | Keeps each chain's oddities out of the rules  | Rail-native states read by corridor code                                                                                       | No rail name in the domain, the solver or the strategies; block heights and HASH160 stay in the rail                                                                      |
| `nextStep()`, `refusal()` | What to do now, and whether we may            | A handler per state per corridor                                                                                               | Pure functions, played 500 times by the seeded random test against failing, racing and lying rails                                                                        |
| Solver                    | The one place I/O happens, in one order       | An orchestrator, a refund sweep and operator tools per corridor                                                                | Look, decide, save, act; operator commands use the same compare-and-set                                                                                                   |

## 2. Layers and the dependency rule

```
interface        solver-transport (HTTP, relay), admin console, CLI/worker drivers
   |  calls
application      Solver: quote, advance, change; proposals; the ports Rail / Strategy / Solutions
   |  uses
domain           Solution (aggregate), Leg, Link, nextStep(); Intent, Value, Contract (values)
   ^  implements ports
infrastructure   rail adapters, SQL store, executor / LND / EVM / Arkade clients
```

- **Domain** imports no database, clock or rail; its one outside import is the hash function.
- **Application** imports the domain and declares the ports. It holds no rail-specific code.
- **Infrastructure** implements ports and imports domain types. It never decides: a rail answers in `Observation`s and performs acts.
- **Interface** calls application functions and maps their results. `Position`, `Refusal`, halt text and leg write-ahead states never cross it outward.
- The composition root is the only place that knows every concrete class.

## 3. Layout

`packages/solver` (`@arkade-os/solver`). `test/solver/layers.test.ts` holds the dependency rule: domain imports nothing outside itself; ports only the domain; application and infrastructure the domain and the ports, never each other.

```
src/domain/
  error.ts value.ts time.ts   DomainError; Value, RailId, Asset; Time
  intent.ts                  Intent (immutable value)
  solution/leg.ts            Leg, LegTerms, Contract, Observation
  solution/link.ts           Link, hashlock(), unlocks()
  solution/solution.ts       Solution, Plan, Position, Refusal, refusal()
  solution/next.ts           nextStep(): the one decision
src/application/
  solver.ts                  proposals(), Solver.quote / advance / change
  strategies/quoting.ts      what every strategy shares: price, legs, quote window
  strategies/swaps.ts        hashlockSwap, atomicTrade
src/ports/                   rail.ts (Rail), strategy.ts (Strategy), solutions.ts (Solutions, Taken)
src/infrastructure/
  json.ts                    bigints through JSON, for stores
  store/                     SqlSolutionRepository (solver-db's driver), MemorySolutionRepository
src/infrastructure/rails/
  arkade/rail.ts             ArkadeRail: legs in VHTLCs (vhtlc.ark), settled by the executor
  arkade/executor.ts         HttpExecutor, the sealed preimage
  arkade/sdk.ts              wallet, party and chain over @arkade-os/sdk
  bitcoin.ts lightning.ts    L1 over esplora and LND; LightningRail
  ethereum.ts                EtherSwap contract writer
src/interface/
  rfq/wire.ts                the v1 RFQ wire per pair: request -> Intent, Solution -> rfq_quote / rfq_status
  rfq/corridors.ts           each pair as a solver-core Corridor, served by solver-transport (HTTP and relay)
  scheduler.ts admin.ts      advances every live solution; the operator console (halt, resume, abort leg)
  config.ts rails.ts         the deployment's config; the real rails from it
  node.ts cli.ts             the composition root, and `arkade-solver <config.json>`
e2e/                         against a local regtest stack (stack/up.sh): flows, and the node over its wire
test/solver/                 unit, scenario and property tests; world.ts: FakeRail, JSON-round-trip store
```

`interface` may import every layer; the workspace's older packages are reached only from `interface` (the transport, the SQL driver) and from `infrastructure` (the driver's port), as `layers.test.ts` checks.

Reused from `packages/` as they are: `SqlDriver`, `sweep()` and `TickErrorTracker`, the transport, `AdmissionControl`, the durable EVM sender.

## 4. Domain

One aggregate, `Solution`, with its `Leg`s. Everything else is a value.

```ts
interface Intent<Details = unknown> { id; kind; gives: Value[]; wants: Value[]; expiresAt; details }
type LegTerms = InTerms /* collectWindow */ | OutTerms
type Plan = { id; strategy; intents; validUntil } &
  ({ link: Hashlock; legs: (InTerms | OutTerms & { deadline: Time })[] } | { link: Atomic; legs: LegTerms[] })
type Link = { kind: 'hashlock'; hash } | { kind: 'atomic' }
interface Contract { definition: string; arguments: Record<string, string>; address?: string }
type Observation = { state: 'absent'|'returned'|'unknown' } | { state: 'locked'; units?; deadline?; secret? } | { state: 'released'; units?; secret? }

interface Solution { id; intents; link; validUntil; committedAt; legs: Leg[]; secret; closeReason; haltReason }
namespace Solution {
  commit(plan, at): Solution                          // the moment WE are bound
  restore(stored): Solution                           // validates what storage gave back
  record(s, leg, observation, at): Solution           // facts, never backwards; a contradiction halts
  refusal(s, leg, act: 'open'|'collect'|'reclaim', at): Refusal | null
  begin(s, leg, act, at): Solution                    // write-ahead mark; renews an owed late deadline
  bind(s, leg, contract): Solution                    // only on an `opening` leg
  abort(s, leg, at) / close(s, reason) / halt(s, reason) / resume(s)
  position(s): 'waiting'|'secured'|'exposed'|'owing'|'settled'|'unwound'|'lost'|'irregular'
  isDone(s)    isReusable(s)    exposure(s): Value[]    incoming(s)    outgoing(s)
}
const nextStep = (solution, now): Step     // wait | open | collect | reclaim | close | halt
```

Plain readonly data, and the functions on it grouped in a namespace of the same name: `Solution.record(s, …)` returns a new solution, or the same object when nothing changed (the solver saves only on a new one). Namespaces are for the two things with a lifecycle, `Solution` and `Leg`; values (`Link`, `Value`, `Intent`) are plain functions. Storage format is not the domain's: `infrastructure/json.ts` carries bigints through JSON.

Leg states stay seven: `absent, opening, locked, releasing, returning, released, returned`. `releasing` is read by `position`: a collect begun and then our out leg returned must read `irregular`, not `unwound`.

**Invariants the aggregate owns**

1. **Never first.** `open` needs every in leg `locked` with `Observation.units >= value.units` and a deadline the rail showed (an in leg's deadline starts null). An in leg reported `released` short of its value halts: anyone with the preimage can claim a VHTLC, the client included.
2. **Open is the only gated act.** Halt, closed, expiry, `too_late` and owed-means-paid refuse `open` only. The solver adds one more: a pass that could not see a rail opens nothing. `collect` needs only a secret that opens the link; `reclaim` only the leg's deadline.
3. **One exception to "taking is never gated".** When `irregular` (we hold theirs with ours back) we take nothing more: halt once, then wait.
4. **An open is begun once.** Only a certain `abort` (the rail's null, or a person) makes the leg `absent` again.
5. **The contract is on record before the act.** In legs: set once at `commit`, never rewritten. Out legs: rewritten only by `bind` while `opening`, in the same save as `opening`. Rails read the leg's contract, its value and the secret; they choose no step.
6. **Owed means paid.** Past expiry an out leg is opened only once every in leg is `released`. Paid with nothing in flight and an out leg that cannot be opened (closed, or expired without the secret) halts rather than waits.
7. **Shape of a plan.** Value both ways; atomic lives on one rail; every non-atomic leg carries a contract; no two legs share a contract. A hashlock out leg has a deadline: the type of `Plan` says so, and the compiler checks it.
8. **Done means nothing left to take.** `lost` is done only when every leg is final.

`nextStep()` order: done, then irregular (halt once, then wait), collect, reclaim, _halted stops here_, stray open (halt), open, close, expire.

**Invariants the aggregate cannot own** (they span solutions) go to the store: one non-reusable solution per intent (read from `Solution.intents`), one non-reusable solution per (in rail, hash). The float goes to admission.

Not in the domain: an Intent aggregate, event classes, a repository interface beyond the `Solutions` port, height arithmetic, wire states.

## 5. Application

Ports:

```ts
interface Rail {
  id: RailId
  contract(terms: ContractTerms, link: Link): Promise<Contract> // makes the leg payable and refundable; repeatable;
  // throws DomainError('invalid') if it cannot bind
  observe(leg, solution): Promise<Observation>
  open(leg, solution): Promise<string | null> // null only when certain nothing left
  collect(leg, solution): Promise<string> // safe to repeat
  reclaim(leg, solution): Promise<string> // safe to repeat
}
interface Strategy {
  name: string
  propose(intent, now): Plan | null
} // pure, no I/O
interface Solutions {
  add(solution, request: string): Promise<void> // one statement; throws Taken
  load(id): Promise<{ solution; version; request } | null>
  save(solution, version): Promise<number> // compare-and-set; the loser does not act
}
```

Use cases, all on `Solver(strategies, rails, store, now, report)`:

**`quote(intent)`**

1. `load(intent.id)`. If found and past `validUntil` while still `waiting`, run one pass first: it looks at the rails, so a deposit that landed in time is seen, and otherwise closes it. Then, per RFQ § 4.5: a reusable solution (it ended with nothing locked and no secret out) releases its id and hash and the intent is quoted fresh; the same canonical request while still `waiting` re-emits it; anything else is `quote_conflict`.
2. `proposals(intent, strategies, now)` returns `{ plans, faults }`; every fault goes to `report`. Take `plans[0]` (strategy order is the priority).
3. **later:** admission (`AdmissionControl`), committed = out values of every solution not done; `exposure_cap`, `rate_limited`.
4. For a hashlock plan, `await rail.contract(leg, link)` for each leg of the chosen plan only. This is where a Lightning hold invoice is created, a payout invoice is checked against the link, and a VHTLC refund is registered.
5. `Solution.commit`, then `store.add`. On `taken`, go back to 1 once.

Refusals come from here and nowhere else: `unsupported_pair` (no plan, no fault), `unsupported_payload` (a `DomainError('invalid')`), `pricing_unavailable` (any other fault), `quote_conflict`. DomainError text goes to `report`, never to the client.

**`advance(id)`**

One pass on one solution. A scheduler in the interface calls it on every live solution, again and again; none exists yet, and the tests call it by hand.

1. Load.
2. Observe each leg; a throw is reported, recorded as `unknown`, and marks the pass blind.
3. `step = nextStep(solution, now)`; a blind pass turns `open` into `wait`.
4. Apply the step (`begin` / `close` / `halt`). For an open with a contract: `bind` the contract written from the leg's deadline now.
5. Save if the aggregate changed. A lost compare-and-set throws here, before anything is sent.
6. Act on the rail; record the ref, or `abort` on a certain null; save if changed.

**`change(id, fn)`**: load, one domain method, compare-and-set save. Operator commands are `halt(reason)`, `resume()`, `abort(leg)`. `resume` alone does not un-stick a stray open; `abort` then `resume` does.

**`view(solution, intentId)`** (**later**, with the first pair the solver serves): the only thing that serialises a Solution for a client.

**Guarantees**

- G1. Nothing that adds exposure is sent before its record (state and contract) won a compare-and-set.
- G2. An open is sent at most once per `begin`.
- G3. Collect and reclaim are repeated until the rail shows a final state, so rails make them idempotent and own their resend pacing. **Repeating is not progressing:** on today's executor a collect can be parked forever (section 13, lesson 1), so a collect that is not final well before the in leg's deadline must page a person.
- G4. Every guarantee rests on one statement (a compare-and-set or a unique index). D1 has no transaction through the port (`solver-db/src/driver.ts:144`).
- G5. The pass is the only recovery procedure. There is no separate sweep for refunds.
- G6. A rail that cannot be seen, and a halt, delay opens only.

## 6. Infrastructure

**Persistence** (**later**, `solver-db/src/solutions.ts` over the existing `SqlDriver`; better-sqlite3 with `synchronous = FULL`, and D1):

```sql
CREATE TABLE solution (
  id TEXT PRIMARY KEY,                 -- the intent id, while a solution serves one intent
  version INTEGER NOT NULL,
  body TEXT NOT NULL,                  -- JSON of the Solution (bigints tagged, infrastructure/json.ts)
  request TEXT NOT NULL,               -- canonical intent: re-emit vs quote_conflict
  in_rail TEXT NOT NULL, hash TEXT, held INTEGER NOT NULL,     -- derived at every save; held = !Solution.isReusable(solution)
  live INTEGER NOT NULL, position TEXT NOT NULL, halted TEXT,  -- derived; for the sweep and the console
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX solution_hash ON solution(in_rail, hash) WHERE held = 1 AND hash IS NOT NULL;
CREATE TABLE solution_event (id TEXT, version INTEGER, at INTEGER, position TEXT, halted TEXT, body TEXT,
                             PRIMARY KEY (id, version));
```

- `add` is one statement: `INSERT … ON CONFLICT(id) DO UPDATE SET …, version = version + 1 WHERE held = 0`. Zero rows changed, or a `UniqueConstraintError` on the hash index (`solver-core/src/core/driver.ts:42`), becomes `taken`. A replaced row keeps counting versions, so a pass still holding the old row loses its compare-and-set; the old body stays in `solution_event`.
- `save` is `UPDATE … SET version = version + 1, … WHERE id = ? AND version = ?` and throws unless `changes === 1` (the idiom of `baseSwapStore.ts:333-340`).
- Derived columns are written at save and never read back into the aggregate.
- `held` copies production's real predicate (`state != 'refused'`) and section 4.5 of the protocol: a hash that was exposed is burnt; a quote that ended with nothing in it frees its hash.
- After a won save, best effort: one `solution_event` row with the whole body (timeline, audit, disputes), and the transition hook when position or halted changed (`announceTransition`; a hook failure never rejects a committed save).
- Shortcut: one `in_rail` column, so `add` refuses a hashlock plan whose in legs span two rails; a lock row per in leg when a strategy produces one.
- The seeded property test will run against this store on `:memory:` with a throw injected between the two saves.

**Rails**, each beside the backend it wraps:

| Rail                                 | contract                                                                                                 | observe                                                      | open                                                   | collect / reclaim                                             |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------------- |
| ArkadeRail (VHTLC, executor)         | VHTLC arguments and `address` (**must not arm a spend path**: section 13, lessons 1-2)                   | watcher at `contract.address`, with `Coin.amount` as `units` | wallet pay; if owed, register the payee's claim first  | claim delegation with the secret / refund already registered  |
| BitcoinRail (VHTLC, executor)        | same `vhtlc()` writer, onchain templates                                                                 | an L1 watcher at `contract.address`                          | an L1 wallet pays                                      | as Arkade, after one confirmation                             |
| LightningRail (hold invoice)         | in: create or look up the hold invoice; out: decode `payee.invoice`, refuse unless hash and amount match | hold state with earliest-expiry deadline / payment by hash   | `payInvoice`, returns at in-flight                     | `settleHold` / nothing (the payment fails back)               |
| EthereumRail (EtherSwap) (**later**) | `lock(preimageHash, claim, refund, timelock)` arguments                                                  | contract events at finality depth                            | `DurableEvmSender` with journal id `solution/leg/open` | claim / refund transactions, simulated first on a height rail |

What every rail promises in an `Observation`: `released` and `returned` only when final; `locked` only when it cannot be undone before its deadline, with `units` of the leg's own asset; `deadline` rounded against us (in leg: earliest the payer could take it back; out leg: latest we could be kept waiting); a secret as soon as it is seen.

Planned extension (**later**, with the first keyed rail): `Observation.state` gains `never` so a restart can resume an open without a person. Conditions: the rail's `open` is deduplicated by (solution, leg); a lookup miss inside the adapter's grace is not `never`; a reused key with a different contract throws.

Known gap (**later**, with LightningRail): a closed solution with a Lightning in leg still locked does not cancel the hold; the payer waits for the HTLC timeout.

## 7. Interface

Three edges, all existing; none carries domain words outward.

**Transport** (`solver-transport`: Hono app on Node and Workers, relay client). Parses the payload, builds an `Intent` through the boundary constructors (`value()`, `hashlock()`, `IntentId()`), passes the transport identity beside it as `requester`, calls `quote`, and serialises the view. `enforceWireContract` (`ingress/rfq.ts:67-117`) keeps the closed refusal set. Status is polled; no gRPC, no WebSocket.

- **Now:** the v1 RFQ wire for four pairs (Lightning and L1, each way, against Arkade). They settle on the new VHTLC, contract version `vhtlc-v1`: a client opts in by naming it in `contract_versions`, and a request that names none is refused `unsupported_pair`, since every older client derives another contract. `amount_side: "to"` is exact out: the strategy charges the least input that prices to the payout.
- **Later** (with whichever intent kind that is not a pair comes first: any will do): `ingress/intent.ts`, a new `intent` message, proposed for the protocol's `v: 2`.

```
POST /v1/intent      intent -> 201 quote | 422 refusal | 400 refusal
GET  /v1/intent/:id         -> 200 status | 404 not_found
intent  { v:2, type:'intent', id, kind, gives:[{rail,asset,units}], wants:[…], expires_at, details }
status  { v:2, type:'status', intent_id, state, valid_until, updated_at, link,
          legs:[{ id, side:'pay'|'receive', rail, asset, units, deadline|null,
                  state:'absent'|'locked'|'released'|'returned', ref?, contract }],
          secret? /* settled only */ }
quote   = status with state 'quoted'
refusal { v:2, type:'refusal', intent_id?, reason /* section 10 */ }
```

`view` maps `Position` onto the section 8 words:

| Position                                      | Wire state |
| --------------------------------------------- | ---------- |
| waiting                                       | quoted     |
| secured                                       | funded     |
| exposed, no secret                            | filling    |
| exposed with secret, owing                    | filled     |
| settled, lost (the client was paid)           | settled    |
| unwound, nothing ever locked                  | expired    |
| unwound, something returned                   | refunded   |
| irregular, or halted with an out leg at stake | stuck      |

Never outward: SolutionId internals and strategy names, `version`, `Position`, `Refusal`, `exposure`, halt text, `opening` / `releasing` / `returning`, DomainError messages, the secret before `settled`, legs serving another intent.
Never inward: wire strings past the constructors, HTTP semantics, the transport identity inside the Intent.

**Scheduler.** One pass over `SolutionRepository.live()` every `scheduler.everyMs`, never two at once; a solution that throws is reported and retried next pass. There is no refund job, because reclaim is a step. No leases: the compare-and-set makes a second process safe. **Later:** faster passes for `exposed` and `owing`.

**Admin** (bearer token). `GET /v1/solutions[?halted]`, `GET /v1/solutions/:id`; `POST …/halt`, `…/resume`, `…/legs/:leg/abort`, each through `Solver.change`.

## 8. Main flows

**Post intent, quote, accept, settle** (receive over Lightning onto Arkade)

1. The client posts the intent. `quote` picks `plans[0]`, the Lightning rail writes the hold invoice for the hash, the Arkade rail writes the out-leg contract, `commit`, `add`. The reply is the view in state `quoted`.
2. The client compares the contracts with its own derivation and pays the invoice before `valid_until`. That is the acceptance.
3. A pass: the in leg shows `locked` with enough units and a deadline; position `secured`. `nextStep` says open: `begin`, `bind`, save, `rail.open`, record the ref. Position `exposed`.
4. The client claims the out leg; `observe` shows the secret. `nextStep` says collect: `begin` (`releasing`), save, `settleHold`. The in leg shows `released`: `settled`.
5. If nobody claims: past the out deadline `nextStep` says reclaim; the out leg shows `returned`: `unwound`.

**Crash recovery** (the pass is the procedure)

| Crash or fault                                       | On record                 | What the next pass does                                                                                               |
| ---------------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Before the first save                                | nothing new               | decides again                                                                                                         |
| After `save(begin open)`, before `rail.open`         | `opening`                 | never re-sends; proceeds if the leg shows up, else halts at the deadline (a person aborts and resumes; `never` later) |
| After `rail.open`, before the second save            | `opening`, no ref         | `observe` finds it and moves on                                                                                       |
| After `save(begin collect / reclaim)`                | `releasing` / `returning` | repeats the act until the rail shows it final                                                                         |
| Two passes race                                      | one version wins          | the loser throws before acting                                                                                        |
| A rail cannot be seen                                | `unknown` for its legs    | no open; collect and reclaim proceed on recorded facts                                                                |
| Halt (contradiction, stray open, operator)           | `halted`                  | no open; collect and reclaim proceed; irregular waits                                                                 |
| Crash in `quote` after `rail.contract`, before `add` | nothing                   | the retry re-runs; an orphan invoice or delegation expires                                                            |

**Refund with nobody online**

- **Corrected by the e2e (section 13, lesson 1).** Registering a refund early makes it the coin's owner on today's executor, and the claim that should come first never runs. So, until the executor gives a coin to the delegation that may spend it now:
  - the client's in leg in a VHTLC: the client registers its own refund, once the deadline has passed, or the executor does it after the fix; never at quote time;
  - our out leg in a VHTLC: `reclaim` registers the refund when the deadline has passed. We are online by definition, so "nobody online" is the client's need, not ours.
- An owed out leg: the rail registers the payee's claim with the secret we hold, so it is delivered without the client.
- EtherSwap out legs need our transaction: `nextStep` returns reclaim past the deadline, including when halted or `lost`.
- A Lightning in leg times out by itself at its CLTV; prompt hand-back is the known gap above.

## 9. Building it

Built, and passing the four gates (build, typecheck, test, format:check) and the regtest e2e:

1. **Domain and solver**, with the decisions applied.
2. **`SqlSolutionRepository`** over solver-db's driver: the cross-solution rules as unique claims, compare-and-set saves. One contract test runs it and `MemorySolutionRepository`.
3. **Rails**: Arkade and bitcoin L1 legs in the new VHTLC (`vhtlc.ark`), settled by the executor; Lightning by hold invoice and payout, with two block speeds.
4. **Interface**: the v1 RFQ wire on `vhtlc-v1` over solver-transport's HTTP host and relay ingress, the scheduler, the admin console, and the `arkade-solver <config.json>` process (`solver.example.json`).

Run it: `e2e/stack/up.sh` brings up the regtest stack and prints the executor ids; fill `solver.example.json` with them, our key and LND's credentials; `pnpm --filter @arkade-os/solver build && node dist/interface/cli.js solver.json`, and fund the Arkade address it logs. `RUN_DIR=<dir> pnpm --filter @arkade-os/solver test:e2e` runs every flow: the solver directly, the node over its wire, and the process itself.

**Still to build:** admission and an exposure cap before quoting; the property test over SQLite with injected crashes; `never` in `Observation` and the Lightning hold hand-back; a faster scheduler pass for `exposed` and `owing`; publishing it as a new solver on the protocol.

**What the Arkade rail waits on, outside this repository:**

- arkade-os/compiler PR #322 (universal VHTLC) merged. `src/infrastructure/rails/arkade/vhtlc.ark` is that PR's head, and is what the executor's artifact was compiled from.
- arkade-os/executor `templates/htlc` committed (today uncommitted work beside `arkd-native-emulation`).
- `ArkadeTweakField` in arkade-os/arkd's ark-lib: the executor builds against the private ArkLabsHQ fork until then.
- **Soon:** the executor registers a contract from its `.ark` source. The composition root then registers `vhtlc.ark` at startup and passes the id it answers as `ArkadeSettings.contract`; this repository keeps the `.ark`, never an artifact JSON. A test already pins the rail's arguments to the parameters the `.ark` declares.

The v2 intent wire is independent of this list: it lands with whichever intent kind that is not a pair comes first (no kind is preferred), once the solver runs.

## 10. Limits of the model as it stands

- One link per solution: no two hashes, no partial fills, no sourcing liquidity mid-flight (that would be moving first).
- Several intents per solution is a property of the aggregate only; no strategy can produce it yet.
- Pricing is exact-in.
- The hashlock is SHA-256 of a 32-byte secret. A rail may derive another hash from it (HASH160); other locks need a new link kind.
- One solution per intent; the first strategy with a plan wins; strategies read `gives[0]` and `wants[0]` only.
- A strategy cannot ask a rail anything, and `lockFor` and `collectWindow` are one number per strategy. Per-rail timing must be settled before the first real pair ships.
- An open that was begun and never seen needs a person; a wrong `abort` is the one way left to pay twice, until `never` lands.
- Quoting calls the rails (an invoice, an executor registration) before admission exists. The stored solution has no format version.
- Proven on fake rails and an in-memory store; `ArkadeRail` runs against a fake executor. The random test covers neither a blind rail, operator commands nor the quote path.

## 11. Decisions from the design debate

Three reviewers (domain, operations, product) argued and rebutted each other; a judge settled each point after running probes. Applied decisions are in the code; each one that changes behaviour is pinned by a test that fails without it.

| #   | Decision                                                                                                             | Verdict | Why not now                                                                                                                                                                            |
| --- | -------------------------------------------------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Halt refuses open only; irregular stays ahead of collect                                                             | apply   |                                                                                                                                                                                        |
| 2   | `lost` is not done while a leg can still be taken (judge finding)                                                    | apply   |                                                                                                                                                                                        |
| 3   | Owed means paid                                                                                                      | apply   |                                                                                                                                                                                        |
| 4   | `halt` keeps its first reason                                                                                        | apply   |                                                                                                                                                                                        |
| 5   | `Observation.units` gates an in leg reaching `locked`; an in leg's deadline starts null                              | apply   |                                                                                                                                                                                        |
| 6   | The contract is leg state; `Rail.contract` is required and async; rails read only `leg.contract`                     | apply   |                                                                                                                                                                                        |
| 7   | An owed leg is delivered, not just offered                                                                           | apply   |                                                                                                                                                                                        |
| 8   | `Solution.accept` becomes `Solution.commit`, `accepted` becomes `committed`                                          | apply   |                                                                                                                                                                                        |
| 9   | The quote use case: pure `proposals` with faults, one plan, contracts for the chosen plan only, one row per intent   | apply   |                                                                                                                                                                                        |
| 10  | The pass: a rail that cannot be seen blocks opens only; save only when something changed                             | apply   |                                                                                                                                                                                        |
| 11  | Operator commands are load, one method, compare-and-set save                                                         | apply   |                                                                                                                                                                                        |
| 12  | A solution is plain data and `restore` validates; stores go through `infrastructure/json.ts`                         | apply   |                                                                                                                                                                                        |
| 13  | Port documentation on `Observation`, and delete `Intent.owner`                                                       | apply   |                                                                                                                                                                                        |
| 14  | Five leg states (drop `releasing` and `returning`)                                                                   | reject  | `position` reads `releasing`: a collect begun and then our out leg returned must read `irregular`, not `unwound`.                                                                      |
| 15  | A pass that loops until `nextStep` says wait                                                                         | reject  | Collect and reclaim stay legal while `releasing`/`returning`, so the loop never returns on a rail that settles later, and re-posts to the executor at full speed.                      |
| 16  | An Intent aggregate, event classes or a bus; `intent_claims` or `solution_intent` tables                             | reject  | The intent belongs to its owner across solvers, nothing subscribes to events, and no solver couples intents yet.                                                                       |
| 17  | `refs: Record<string, string>` on the leg                                                                            | reject  | The address is part of the stored contract (decision 6); the other refs can be derived (EVM journal id, payment hash).                                                                 |
| 18  | `best` = pays the owner most, and an exported `satisfies(intent, plan)`                                              | reject  | Strategies are one operator's, so config order is the priority; `satisfies` would only check plans our own solvers make.                                                               |
| 19  | A `cancel(id)` use case                                                                                              | reject  | The protocol has no cancel: an unfunded quote dies at `validUntil`.                                                                                                                    |
| 20  | A unique index on hash alone, `WHERE live = 1`                                                                       | reject  | Production keys hashes per in rail and ships a send and a receive on one hash; a hash that was ever exposed is burnt. Replaced by (in rail, hash) among solutions that are not `free`. |
| 21  | `'never'` in `Observation`, and re-applying a lost second save                                                       | defer   | No rail here can answer `never` honestly. It lands with the first keyed adapter (Lightning by hash, EVM by journal id).                                                                |
| 22  | Handing back an in leg of a closed solution (Lightning `cancelHold`), and retiring a minted invoice when `add` fails | defer   | It is the payer's liquidity, not our money, and only a real LightningRail can prove the hand-back.                                                                                     |
| 23  | Several acts per pass, the scheduler, and `Solutions.live()`                                                         | defer   | It changes what a pass returns; a fast pass cadence covers the latency; `live()` needs a driver.                                                                                       |
| 24  | `SqlSolutions`, the event row, the transition hook, the property test over sqlite                                    | defer   | Belongs in `packages/solver-db` (build step 2); the JSON round trip already proves the snapshot.                                                                                       |
| 25  | Admission and the exposure cap inside `quote`                                                                        | defer   | There is no float yet to admit against.                                                                                                                                                |
| 26  | The v2 `intent` wire and the per-intent `view()`                                                                     | defer   | Lands with the first intent kind that is not a pair, once the solver runs.                                                                                                             |
| 27  | Arkade on the executor's VHTLC in production, and the order of rails                                                 | apply   | Decided by the owner: straight to the executor, on the new VHTLC.                                                                                                                      |
| 28  | Hashing through `@noble/hashes`; strict parsing of `details`                                                         | defer   | Needed on Workers; no change in behaviour here. Build step 1.                                                                                                                          |
| 29  | Keying `FakeRail` by contract or hash                                                                                | defer   | The cross-solution rule is enforced, and tested, in the store's `add`.                                                                                                                 |
| 30  | Strategies that couple several intents; exact-out pricing                                                            | defer   | `Strategy.propose` sees one intent; extending it now would be speculative.                                                                                                             |
| 31  | Draining legacy corridors: check their stores before quoting                                                         | reject  | No migration: a new solver starts with its own store.                                                                                                                                  |
| 32  | Height rails: reclaim that simulates first; client-registered refund; registry card statics                          | defer   | Adapter concerns, no domain change.                                                                                                                                                    |

## 12. Answered

- **First Arkade rail:** straight to the executor, on the new VHTLC (`vhtlc.ark`, compiler PR #322). See section 9, step 3.
- **Reusing an intent id:** as RFQ § 4.5 says. A negotiation that ended with nothing locked (`isReusable`) releases its id and hash and is quoted fresh; one that was funded or progressed is `quote_conflict`. In the code: `Solver.quote` and the store's `add`.
- **First intent kind that is not a pair:** any. Nothing in the model depends on which; it triggers the v2 wire, and exact-out pricing when it fixes what is received.

## 13. What the e2e taught

All four flows and a refund ran end to end on a local stack, through the real solver and rails: arkd and its signer from the ArkLabsHQ `arklabs-3509f1c` build (the one with `ArkadeTweakField`), the executor built from the `arkd-native-emulation` working tree, LND and esplora. Files: `e2e/flows.e2e.test.ts`, `e2e/support.ts`, `e2e/stack/`. Run: `RUN_DIR=<dir> pnpm --filter @arkade-os/solver test:e2e`.

| Flow                                                                              | Result                                                                      |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Lightning → Arkade, Arkade → Lightning, L1 → Arkade, Arkade → L1                  | pass, 6 to 14 s each                                                        |
| A client registers refunds on its deposit before funding (the attack of lesson 1) | pass: our claim still collects                                              |
| Arkade → L1, nobody claims                                                        | pass, both sides refunded by the executor, 189 s (waiting out the locktime) |

The first run needed an operator workaround (lesson 1). After the executor fix below, all pass on the plain executor and the workaround is gone.

What reality changed, most important first:

1. **On today's executor, the first delegation at an address owns its coins.** `Watched.Owner()` (executor `internal/core/domain/delegation/coin.go:116`) picks the oldest active delegation; a later one at the same address never gets an attempt, and a moved coin keeps the old owner's due time (`query.sql:225`). Claim and refund share an address, so the refund the rail pre-registers parks every claim: ours on an in leg, the client's on our out leg. Worse, **anyone can register a refund** (it needs only public arguments), so a client can park our collect on its in leg and take its value back after we paid: a loss. The claim cannot be griefed this way (its address commits to the preimage). **Fixed on the executor's `arkd-native-emulation` branch (uncommitted):** a coin now belongs to the delegation that can spend it soonest (a claim is due at once, a refund at its locktime; ties by age), a moved coin takes its new owner's due time, and a permanent failure hands the coin to the next delegation. Remaining limit: ownership is re-ranked on events (a coin arrives, a delegation changes, a permanent failure), not as time passes, so a claim failing with transient errors keeps the coin past the refund locktime. A claim the solver signs itself (the VHTLC's `claim` leaf) stays the fallback to build before mainnet.
2. **Writing a contract must not arm a spend path.** The rail registers a delegation to learn the address the client pays, which is how lesson 1 happened. **Decision:** derive the VHTLC address locally (the artifact's script plus the arkade tweak) or get a dry-run endpoint from the executor; register each path only when it may act.
3. **`observe` cannot see a collect that is not progressing.** The rail answered `releasing` with the same delegation every pass while nothing happened, and `nextStep()` repeated collect until the position would have become `lost`. **Decision:** a domain rule pages a person when a collect is not final by the in leg's deadline less a margin (G3); rails keep the delegation they registered instead of re-registering each pass (the executor allows about 5 requests a second per client).
4. **Deadlines live in median time past; the solver lives in wall time.** A locktime only matures once MTP passes it: about an hour late on mainnet, never on an idle regtest. For an in leg that rounds in our favour. For our out leg the client may still claim after our wall-clock deadline, and `deadlineRefusal` does not count that. **Decision:** each rail adds its MTP lag to the time it reports we may be kept waiting, and the strategy's `collectWindow` includes it.
5. **Lightning needs two block speeds, not one** (done: `LightningSettings.blockSeconds.fastest` and `.slowest`). A hold invoice (in leg) must assume the fastest blocks, a payout's timeout cap (out leg) the slowest. A client's default invoice asks 83 blocks, which forced a 2-hour lock on regtest and would be about 14 hours on mainnet. **Decision:** two settings per Lightning rail, and payout invoices' CLTV in the quote's checks.
6. **A party belongs to one rail.** The Arkade party's program is a VTXO key; used on L1, payouts would land where no wallet can spend. The e2e used an LND p2tr address as the L1 program. **Decision:** `us` is per rail (already the shape), with an L1 party from the L1 wallet.
7. **Fees come out of the payee's value on L1.** L1 claims paid about 316 sats out of the payout (the client got 98,684 of a quoted 99,000). **Decision:** a quote states "up to `maxFee` less" on an L1 VHTLC, or the strategy grosses the leg up.
8. **The client has steps the protocol must specify:** the contract-arguments-to-template-variables mapping, checking that the delegation's address equals `contract.address`, sealing the preimage to the executor's `encryptionPubkey` with the template id, one confirmation before an L1 claim can act, and the invoice CLTV limits for a Lightning payout.
9. **`locked` is a risk policy per rail.** Arkade counted a preconfirmed VTXO as locked (trusting the operator not to equivocate); L1 used one confirmation. **Decision:** a depth or confirmation setting per rail, scaled with the value.
10. **What held as designed:** the pass (quote, open, observe, record, collect or reclaim): the out leg opened 2 s after the hold was accepted; the secret read from an Arkade virtual transaction and from an L1 witness; deterministic sealing (one claim delegation however often collect runs); reclaim repeated until `returned`; never-backwards (`opening` held while L1 was unconfirmed); no fault reported in any passing run.

Executor findings. Fixed on the branch, with unit and daemon tests: one owner per address, the due time kept on a move, the onchain refund ready at `locktime <= MTP` where consensus needs `<`, and idle expiry and eviction removing a delegation that waits behind another's coin. Still open: cancel only through the admin API and a cancelled fingerprint blocked forever; no address without registering (lesson 2). The released regtest stack (arkd v0.9.25, executor v0.0.6) cannot settle the new VHTLC at all: `ArkadeTweakField` first ships in arkd v0.9.27.

## 14. RFQ for everything, later

One protocol covers every intent: **request** (the intent), **quote** (a solver's terms for a few seconds), **accept by funding** a deposit that binds those terms and refunds the client after the quote's deadline, **settle**. Directed RFQ asks one solver; open RFQ (RFQ doc section 4.6) lets solvers bid.

**Rule:** a quote is only worth what its deposit enforces, so every intent kind needs a deposit contract that binds the quoted terms and refunds the client after the deadline. For a swap that deposit is the hashlocked in leg (VHTLC, hold invoice, EtherSwap).

Swaps come first, and only swaps are built. A spike showed options and futures fit this model as a second aggregate (a position left open after the legs settle, with its own decision driven by oracle prints), and a burn paid out from a pool fits as a third link kind; both were removed to keep the first release small, and come back once the model has a way to evolve without breaking stored solutions.
