import type { Time } from '../../domain/intent.js'
import type { Value } from '../../domain/value.js'
import type { Intent } from '../../domain/intent.js'
import type { InTerms, OutTerms } from '../../domain/solution/leg.js'

const BPS = 10_000n

/** What we pay for `gives`, in units of `asset`. Null when we do not trade the pair. */
export type Price = (gives: Value, asset: string) => bigint | null

/** The same asset back, less a fee. */
export const fee =
  (bps: bigint): Price =>
  (gives, asset) =>
    gives.asset === asset ? gives.units - (gives.units * bps) / BPS : null

/** What every strategy here shares: a name, a price and how long a quote holds. */
export interface Quoting {
  readonly name: string
  readonly price: Price
  readonly quoteFor: number
}

/**
 * Exact in: all of the first value given, and what we pay for it. Exact out: exactly what is wanted, for the least
 * input that prices to it, within what is given. Null when the pair is not priced, or priced below what is wanted.
 */
export const priced = ({ price }: Quoting, intent: Intent, exactOut = false): { gives: Value; pays: Value } | null => {
  const [gives, wants] = [intent.gives[0], intent.wants[0]]
  if (gives === undefined || wants === undefined) return null
  if (exactOut) {
    const least = leastInput(price, gives, wants)
    return least === null ? null : { gives: { ...gives, units: least }, pays: wants }
  }
  const units = price(gives, wants.asset)
  return units === null || units < wants.units ? null : { gives, pays: { ...wants, units } }
}

// Prices only grow with the input, so a binary search finds the least input that reaches `wants`.
const leastInput = (price: Price, cap: Value, wants: Value): bigint | null => {
  const reaches = (units: bigint) => (price({ ...cap, units }, wants.asset) ?? -1n) >= wants.units
  if (!reaches(cap.units)) return null
  let [low, high] = [1n, cap.units]
  while (low < high) {
    const middle = (low + high) / 2n
    if (reaches(middle)) high = middle
    else low = middle + 1n
  }
  return high
}

export const inLeg = (intent: Intent, value: Value): InTerms => ({
  id: 'in',
  direction: 'in',
  value,
  serves: intent.id,
  deadline: null,
  collectWindow: 0,
})

export const outLeg = (intent: Intent, value: Value): OutTerms => ({
  id: 'out',
  direction: 'out',
  value,
  serves: intent.id,
  deadline: null,
})

// One solution per intent, quoted until our quote or the intent runs out.
export const proposed = (settings: Pick<Quoting, 'name' | 'quoteFor'>, intent: Intent, now: Time) => ({
  id: intent.id,
  strategy: settings.name,
  intents: [intent.id],
  validUntil: Math.min(now + settings.quoteFor, intent.expiresAt),
})
