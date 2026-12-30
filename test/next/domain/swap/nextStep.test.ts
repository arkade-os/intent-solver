import { Binding } from '@arkade-os/solver-next/domain/swap/binding.js'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { describe, expect, it } from 'vitest'
import { Duration } from '@arkade-os/solver-next/domain/shared/time.js'
import { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import type { FillWindows, Observations } from '@arkade-os/solver-next/domain/swap/next_step.js'
import { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import { quoted, SECRET, t } from '../support.js'

const WINDOWS: FillWindows = {
  timeToSettle: Duration.seconds(600),
  refundMargin: Duration.seconds(100),
  unilateralMargin: Duration.seconds(200),
}
const REFUND_OPENS_AT = 3_000
const DEPOSIT_EXPIRES_AT = 4_000

const deposit = (refundOpensAt = t(DEPOSIT_EXPIRES_AT)): Observation => ({
  state: 'locked',
  units: 10_000n,
  refundOpensAt,
})
const ourRefund = (at = REFUND_OPENS_AT, unilateralRefundAfter: Duration | null = null): Observation =>
  Observation.pending({ refundOpensAt: t(at), unilateralRefundAfter })
const OUT: Observation = { state: 'locked' }
const TERMS = { refundOpensAt: t(REFUND_OPENS_AT), unilateralRefundAfter: null }

const funded = (refundOpensAt?: number): Swap =>
  quoted()
    .record('from', deposit(refundOpensAt === undefined ? undefined : t(refundOpensAt)), t(1_100))
    .record('to', ourRefund(), t(1_100))
const filled = (): Swap =>
  funded()
    .startFill(t(1_200))
    .record('to', { state: 'locked', refundOpensAt: t(REFUND_OPENS_AT) }, t(1_300))
const step = (swap: Swap, now: number, observed: Partial<Observations> = {}) =>
  swap.nextStep({ from: deposit(swap.from.refundOpensAt ?? undefined), to: ourRefund(), ...observed }, t(now), WINDOWS)

describe('the next step of a swap, whatever its rails', () => {
  it('waits for the deposit, and refuses once the quote ran out with none', () => {
    expect(step(quoted(), 1_999)).toEqual({ kind: 'wait' })
    expect(step(quoted(), 2_000)).toEqual({ kind: 'refuse', reason: Reason.of(ReasonCode.QuoteExpired) })
  })

  it('fills once the deposit is locked and leaves time to settle after our refund opens', () => {
    expect(step(funded(), 1_200)).toEqual({ kind: 'fill' })
  })

  it('leaves a refused swap to a person once it holds the preimage: the client was paid', () => {
    const paid = funded()
      .refuse(Reason.of(ReasonCode.QuoteExpired))
      .record('to', Observation.claimed({ preimage: SECRET }), t(1_300))
    const halt = step(paid, 1_400)
    expect(halt).toEqual({ kind: 'halt', reason: Reason.of(ReasonCode.RefusedHoldingPreimage) })
    expect(paid.halt(Reason.of(ReasonCode.RefusedHoldingPreimage)).outcome).toBe('stuck')
  })

  it('never fills first', () => {
    expect(step(quoted().record('to', ourRefund(), t(1_100)), 1_200)).toEqual({ kind: 'wait' })
  })

  it('waits while the payout rail cannot say that nothing is out and when our refund would open', () => {
    expect(step(funded(), 1_200, { to: { state: 'unknown' } })).toEqual({ kind: 'wait' })
    expect(step(funded(), 1_200, { to: Observation.pending() })).toEqual({ kind: 'wait' })
  })

  it('refuses to fill against a deposit the rail does not show locked, in full, right now', () => {
    const refused = (held: bigint) => ({ kind: 'refuse', reason: Reason.depositNotLocked(held, 10_000n) })
    expect(step(funded(), 1_200, { from: { state: 'unknown' } })).toEqual(refused(0n))
    expect(step(funded(), 1_200, { from: { state: 'locked', units: 10_000n } })).toEqual(refused(10_000n))
    expect(
      step(funded(), 1_200, { from: { state: 'locked', units: 9_999n, refundOpensAt: t(DEPOSIT_EXPIRES_AT) } }),
    ).toEqual(refused(9_999n))
  })

  it('goes by the expiry the deposit shows now, not the one recorded earlier', () => {
    expect(step(funded(), 1_200, { from: deposit(t(1_799)) })).toEqual({
      kind: 'refuse',
      reason: Reason.of(ReasonCode.SettleWindowTooShort),
    })
  })

  it('asks the deposit to outlast a refund we would have to make alone, where the rail names one', () => {
    const alone = (seconds: number) =>
      step(funded(), 1_200, { to: ourRefund(REFUND_OPENS_AT, Duration.seconds(seconds)) })
    expect(alone(4_000 - 1_200 - 200)).toEqual({ kind: 'fill' })
    expect(alone(4_000 - 1_200 - 199)).toEqual({
      kind: 'refuse',
      reason: Reason.of(ReasonCode.UnilateralRefundTooLate),
    })
  })

  it.each([
    [ReasonCode.QuoteExpired, DEPOSIT_EXPIRES_AT, 2_000],
    [ReasonCode.SettleWindowTooShort, 1_799, 1_200],
    [ReasonCode.RefundOpensTooLate, REFUND_OPENS_AT + 99, 1_200],
  ] as const)('refuses to fill: %s', (code, refundOpensAt, now) => {
    expect(step(funded(refundOpensAt), now)).toEqual({ kind: 'refuse', reason: Reason.of(code) })
  })

  it('fills on the exact edge of both windows', () => {
    const stops = (refundOpensAt: number, now: number) =>
      funded().fillRefusal(deposit(t(1_800)), { refundOpensAt: t(refundOpensAt) }, t(now), WINDOWS)
    expect(stops(1_700, 1_200)).toBeNull()
    expect(stops(1_701, 1_200)).toEqual(Reason.of(ReasonCode.RefundOpensTooLate))
    expect(stops(1_700, 1_201)).toEqual(Reason.of(ReasonCode.SettleWindowTooShort))
  })

  it('does not send a fill twice, and asks for a person when one was never seen by the time our refund opens', () => {
    const filling = funded().startFill(t(1_200))
    expect(step(filling, REFUND_OPENS_AT - 1)).toEqual({ kind: 'wait' })
    expect(step(filling, REFUND_OPENS_AT)).toEqual({
      kind: 'halt',
      reason: Reason.of(ReasonCode.FillNeverSeen),
    })
  })

  it('waits for the claim, then refunds once the leg shows its refund open, whatever the clock says', () => {
    const open = { ...OUT, state: 'refundable' } as const
    expect(step(filled(), REFUND_OPENS_AT + 1, { to: OUT })).toEqual({ kind: 'wait' })
    expect(step(filled(), REFUND_OPENS_AT - 1, { to: open })).toEqual({ kind: 'refund' })
    const refunding = filled().startRefund(t(REFUND_OPENS_AT))
    expect(step(refunding, REFUND_OPENS_AT + 1, { to: open })).toEqual({ kind: 'refund' })
    expect(step(refunding, REFUND_OPENS_AT + 1, { to: OUT })).toEqual({ kind: 'wait' })
  })

  it('passes on what a leg warns about while it waits, the payout first, and only while it waits', () => {
    const slow = { code: 'slow', figures: { seconds: 9 } }
    const low = { code: 'low' }
    const waiting = step(filled(), REFUND_OPENS_AT - 1, { to: { ...OUT, warning: slow } })
    expect(waiting).toEqual({ kind: 'wait', warning: slow })
    const both = { from: { ...deposit(), warning: low }, to: { ...OUT, warning: slow } }
    expect(step(filled(), REFUND_OPENS_AT - 1, both)).toEqual({ kind: 'wait', warning: slow })
    expect(step(filled(), REFUND_OPENS_AT - 1, { ...both, to: OUT })).toEqual({ kind: 'wait', warning: low })
    expect(step(filled(), REFUND_OPENS_AT, { ...both, to: { ...both.to, state: 'refundable' } })).toEqual({
      kind: 'refund',
    })
  })

  it('does not push a refund at a payout the rail does not show there', () => {
    const refunding = filled().startRefund(t(REFUND_OPENS_AT))
    expect(step(refunding, REFUND_OPENS_AT + 1, { to: { state: 'unknown' } })).toEqual({ kind: 'wait' })
  })

  it('settles as soon as the preimage is known, and keeps settling until the rail shows it done', () => {
    const claimed = filled().record('to', { state: 'claimed', preimage: SECRET }, t(1_400))
    expect(step(claimed, 1_500)).toEqual({ kind: 'settle' })
    const settling = claimed.startSettle(t(1_500))
    expect(step(settling, 9_999)).toEqual({ kind: 'settle' })
    expect(step(settling.record('from', { state: 'claimed' }, t(1_600)), 1_700)).toEqual({ kind: 'wait' })
  })

  it('settles before it refunds: a claim seen late, with our refund already started, still gets us paid', () => {
    const late = filled()
      .startRefund(t(REFUND_OPENS_AT))
      .record('to', { state: 'claimed', preimage: SECRET }, t(REFUND_OPENS_AT + 10))
    expect(step(late, REFUND_OPENS_AT + 20)).toEqual({ kind: 'settle' })
  })

  it('sends a fill again only where its rail says that is safe, and never refuses it', () => {
    const filling = funded().startFill(t(1_200))
    expect(step(filling, 1_300)).toEqual({ kind: 'wait' })
    const again = { to: Observation.pendingResendable(Observation.pending(TERMS)) }
    expect(step(filling, 1_300, again)).toEqual({ kind: 'fill' })
    expect(step(funded(REFUND_OPENS_AT + 99).startFill(t(1_200)), 1_300, again)).toEqual({
      kind: 'halt',
      reason: Reason.of(ReasonCode.RefundOpensTooLate),
    })
  })

  it('sends a fill that never left again as it stands, and refuses it where it could not be sent now', () => {
    const filling = funded().startFill(t(1_200))
    const neverLeft = { to: Observation.pendingNotSentResendable(TERMS) }
    expect(step(filling, 1_300, neverLeft)).toEqual({ kind: 'fill' })
    expect(step(funded(REFUND_OPENS_AT + 99).startFill(t(1_200)), 1_300, neverLeft)).toEqual({
      kind: 'refuse',
      reason: Reason.of(ReasonCode.RefundOpensTooLate),
    })
  })

  it('does not hold a fill sent again to the quote: it was live when the fill started', () => {
    const filling = funded().startFill(t(1_200))
    const neverLeft = { to: Observation.pendingNotSentResendable(TERMS) }
    expect(step(filling, 2_500, neverLeft)).toEqual({ kind: 'fill' })
    expect(step(filling, 2_500, { to: Observation.pendingResendable(Observation.pending(TERMS)) })).toEqual({
      kind: 'halt',
      reason: Reason.of(ReasonCode.QuoteExpired),
    })
  })

  it('halts a stored swap whose payout is claimed with no preimage on record', () => {
    const claimed = filled().record('to', { state: 'claimed', preimage: SECRET }, t(1_400))
    const blind = Swap.restore({ ...claimed.snapshot, binding: Binding.hashlock(claimed.hashlock) }, 1)
    expect(step(blind, 1_500)).toEqual({ kind: 'halt', reason: Reason.of(ReasonCode.ClaimedWithoutPreimage) })
  })

  it('does nothing on a swap that ended or needs a person', () => {
    expect(step(funded().halt(Reason.of(ReasonCode.FillNeverSeen)), 1_200)).toEqual({ kind: 'wait' })
    expect(step(funded().refuse(Reason.of(ReasonCode.QuoteExpired)), 1_200)).toEqual({ kind: 'wait' })
  })
})
