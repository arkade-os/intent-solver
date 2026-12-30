/**
 * A corridor, as the host sees it.
 *
 * The host — RFQ ingress, the sweep loop, the admin console — knows only this.
 * It never learns what `arkade:BTC->lightning:BTC` means, which is what lets a
 * corridor the host was never compiled against serve traffic.
 *
 * Optionality follows `ln/port.ts`'s discipline exactly: required core, optional
 * capabilities, and an absent capability means a DOCUMENTED degradation rather
 * than a guess. A corridor that cannot answer honestly must not pretend.
 */
import {
  RFQ_CONTRACT_VERSION_KEY,
  RFQ_CONTRACT_VERSION_UNSUPPORTED,
  RFQ_CONTRACT_VERSIONS_KEY,
} from '@arkade-os/swap/rfq-contract'
import type { CorridorDescriptor } from './corridorDescriptor.js'
import type { PageOptions } from './page.js'
import type { CorridorLedger, LedgerWindow } from '../analytics/economics.js'
import { extractRfqId, RFQ_CONTRACT_VERSIONS_FIELD, rfqRefusalPayload } from './rfqProtocol.js'

/** What a corridor hands back from an RFQ. Mirrors `ingress/rfq.ts`'s outcome. */
export interface CorridorRfqOutcome {
  kind: 'quote' | 'refused' | 'invalid'
  payload: Record<string, unknown>
  detail?: string
}

/**
 * What the TRANSPORT knows about a request that the payload does not say.
 *
 * `requesterKey` is the relay/HTTP identity a quote is admitted against, and it
 * is the only defence against one client exhausting the quote budget for
 * everyone. It has to reach the corridor: dropping it here would silently
 * disable admission control on every corridor that uses it, and nothing
 * downstream could tell an unthrottled solver from a quiet one.
 */
export interface QuoteOptions {
  requesterKey?: string
  /** The contract version the host negotiated for this quote; absent derives the corridor's baseline. */
  contractVersion?: string
}

/**
 * One row as the host handles it: an id, a state word, and otherwise opaque.
 *
 * Deliberately only the two fields the host itself keys on. A corridor returns
 * a far richer object — the admin projection's `AdminSwap`, today — and the
 * host forwards it verbatim without ever naming its fields. Widening this to
 * an index signature would be worse than useless: TypeScript refuses to assign
 * an `interface` to an index-signature type at all, so it would force every
 * corridor's view through a cast, and casting is how a host starts silently
 * depending on a shape corridors are free to change.
 *
 * `state` is here rather than opaque because it is the corridor's OWN state
 * word and the host buckets on it via `descriptor.states` — that is the one
 * piece of a row's content the host legitimately reads.
 */
export type CorridorPhase = 'open' | 'exposed' | 'done' | 'failed'

export interface CorridorSwapView {
  readonly id: string
  /** The corridor's OWN state word, never normalised away. */
  readonly state: string
  /**
   * Which bucket the host files this row under.
   *
   * Supplied by the corridor rather than derived here from
   * `descriptor.states`, because a corridor may PRESENT a state differently
   * from how it stores it — the two send legs record a refund as a patch column
   * on a `refused` row, so their real word for "refunded" is `refused`, and
   * showing that hides the refund. Only the corridor knows that about itself.
   */
  readonly phase: CorridorPhase
  /** Sort keys. The host orders across corridors, so both must be comparable. */
  readonly createdAt: number
  readonly updatedAt: number
}

/**
 * What a corridor can do with its STORE alone: be read.
 *
 * Split from {@link Corridor} because the codebase already draws this line, and
 * enforcing it in a type is cheaper than rediscovering it. `createServices`
 * builds a corridor's service only when the corridor is ENABLED, but opens its
 * store either way — so a switched-off corridor must stay READABLE: the admin
 * console lists its in-flight swaps and the status route answers for
 * negotiations it quoted before it went dark. Both are things an operator needs
 * precisely BECAUSE the corridor was turned off.
 *
 * Conflating the two costs behaviour in a direction nobody notices quickly: a
 * disabled corridor's swaps would stop appearing in the console, and the status
 * route would answer "no negotiation with this rfq_id" about a live one.
 */
export interface CorridorReader {
  readonly descriptor: CorridorDescriptor
  outstandingArkadeSats?(): Promise<number>

