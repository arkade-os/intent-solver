import { describe, expect, it } from 'vitest'
import { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import type { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import { FromArkadeProven } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_proven.js'
import { Transfer, type FromLeg } from '@arkade-os/solver-next/ports/leg.js'
import { quoted, ref, SECRET, t } from '../../domain/support.js'

const NOW = 1_800_000_000
const SHORT = Observation.unusable('lockup holds 0 < amount 10000 while claiming; no claim txid recorded')
const funded = quoted().record('from', Observation.locked({ units: 10_000n, refundOpensAt: t(NOW + 9_000) }), t(1_001))
const claiming = funded
  .startFill(t(1_002))
  .record('to', Observation.locked({ reference: ref('fund:1') }), t(1_003))
  .record('to', Observation.claimed({ preimage: SECRET }), t(1_004))
  .startSettle(t(1_005))

const legOver = (seen: Observation, isClaimedByUs: boolean) => {
  const asked: string[] = []
  const lockup: FromLeg = {
    observe: async () => seen,
    settle: async () => Transfer.final(ref('claim-tx')),
    refund: async () => Transfer.partial(ref('refund-tx')),
  }
  const claims = { isClaimedByUs: async (id: string) => (asked.push(id), isClaimedByUs) }
  return { leg: new FromArkadeProven(lockup, claims), asked }
}
const see = (swap: Swap, seen: Observation, isClaimedByUs: boolean) =>
  legOver(seen, isClaimedByUs).leg.observe(swap, t(NOW))

describe('a lockup on Arkade whose claim was sent and never saved', () => {
  it('is claimed once a spend of it shows our preimage and nothing we adopted is left', async () => {
    expect(await see(claiming, SHORT, true)).toEqual(Observation.claimed())
  })

  it('stays for a person to look at while nothing proves the claim was ours', async () => {
    expect(await see(claiming, SHORT, false)).toEqual(SHORT)
  })

  it('is not asked about while the lockup reads as it should, or cannot be read', async () => {
    for (const seen of [Observation.locked({ units: 10_000n }), Observation.unknown(), Observation.refundable()]) {
      const { leg, asked } = legOver(seen, true)
      expect([await leg.observe(claiming, t(NOW)), asked]).toEqual([seen, []])
    }
  })

  it('is not asked about before the payout was claimed: no preimage of ours can have been shown', async () => {
    const { leg, asked } = legOver(Observation.unusable('overfunded lockup'), true)
    expect([(await leg.observe(funded, t(NOW))).state, asked]).toEqual(['unusable', []])
  })

  it('claims and hands back as the lockup under it does', async () => {
    const { leg } = legOver(SHORT, false)
    expect([await leg.settle(claiming), await leg.refund(claiming)]).toEqual([
      Transfer.final(ref('claim-tx')),
      Transfer.partial(ref('refund-tx')),
    ])
  })
})
