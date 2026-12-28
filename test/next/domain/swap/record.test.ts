import { describe, expect, it } from 'vitest'
import { Preimage } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import { LEG_MOVES, type LegState, Observation, type Side } from '@arkade-os/solver-next/domain/swap/leg.js'
import type { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import { btc, quoted, ref, SECRET, t, why } from '../support.js'

const WRONG = Preimage.of('22'.repeat(32))
const FULL = 10_000n
const locked = (units = FULL, refundOpensAt = 9_000): Observation => ({
  state: 'locked',
  units,
  refundOpensAt: t(refundOpensAt),
})
const states = (swap: Swap): string => `${swap.from.state}/${swap.to.state}/${swap.state}`

const funded = (): Swap => quoted().record('from', locked(), t(1_100))
const filled = (): Swap =>
  funded()
    .startFill(t(1_200))
    .record('to', { state: 'locked', refundOpensAt: t(5_000) }, t(1_300))

describe('recording what a rail shows', () => {
  it('walks a swap from quoted to settled on observations alone, apart from the acts we start', () => {
    const claimed = filled().record('to', { state: 'claimed', preimage: SECRET, reference: ref('claim') }, t(1_400))
    expect(states(claimed)).toBe('locked/claimed/filled')
    expect(claimed.preimage).toBe(SECRET)
    expect(claimed.to.fact('claim')).toBe('claim')
    const settled = claimed.startSettle(t(1_500)).record('from', { state: 'claimed' }, t(1_600))
    expect(states(settled)).toBe('claimed/claimed/settled')
  })

  it('returns the same swap when nothing new was shown', () => {
    const swap = funded()
    expect(swap.record('from', { state: 'unknown' }, t(2_000))).toBe(swap)
    expect(swap.record('from', locked(), t(2_000))).toBe(swap)
    expect(swap.record('to', Observation.pending(), t(2_000))).toBe(swap)
  })

  it('does not count a deposit short of the amount, or one with no amount shown, as locked', () => {
    expect(quoted().record('from', locked(FULL - 1n), t(1_100)).from.state).toBe('pending')
    expect(quoted().record('from', { state: 'locked' }, t(1_100)).from.state).toBe('pending')
    expect(quoted().record('from', locked(FULL + 1n), t(1_100)).from.state).toBe('locked')
  })

  it('keeps the newest expiry a rail shows, also on a leg that has not moved', () => {
    expect(funded().record('from', locked(FULL, 8_000), t(1_200)).from.refundOpensAt).toEqual(t(8_000))
    const pending = quoted().record(
      'to',
      Observation.pending({ refundOpensAt: t(5_000), unilateralRefundAfter: null }),
      t(1_100),
    )
    expect(pending.to.state).toBe('pending')
    expect(pending.to.refundOpensAt).toEqual(t(5_000))
  })

  it('never moves a leg back when the rail lags behind the record', () => {
    const swap = filled()
    expect(swap.record('to', Observation.pending(), t(2_000)).to.state).toBe('locked')
    const filling = funded().startFill(t(1_200))
    expect(filling.record('to', Observation.pending(), t(2_000)).to.state).toBe('locking')
  })

  it('adopts a fill that was never recorded as started', () => {
    const adopted = funded().record('to', { state: 'locked', reference: ref('pay:0') }, t(1_300))
    expect(states(adopted)).toBe('locked/locked/awaiting_claim')
    expect(adopted.to.fact('funding')).toBe('pay:0')
  })

  it('does not believe a claim of our payout without the preimage', () => {
    const swap = filled()
    expect(swap.record('to', { state: 'claimed' }, t(1_400))).toBe(swap)
  })

  it('halts on a preimage that does not open the hashlock, and keeps the legs where they were', () => {
    const stuck = filled().record('to', { state: 'claimed', preimage: WRONG }, t(1_400))
    expect(states(stuck)).toBe('locked/locked/stuck')
    expect(stuck.preimage).toBeNull()
  })

  it('halts when the rail shows the opposite end to the one on record', () => {
    const refunded = filled().startRefund(t(5_000)).record('to', { state: 'refunded' }, t(5_100))
    expect(refunded.to.state).toBe('refunded')
    const again = refunded.record('to', { state: 'claimed', preimage: SECRET }, t(5_200))
    // Already over as refunded: nothing may throw, and nothing is rewritten.
    expect(again).toBe(refunded)
    const settling = filled().record('to', { state: 'claimed', preimage: SECRET }, t(1_400)).startSettle(t(1_500))
    expect(settling.record('from', { state: 'refunded' }, t(1_600)).state).toBe('lost')
  })

  it('halts when the deposit shows collected and no preimage is known', () => {
    expect(filled().record('from', { state: 'claimed' }, t(1_400)).state).toBe('stuck')
  })

  it('refuses when the client took the deposit back before anything of ours went out', () => {
    const refused = funded().record('from', { state: 'refunded', reference: ref('back') }, t(1_200))
    expect(states(refused)).toBe('refunded/pending/refused')
    expect(refused.from.fact('refund')).toBe('back')
  })

  it('goes on to refund our payout when the deposit went back with ours still locked', () => {
    expect(states(filled().record('from', { state: 'refunded' }, t(1_400)))).toBe('refunded/locked/refunding')
  })

  it('calls it lost when the client holds both', () => {
    const lost = filled()
      .record('from', { state: 'refunded' }, t(1_400))
      .record('to', { state: 'claimed', preimage: SECRET }, t(1_500))
    expect(states(lost)).toBe('refunded/claimed/lost')
  })

  it('ends the swap on what a rail calls unusable: refused with nothing of ours out, stuck otherwise', () => {
    const unusable = Observation.unusable(why('why'))
    expect(funded().record('to', unusable, t(1_200)).state).toBe('refused')
    const stuck = filled().record('to', unusable, t(1_400))
    expect(stuck.state).toBe('stuck')
    expect(stuck.outcomeReason).toEqual(why('why'))
    expect(stuck.record('to', Observation.unusable(why('again')), t(1_500))).toBe(stuck)
  })

  it('keeps an unusable deposit the rail names as held, so that the refused swap can hand it back', () => {
    const named = Observation.unusableHolding(why('overfunded'), {
      units: 10_001n,
      reference: ref('a:0:10001'),
    })
    const refused = quoted().record('from', named, t(1_100))
    expect([states(refused), refused.from.fact('funding'), refused.hasDepositToReturn]).toEqual([
      'locked/pending/refused',
      'a:0:10001',
      true,
    ])
    const unnamed = quoted().record('from', Observation.unusable(why('late'), { units: 0n }), t(1_100))
    expect([states(unnamed), unnamed.hasDepositToReturn]).toEqual(['pending/pending/refused', false])
  })

  it('still records what the rails show on a stuck swap', () => {
    const stuck = filled().halt(why('needs a look'))
    const claimed = stuck.record('to', { state: 'claimed', preimage: SECRET }, t(1_400))
    expect(claimed.state).toBe('stuck')
    expect(claimed.preimage).toBe(SECRET)
    expect(claimed.canRearm).toBe(true)
  })

  it('takes back a fill the rail is certain never left, and refuses the swap', () => {
    const paying = quoted({ to: { rail: 'lightning', amount: btc(9_990n), contract: 'lightning', version: null } })
    const filling = paying.record('from', locked(), t(1_100)).startFill(t(1_200), ref('pay-1'))
    const gone: Observation = { state: 'unusable', reason: why('the payment failed'), wasNotSent: true }
    const refused = filling.record('to', gone, t(1_300))
    expect(states(refused)).toBe('locked/pending/refused')
    expect(refused.outcomeReason).toEqual(why('the payment failed'))
    // Without that certainty our money may be out, so a person has to look.
    expect(states(filling.record('to', { ...gone, wasNotSent: false }, t(1_300)))).toBe('locked/locking/stuck')
  })

  it('takes back a fill the rail is certain never left and goes on, when the leg is otherwise usable', () => {
    const paying = quoted({ to: { rail: 'lightning', amount: btc(9_990n), contract: 'lightning', version: null } })
    const filling = paying.record('from', locked(), t(1_100)).startFill(t(1_200))
    const back = filling.record('to', Observation.pendingNotSent(), t(1_300))
    expect(states(back)).toBe('locked/pending/funded')
    const terms = { refundOpensAt: t(3_000), unilateralRefundAfter: null }
    expect(states(filling.record('to', Observation.pendingNotSentResendable(terms), t(1_300)))).toBe(
      'locked/locking/filling',
    )
    expect(states(filling.record('to', Observation.pending(), t(1_300)))).toBe('locked/locking/filling')
  })

  it('does not take back a fill whose transaction may still land, whatever the rail says', () => {
    const onchain = quoted().record('from', locked(), t(1_100)).startFill(t(1_200), ref('txid'))
    const gone: Observation = { state: 'unusable', reason: why('gone'), wasNotSent: true }
    expect(states(onchain.record('to', gone, t(1_300)))).toBe('locked/locking/stuck')
  })

  it('never throws and never moves a leg against the table, on 20,000 random observations', () => {
    let seed = 20261201
    const next = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 4294967296
    }
    const pick = <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]!
    const anything = (): Observation =>
      pick<Observation>([
        { state: 'unknown' },
        Observation.pending(),
        locked(pick([0n, FULL - 1n, FULL]), pick([1_000, 9_000])),
        { state: 'locked' },
        { state: 'claimed' },
        { state: 'claimed', preimage: pick([SECRET, WRONG]) },
        { state: 'refunded' },
        Observation.unusable(why('why')),
      ])
    for (let run = 0; run < 2_000; run++) {
      let swap = quoted()
      for (let i = 0; i < 10; i++) {
        const side = pick<Side>(['from', 'to'])
        const before: LegState = swap[side].state
        const mayFill = swap.from.state === 'locked' && swap.to.state === 'pending' && swap.outcome === null
        if (next() < 0.2 && mayFill) {
          swap = swap.startFill(t(1_000 + i))
        } else {
          swap = swap.record(side, anything(), t(1_000 + i))
        }
        const after: LegState = swap[side].state
        const moves: readonly LegState[] = LEG_MOVES[before]
        expect(after === before || moves.includes(after)).toBe(true)
        if (swap.preimage !== null) {
          expect(swap.preimage).toBe(SECRET)
        }
      }
    }
  })
})