  /**
   * This corridor's status payload for an rfq id, or null when the id is not
   * one of its own.
   *
   * Null-or-answer rather than an outcome, because a STATUS request carries no
   * `pair` — `rfq_id` identifies at most one negotiation anywhere, so the host
   * asks each corridor in turn and takes the first non-null. That fall-through
   * is what `respondToRfqStatus` already does across four hardcoded stores; the
   * registry only makes the list open. Iteration order is a latency choice
   * rather than a correctness one, exactly as that function's own doc says.
   *
   * A corridor MUST answer null for an id it does not hold, never a refusal: a
   * refusal here would end the fall-through and hide a live swap belonging to
   * the corridor after it.
   */
  statusFor(rfqId: string): Promise<Record<string, unknown> | null>

  /** Rows the sweep should drive, with the lockup scripts worth watching. */
  findRecoverable(): Promise<readonly { id: string; pkScript: string }[]>

  /**
   * This corridor's live lockups, in whatever shape the settlement layer needs
   * to rebuild their scripts.
   *
   * `unknown[]` because core must not name `CovenantScriptRow` — that type
   * belongs to `src/arkade/`, and core importing it would be the very edge this
   * method exists to remove. The Arkade lifecycle narrows it; a corridor that
   * settles somewhere else supplies its own shape and its own lifecycle reads it.
   *
   * OPTIONAL IN THE TYPE, MANDATORY IN FACT for any corridor that funds
   * lockups the settlement layer must register. Absence means "this corridor
   * holds no such lockups" — NOT "skip me". A corridor that HAS them and omits
   * this loses renewal protection and its recovery path for every one of them,
   * which is capital rather than display.
   *
   * The type cannot enforce that, and neither can the settlement layer: a
   * corridor with genuinely nothing to report is entitled to omit the method,
   * and nothing at that layer can distinguish the two. So the obligation is
   * stated here, where an implementer reads it.
   *
   * What IS enforced, in `liveLockupRows`: a non-empty set where NOTHING
   * answered throws, because that can only be a set assembled wrong. Partial
   * silence — some answering, others mute — cannot throw for the reason above,
   * so it logs the mute corridors by name instead, leaving the judgement with
   * the operator who wired them.
   */
  liveLockups?(): Promise<readonly unknown[]>

  /**
   * ONE row's Arkade lockup, in the same shape {@link liveLockups} reports, plus
   * whatever preimage that row has learned — or null when this corridor holds no
   * such id.
   *
   * Not `liveLockups` filtered, and the difference is the whole point: that one
   * reports RECOVERABLE rows, and the row a server-independent exit is reached
   * for is a parked one. `stuck` is terminal, so it is in no sweep and in no
   * live set — and it is exactly the state a censored refund or claim lands in.
   *
   * `unknown` for the same reason `liveLockups` uses it: core must not name
   * `CovenantScriptRow`, which belongs to the Arkade layer. The caller narrows
   * it through `assertCovenantScriptRow`, which is what stops a malformed row
   * from being carried into script construction.
   *
   * The preimage rides along because it is the other half of the same question:
   * on a leg where the solver is the covenant receiver its solo leaf is the
   * CLAIM, whose witness is the secret, and a lever that made an operator paste
   * one by hand would be reached for at the worst possible moment.
   *
   * OPTIONAL, and absence means "no Arkade lockup of mine" — never "skip me",
   * the same contract {@link liveLockups} states. A corridor that has them and
   * omits this leaves its rows with no operator-driven recourse at all.
   */
  lockupFor?(id: string): Promise<{ lockup: unknown; preimage: string | null } | null>

  /**
   * Scripts of client-funded lockups this corridor has paid out against from a BTC rail and not yet
   * started to claim. The balance checkpoint counts these as the solver's. Absent means none.
   */
  paidOutLockups?(): Promise<readonly string[]>

  committedSats(): Promise<number>

  /**
   * This corridor's rows in a window, projected into the book's vocabulary.
   *
   * OPTIONAL, and absence means the P&L screen reports this corridor as
   * UNMEASURED rather than as zero — the same rule `liveLockups` states, and
   * here it protects the same thing. A corridor silently contributing nothing
   * to a profit total is indistinguishable from one that broke even, and an
   * operator reading a headline figure has no way to tell which they are
   * looking at.
   *
   * Only the corridor can implement it: which of its columns the solver
   * received and which it paid out is the same knowledge `project` needs, and
   * getting the two the wrong way round reports a loss as a profit.
   */
  economics?(window: LedgerWindow): Promise<CorridorLedger>

  page(options: PageOptions): Promise<{ swaps: CorridorSwapView[]; nextCursor: string | null }>

