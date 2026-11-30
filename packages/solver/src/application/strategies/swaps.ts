import type { Party } from '../../domain/solution/leg.js'
import { atomic, hashlock } from '../../domain/solution/link.js'
import type { Strategy } from '../../ports/strategy.js'
import { inLeg, outLeg, priced, proposed, type Quoting } from './quoting.js'

export interface HashlockSwapSettings extends Quoting {
  /** How long our value stays locked before we can take it back. */
  readonly lockFor: number
  readonly collectWindow: number
  /** Who we are on each rail, as that rail's contract names a party. */
  readonly us?: Readonly<Record<string, Party>>
}

/** `from`: the client on the rail they pay from, where a refund goes. `to`: the client on the rail they are paid on. */
export interface SwapDetails {
  readonly hash: string
  readonly from?: Party
  readonly to?: Party
  /** The client fixed what it wants; what it gives is only a cap. */
  readonly exactOut?: boolean
}

/** Any value on one rail for any value on another, bound by a hash the client chose. Every pair of rails, one strategy. */
export const hashlockSwap = (settings: HashlockSwapSettings): Strategy => ({
  name: settings.name,
  propose(intent, now) {
    const details = intent.details as Partial<SwapDetails> | null
    const deal = priced(settings, intent, details?.exactOut === true)
    if (intent.kind !== 'swap' || deal === null || typeof details?.hash !== 'string') return null
    const { gives, pays } = deal
    if (gives.rail === pays.rail) return null
    const ours = now + settings.lockFor
    return {
      ...proposed(settings, intent, now),
      link: hashlock(details.hash),
      legs: [
        {
          ...inLeg(intent, gives),
          deadline: ours + settings.collectWindow,
          collectWindow: settings.collectWindow,
          payer: details.from,
          payee: settings.us?.[gives.rail],
        },
        { ...outLeg(intent, pays), deadline: ours, payer: settings.us?.[pays.rail], payee: details.to },
      ],
    }
  },
})

/** Two assets on one rail, in one transaction. */
export const atomicTrade = (settings: Quoting): Strategy => ({
  name: settings.name,
  propose(intent, now) {
    const deal = priced(settings, intent)
    if (intent.kind !== 'trade' || deal === null || deal.gives.rail !== deal.pays.rail) return null
    return {
      ...proposed(settings, intent, now),
      link: atomic,
      legs: [inLeg(intent, deal.gives), outLeg(intent, deal.pays)],
    }
  },
})
