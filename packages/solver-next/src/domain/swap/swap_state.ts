import type { ValueOf } from '../shared/brand.js'
import { LegState } from './leg.js'

export const SwapOutcome = {
  Refused: 'refused',
  Lost: 'lost',
  Stuck: 'stuck',
} as const

export type SwapOutcome = ValueOf<typeof SwapOutcome>

const { Pending, Locking, Locked, Claiming, Claimed, Refunding, Refunded } = LegState

type Pair = readonly [from: LegState, to: LegState]

interface Derived {
  readonly pairs: readonly Pair[]
  readonly exposed: boolean
  readonly terminal: boolean
}

const DERIVED = {
  quoted: {
    pairs: [
      [Pending, Pending],
      [Locking, Pending],
    ],
    exposed: false,
    terminal: false,
  },
  funded: { pairs: [[Locked, Pending]], exposed: false, terminal: false },
  filling: { pairs: [[Locked, Locking]], exposed: true, terminal: false },
  awaiting_claim: {
    pairs: [
      [Locked, Locked],
      [Locked, Claiming],
    ],
    exposed: true,
    terminal: false,
  },
  filled: { pairs: [[Locked, Claimed]], exposed: true, terminal: false },
  settling: { pairs: [[Claiming, Claimed]], exposed: true, terminal: false },
  settled: { pairs: [[Claimed, Claimed]], exposed: false, terminal: true },
  // Either side is unwinding and our payout is not back yet. A `from` that fails back while
  // `to` is still locked belongs here: the only safe move left is to refund `to`.
  refunding: {
    pairs: [
      [Locked, Refunding],
      [Refunding, Refunding],
      [Refunded, Refunding],
      [Refunding, Locked],
      [Refunded, Locked],
    ],
    exposed: true,
    terminal: false,
  },
  // Not `claiming` or `claimed` on `from`: taking the client's funds with ours back is no refund, so it derives nothing.
  refunded: {
    pairs: [
      [Pending, Refunded],
      [Locking, Refunded],
      [Locked, Refunded],
      [Refunding, Refunded],
      [Refunded, Refunded],
    ],
    exposed: false,
    terminal: true,
  },
} as const satisfies Record<string, Derived>

export type DerivedSwapState = keyof typeof DERIVED
export type SwapState = DerivedSwapState | SwapOutcome

const ENTRIES = Object.entries(DERIVED) as [DerivedSwapState, Derived][]

const isDerived = (state: SwapState): state is DerivedSwapState => state in DERIVED

export const SwapState = {
  derive: (from: LegState, to: LegState): DerivedSwapState | null =>
    ENTRIES.find(([, { pairs }]) => pairs.some(([f, t]) => f === from && t === to))?.[0] ?? null,
  isExposed: (state: SwapState): boolean => isDerived(state) && DERIVED[state].exposed,
  isTerminal: (state: SwapState): boolean => !isDerived(state) || DERIVED[state].terminal,
}