  /** One row plus its timeline, or null when this corridor has no such id. */
  detail(id: string): Promise<{
    raw: unknown
    swap: CorridorSwapView
    history: { at: number; from: string | null; to: string; detail: string | null }[]
  } | null>

  close(): Promise<void>
}

/**
 * A corridor that is also SERVING — quoting, and driven by the sweep.
 *
 * Present iff this deployment enabled the corridor. Everything a reader can do,
 * plus the two things that need a live service behind them.
 */
export interface Corridor extends CorridorReader {
  /** Narrow negotiated versions for requests that need particular settlement capabilities. */
  contractVersionsFor?(payload: unknown): readonly string[] | undefined

  /**
   * Validate an RFQ request and issue or refuse terms.
   *
   * The corridor owns its OWN wire schema — that ownership is what deletes the
   * `if (pair === …)` chain and the four schema imports from `ingress/rfq.ts`.
   * The host still validates what comes BACK: the refusal vocabulary is the
   * wire contract and stays the host's to enforce.
   */
  quote(payload: unknown, options?: QuoteOptions): Promise<CorridorRfqOutcome>

  /** Drive one swap one step. Must be re-entrant and re-read the row. */
  tick(id: string): Promise<void>

  /**
   * Drive EVERY non-terminal row one step, and answer how many were driven.
   *
   * REQUIRED, not optional, and it is not `findRecoverable` + `tick` in a loop.
   * The lockup watcher only fires when a script sees activity, so it advances a
   * row waiting on FUNDING and never one waiting on a DEADLINE — this periodic
   * pass is the safety net that moves everything else. A corridor without it
   * would appear to work right up until a swap needed to time out.
   *
   * Nor can the host synthesise it: the built-in implementations run bounded
   * concurrent workers off one shared iterator, honour the tick-error backoff,
   * de-duplicate rows already in flight, and isolate one row's failure from the
   * rest of the sweep. A naive loop here would quietly drop all four.
   *
   * The count is for the operator's recovery line, not for control flow.
   */
  tickAll(): Promise<number>

  /**
   * Take ONE row out of the sweep, with the reason recorded on it.
   *
   * REQUIRED, and required for the same reason {@link tickAll} is: only the
   * corridor knows which of its own states are still live, and where a failed
   * row belongs once it is not. A row that cannot be parked is one the sweep
   * retries forever, so a corridor without this has no way to end an incident.
   *
   * The console offers it on EVERY row — it is the only lever that stops the
   * sweep — and that promise went unenforced while this lived in the app as a
   * function reaching one corridor's store directly. Onchain-send, both receive
   * legs and every EVM pair threw from a store that had never held their rows.
   *
   * Answers the state the row LANDED in, which the caller must not assume: a
   * corridor routes by exposure, so a row where the solver may already be out of
   * pocket lands somewhere a human has to look at, and a clean one does not.
   *
   * MUST refuse a terminal row rather than reporting success. MUST re-read after
   * the write and refuse if the row moved, because a sweep racing the park makes
   * it a silent no-op — and reporting whatever state was then found would tell
   * an operator the lever worked at the exact moment they most rely on it.
   */
  park(id: string, reason: string): Promise<{ state: string }>

  // ---- Optional capabilities. Absence degrades, documented per method. ----

  /**
   * A fast cadence for a corridor whose latency is dominated by one step.
   * Absent means the corridor is driven only by the ordinary sweep, which is
   * correct but slower — today only Lightning-send has one.
   */
  tickHot?(): Promise<void>

  /** Sweep refunds this corridor can push unattended. Absent means none exist. */
  refundSweep?(): Promise<string[]>

  /** Operator-forced refund. Absent means the console offers no such button. */
  refundNow?(id: string): Promise<string | null>
}

export interface CorridorSet extends Iterable<Corridor> {
  get(pair: string): Corridor | undefined
  readonly size: number
  /** Swap the serve list in place so a captured set (ingress, HTTP) sees new pairs. */
  replace(corridors: readonly Corridor[]): void
}

export interface CorridorSetOptions {
  /** Contract versions this deployment serves. Absent serves every corridor's own version. */
  readonly supportedContractVersions?: ReadonlySet<string>
}

/**
 * Every corridor this deployment has a STORE for, serving or not.
 *
 * Wider than {@link CorridorSet} on purpose — that one holds only corridors
 * that can quote. The console and the status route read this one, so a corridor
 * an operator switched off keeps reporting its in-flight swaps instead of
 * silently vanishing from both.
 */
