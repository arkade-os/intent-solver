import { Binding } from '@arkade-os/solver-next/domain/swap/binding.js'
import { describe, expect, it } from 'vitest'
import type { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import { next, whatStopsTheFill, type FillWindows, type Seen } from '@arkade-os/solver-next/domain/swap/next.js'
import { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import { quoted, SECRET, t } from '../support.js'

const WINDOWS: FillWindows = { timeToSettle: 600, spareAfterRefundOpens: 100, spareAfterRefundAlone: 200 }
const REFUND_OPENS_AT = 3_000
const DEPOSIT_EXPIRES_AT = 4_000

const deposit = (expiresAt = DEPOSIT_EXPIRES_AT): Observation => ({
  state: 'locked',
  units: 10_000n,
  expiresAt: t(expiresAt),
})
const ourRefund = (at = REFUND_OPENS_AT, refundAloneAfter?: number): Observation => ({
  state: 'pending',
  expiresAt: t(at),
  refundAloneAfter,
})
const OUT: Observation = { state: 'locked' }

const funded = (expiresAt?: number): Swap =>
  quoted().record('from', deposit(expiresAt), t(1_100)).record('to', ourRefund(), t(1_100))
const filled = (): Swap =>
  funded()
    .startFill(t(1_200))
    .record('to', { state: 'locked', expiresAt: t(REFUND_OPENS_AT) }, t(1_300))
const step = (swap: Swap, now: number, seen: Partial<Seen> = {}) =>
  next(swap, { from: deposit(swap.from.expiresAt ?? undefined), to: ourRefund(), ...seen }, t(now), WINDOWS)

describe('the next step of a swap, whatever its rails', () => {
  it('waits for the deposit, and refuses once the quote ran out with none', () => {
    expect(step(quoted(), 1_999)).toEqual({ do: 'wait' })
    expect(step(quoted(), 2_000)).toEqual({ do: 'refuse', reason: 'quote_expired' })
  })

  it('fills once the deposit is locked and leaves time to settle after our refund opens', () => {
    expect(step(funded(), 1_200)).toEqual({ do: 'fill' })
  })

  it('never fills first', () => {
    expect(step(quoted().record('to', ourRefund(), t(1_100)), 1_200)).toEqual({ do: 'wait' })
  })

  it('waits while the payout rail cannot say that nothing is out and when our refund would open', () => {
    expect(step(funded(), 1_200, { to: { state: 'unknown' } })).toEqual({ do: 'wait' })
    expect(step(funded(), 1_200, { to: { state: 'pending' } })).toEqual({ do: 'wait' })
  })

  it('refuses to fill against a deposit the rail does not show locked, in full, right now', () => {
    const refused = { do: 'refuse', reason: 'deposit_not_locked' }
    expect(step(funded(), 1_200, { from: { state: 'unknown' } })).toEqual(refused)
    expect(step(funded(), 1_200, { from: { state: 'locked', units: 10_000n } })).toEqual(refused)
    expect(
      step(funded(), 1_200, { from: { state: 'locked', units: 9_999n, expiresAt: t(DEPOSIT_EXPIRES_AT) } }),
    ).toEqual(refused)
  })

  it('goes by the expiry the deposit shows now, not the one recorded earlier', () => {
    expect(step(funded(), 1_200, { from: deposit(1_799) })).toEqual({ do: 'refuse', reason: 'settle_window_too_short' })
  })

  it('asks the deposit to outlast a refund we would have to make alone, where the rail names one', () => {
    const alone = (seconds: number) => step(funded(), 1_200, { to: ourRefund(REFUND_OPENS_AT, seconds) })
    expect(alone(4_000 - 1_200 - 200)).toEqual({ do: 'fill' })
    expect(alone(4_000 - 1_200 - 199)).toEqual({ do: 'refuse', reason: 'refund_alone_opens_too_late' })
  })

  it.each([
    ['quote_expired', DEPOSIT_EXPIRES_AT, 2_000],
    ['settle_window_too_short', 1_799, 1_200],
    ['refund_opens_too_late', REFUND_OPENS_AT + 99, 1_200],
  ])('refuses to fill: %s', (reason, expiresAt, now) => {
    expect(step(funded(expiresAt), now)).toEqual({ do: 'refuse', reason })
  })

  it('fills on the exact edge of both windows', () => {
    const stops = (refundOpensAt: number, now: number) =>
      whatStopsTheFill(funded(), deposit(1_800), { expiresAt: t(refundOpensAt) }, t(now), WINDOWS)
    expect(stops(1_700, 1_200)).toBeNull()
    expect(stops(1_701, 1_200)).toBe('refund_opens_too_late')
    expect(stops(1_700, 1_201)).toBe('settle_window_too_short')
  })

  it('does not send a fill twice, and asks for a person when one was never seen by the time our refund opens', () => {
    const filling = funded().startFill(t(1_200))
    expect(step(filling, REFUND_OPENS_AT - 1)).toEqual({ do: 'wait' })
    expect(step(filling, REFUND_OPENS_AT)).toEqual({
      do: 'stick',
      reason: 'the fill was started and never seen on its rail',
    })
  })

  it('waits for the claim, then refunds once the leg shows its refund open, whatever the clock says', () => {
    const open = { ...OUT, state: 'refundable' } as const
    expect(step(filled(), REFUND_OPENS_AT + 1, { to: OUT })).toEqual({ do: 'wait' })
    expect(step(filled(), REFUND_OPENS_AT - 1, { to: open })).toEqual({ do: 'refund' })
    const refunding = filled().startRefund(t(REFUND_OPENS_AT))
    expect(step(refunding, REFUND_OPENS_AT + 1, { to: open })).toEqual({ do: 'refund' })
    expect(step(refunding, REFUND_OPENS_AT + 1, { to: OUT })).toEqual({ do: 'wait' })
  })

  it('passes on what a leg warns about while it waits, the payout first, and only while it waits', () => {
    const slow = { code: 'slow', figures: { seconds: 9 } }
    const low = { code: 'low' }
    const waiting = step(filled(), REFUND_OPENS_AT - 1, { to: { ...OUT, warning: slow } })
    expect(waiting).toEqual({ do: 'wait', warning: slow })
    const both = { from: { ...deposit(), warning: low }, to: { ...OUT, warning: slow } }
    expect(step(filled(), REFUND_OPENS_AT - 1, both)).toEqual({ do: 'wait', warning: slow })
    expect(step(filled(), REFUND_OPENS_AT - 1, { ...both, to: OUT })).toEqual({ do: 'wait', warning: low })
    expect(step(filled(), REFUND_OPENS_AT, { ...both, to: { ...both.to, state: 'refundable' } })).toEqual({
      do: 'refund',
    })
  })

  it('does not push a refund at a payout the rail does not show there', () => {
    const refunding = filled().startRefund(t(REFUND_OPENS_AT))
    expect(step(refunding, REFUND_OPENS_AT + 1, { to: { state: 'unknown' } })).toEqual({ do: 'wait' })
  })

  it('settles as soon as the preimage is known, and keeps settling until the rail shows it done', () => {
    const claimed = filled().record('to', { state: 'claimed', preimage: SECRET }, t(1_400))
    expect(step(claimed, 1_500)).toEqual({ do: 'settle' })
    const settling = claimed.startSettle(t(1_500))
    expect(step(settling, 9_999)).toEqual({ do: 'settle' })
    expect(step(settling.record('from', { state: 'claimed' }, t(1_600)), 1_700)).toEqual({ do: 'wait' })
  })

  it('settles before it refunds: a claim seen late, with our refund already started, still gets us paid', () => {
    const late = filled()
      .startRefund(t(REFUND_OPENS_AT))
      .record('to', { state: 'claimed', preimage: SECRET }, t(REFUND_OPENS_AT + 10))
    expect(step(late, REFUND_OPENS_AT + 20)).toEqual({ do: 'settle' })
  })

  it('sends a fill again only where its rail says that is safe, and never refuses it', () => {
    const filling = funded().startFill(t(1_200))
    expect(step(filling, 1_300)).toEqual({ do: 'wait' })
    const again = { to: { ...ourRefund(), mayResend: true } }
    expect(step(filling, 1_300, again)).toEqual({ do: 'fill' })
    // The first one may be out, so a fill that no longer fits is left to a person.
    expect(step(funded(REFUND_OPENS_AT + 99).startFill(t(1_200)), 1_300, again)).toEqual({
      do: 'stick',
      reason: 'refund_opens_too_late',
    })
  })

  it('sticks a stored swap whose payout is claimed with no preimage on record', () => {
    const claimed = filled().record('to', { state: 'claimed', preimage: SECRET }, t(1_400))
    const blind = Swap.restore({ ...claimed.snapshot, binding: Binding.hashlock(claimed.hashlock) }, 1)
    expect(step(blind, 1_500)).toEqual({ do: 'stick', reason: 'the payout is claimed and no preimage is known' })
  })

  it('does nothing on a swap that ended or needs a person', () => {
    expect(step(funded().stick('look'), 1_200)).toEqual({ do: 'wait' })
    expect(step(funded().refuse('no'), 1_200)).toEqual({ do: 'wait' })
  })
})