export interface CorridorReaderSet extends Iterable<CorridorReader> {
  get(pair: string): CorridorReader | undefined
  readonly size: number
  replace(corridors: readonly CorridorReader[]): void
}

/**
 * Index corridors by pair, refusing any collision at COMPOSITION time.
 *
 * Same two collisions `createCorridorRegistry` refuses, for the same reasons: a
 * duplicate pair lets one corridor shadow another's quote path, and a duplicate
 * stem makes `<STEM>_ENABLED=false` dark a corridor the operator did not name.
 *
 * `get` answers undefined rather than throwing, unlike `descriptorFor`: this one
 * IS the dispatch, and an unknown pair is a routine client request to refuse
 * rather than a build fault.
 */
const negotiated = new WeakSet<Corridor>()

export const createCorridorSet = (corridors: readonly Corridor[], options: CorridorSetOptions = {}): CorridorSet => {
  const supported = options.supportedContractVersions
  let byPair = new Map<string, Corridor>()
  const index = (list: readonly Corridor[]): void => {
    const next = new Map<string, Corridor>()
    const stems = new Map<string, string>()
    // `rebuild` replaces with corridors another set already negotiated under the newer policy.
    for (const corridor of list.map((each) =>
      negotiated.has(each) ? each : negotiatingContractVersion(each, supported),
    )) {
      const { pair, envStem } = corridor.descriptor
      if (next.has(pair)) throw new Error(`duplicate corridor pair: ${pair}`)
      const claimed = stems.get(envStem)
      if (claimed !== undefined) throw new Error(`duplicate corridor env stem ${envStem}: ${claimed} and ${pair}`)
      stems.set(envStem, pair)
      next.set(pair, corridor)
    }
    byPair = next
  }
  index(corridors)
  return {
    get: (pair) => byPair.get(pair),
    replace: index,
    get size() {
      return byPair.size
    },
    [Symbol.iterator]: () => byPair.values(),
  }
}

/**
 * Contract version negotiation (docs/rfq-protocol.md § 4.1), gating only the quote path. A request without
 * `contract_versions` predates negotiation: it reaches the corridor untouched and its quote stays
 * byte-identical, unless the corridor leaves its baseline out of `contractVersions`, which refuses it.
 * The field is stripped before the corridor's strict schema and echoed only if asked.
 */
const negotiatingContractVersion = (corridor: Corridor, supported: ReadonlySet<string> | undefined): Corridor => {
  const { pair, contractVersion: baseline } = corridor.descriptor
  // What this corridor can build (baseline alone unless it declares more), kept to what the deployment serves.
  const buildable = corridor.descriptor.contractVersions ?? [baseline]
  const servedVersions = buildable.filter((v) => supported === undefined || supported.has(v))
  const baselineServed = servedVersions.includes(baseline)
  const quote: Corridor['quote'] = async (payload, options) => {
    const rfqId = extractRfqId(payload)
    const asked = typeof payload === 'object' && payload !== null && RFQ_CONTRACT_VERSIONS_KEY in payload
    if (!asked) {
      if (baselineServed) return corridor.quote(payload, options)
      return {
        kind: 'refused',
        payload: rfqRefusalPayload(rfqId, 'unsupported_pair'),
        detail: buildable.includes(baseline)
          ? `${pair} speaks contract version ${baseline}, which rfq.contractVersions disables`
          : `${pair} quotes only on negotiation: name ${buildable.join(', ')} in ${RFQ_CONTRACT_VERSIONS_KEY}`,
      }
    }
    const { [RFQ_CONTRACT_VERSIONS_KEY]: listed, ...rest } = payload as Record<string, unknown>
    const parsed = RFQ_CONTRACT_VERSIONS_FIELD.safeParse(listed)
    if (!parsed.success) {
      return {
        kind: 'invalid',
        payload: rfqRefusalPayload(rfqId, 'unsupported_payload'),
        detail: `${RFQ_CONTRACT_VERSIONS_KEY} is malformed`,
      }
    }
    // The client's most-preferred version this corridor serves — its order is the preference.
    const required = corridor.contractVersionsFor?.(rest)
    const usable = required === undefined ? servedVersions : servedVersions.filter((v) => required.includes(v))
    const chosen = parsed.data.find((v) => usable.includes(v))
    if (chosen === undefined) {
      return {
        kind: 'refused',
        payload: rfqRefusalPayload(rfqId, 'unsupported_payload', {
          error_code: RFQ_CONTRACT_VERSION_UNSUPPORTED,
          field: RFQ_CONTRACT_VERSIONS_KEY,
        }),
        detail: `${pair} serves ${usable.join(', ') || 'no contract version'}; ${RFQ_CONTRACT_VERSIONS_KEY} names none of them`,
      }
    }
    const outcome = await corridor.quote(rest, { ...options, contractVersion: chosen })
    return outcome.kind === 'quote'
      ? { ...outcome, payload: { ...outcome.payload, [RFQ_CONTRACT_VERSION_KEY]: chosen } }
      : outcome
  }
  const wrapped = withQuote(corridor, quote)
  negotiated.add(wrapped)
  return wrapped
}

/**
 * `corridor` with its quote path replaced. Not `{ ...corridor, quote }`: a spread drops a class-based
 * corridor's prototype methods, and binding to the original keeps its `#private` fields reachable.
 */
export const withQuote = (corridor: Corridor, quote: Corridor['quote']): Corridor =>
  new Proxy(corridor, {
    get: (target, prop) => {
      if (prop === 'quote') return quote
      const value: unknown = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

/**
 * The same indexing for readers, which is every corridor with a store.
 *
 * A separate function rather than a generic over both, because the collision
 * rules differ in what they protect: for SERVING corridors a duplicate pair
 * means one shadowing another's quote path, whereas here it would only mean an
 * ambiguous read. Both are still refused — a registry that quietly dropped one
 * of two identically-named corridors would make the console under-report, which
 * is the same class of silent narrowing this split exists to prevent.
 */
export const createCorridorReaderSet = (corridors: readonly CorridorReader[]): CorridorReaderSet => {
  let byPair = new Map<string, CorridorReader>()
  const index = (list: readonly CorridorReader[]): void => {
    const next = new Map<string, CorridorReader>()
    for (const corridor of list) {
      if (next.has(corridor.descriptor.pair)) {
        throw new Error(`duplicate corridor pair: ${corridor.descriptor.pair}`)
      }
      next.set(corridor.descriptor.pair, corridor)
    }
    byPair = next
  }
  index(corridors)
  return {
    get: (pair) => byPair.get(pair),
    replace: index,
    get size() {
      return byPair.size
    },
    [Symbol.iterator]: () => byPair.values(),
  }
}

/**
 * The reference {@link Corridor.park}, over any store that can `get` and `fail`.
 *
 * Shared rather than written six times because the obligations are short to
 * state and easy to get subtly wrong — the re-read especially, whose absence
 * turns a park the sweep raced into a reported success. A corridor is free to
 * write its own; none of the built-ins needs to.
 *
 * The state lists are PASSED, not read off the store, because each store keeps
 * its own vocabulary private and that is right: which states are live, and
 * which a failure lands in, are the corridor's facts and not this module's.
 */
export const parkVia = async <State extends string>(
  store: {
    get(id: string): Promise<{ state: State }>
    // `unknown`, not `void`: a store whose `fail` reports whether it won the CAS
    // still satisfies this, and `Promise<boolean>` is not a `Promise<void>`.
    fail(id: string, from: State, reason: string): Promise<unknown>
  },
  states: { readonly live: readonly State[]; readonly parked: readonly State[] },
  id: string,
  reason: string,
): Promise<{ state: string }> => {
  const trimmed = reason.trim()
  if (!trimmed) throw new Error('a reason is required: a parked row with no explanation is a mystery later')

  const row = await store.get(id)
  if (!states.live.includes(row.state)) {
    throw new Error(`swap ${id} is already ${row.state}; only a live swap can be parked`)
  }

  // `fail` routes by exposure — a row where the solver may already be out of
  // pocket lands somewhere a human has to look at, a clean one does not — so
  // where this ends up is the corridor's decision and gets reported, not assumed.
  await store.fail(id, row.state, trimmed)

  // Re-read and CHECK, because `fail` delegates to a compare-and-swap and
  // DISCARDS its result. A sweep that advanced the row between the read above
  // and the write leaves the park a silent no-op, and answering with whatever
  // state we happen to find would tell an operator `PARKED -> paid` — nonsense
  // at the exact moment they are relying on the lever. Asserting membership in
  // `parked` rather than merely "no longer live" is what catches that: a row the
  // sweep drove to its own terminal success is not live either.
  const after = await store.get(id)
  if (!states.parked.includes(after.state)) {
    throw new Error(`swap ${id} moved to ${after.state} while being parked — the sweep raced us; re-read it and retry`)
  }
  return { state: after.state }
}
