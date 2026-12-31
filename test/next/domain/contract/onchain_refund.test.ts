import { describe, expect, it } from 'vitest'
import { ONCHAIN_DUST_SATS, onchainRefundConfirmDeadline } from '@arkade-os/solver-core/core/onchainSend.js'
import * as today from '@arkade-os/solver-rails/onchain/feeBump.js'
import {
  DUST_SATS,
  FEE_RAMP_WINDOW,
  MAX_FEE_WINDOW,
  MIN_BUMP_INTERVAL,
  OnchainRefund,
  fundingFeeRate,
  isBumpDue,
} from '@arkade-os/solver-next/domain/contract/onchain_refund.js'
import { rate, t } from '../support.js'

const MINUTE = 60
const DEPOSIT_REFUND = 1_800_000_000
const DEADLINE = DEPOSIT_REFUND - 90 * MINUTE
const VSIZE = 100
// Everything above dust is 10 000 sats, so the highest fee rate is 100 sats per vbyte.
const refund = (valueSats = 10_330, batchExpiresAt: number | null = null): OnchainRefund =>
  OnchainRefund.of({
    vsize: VSIZE,
    valueSats,
    depositRefundOpensAt: t(DEPOSIT_REFUND),
    depositBatchExpiresAt: batchExpiresAt === null ? null : t(batchExpiresAt),
  })
const minutesLeft = (minutes: number) => t(DEADLINE - minutes * MINUTE)

describe('the fee of our refund of an HTLC on Bitcoin', () => {
  it('has the numbers production has', () => {
    expect(MIN_BUMP_INTERVAL.toSeconds()).toBe(today.FEE_BUMP_INTERVAL_SECONDS)
    expect(MAX_FEE_WINDOW.toSeconds()).toBe(today.FEE_BUMP_ALL_IN_SECONDS)
    expect(FEE_RAMP_WINDOW.toSeconds()).toBe(today.FEE_BUMP_RAMP_SECONDS)
    expect(DUST_SATS).toBe(ONCHAIN_DUST_SATS)
  })

  it('is the estimate far from the deadline, everything above dust near it, and climbs between', () => {
    expect(refund().fee(rate(2), null, minutesLeft(120))).toEqual({ kind: 'pay', sats: 200, feeRate: rate(2) })
    expect(refund().fee(rate(2), null, minutesLeft(40))).toEqual({ kind: 'pay', sats: 10_000, feeRate: rate(100) })
    expect(refund().fee(rate(2), null, minutesLeft(80))).toMatchObject({ kind: 'pay', sats: 1_415 })
    expect(refund().fee(rate(2), null, minutesLeft(-5))).toMatchObject({ kind: 'pay', sats: 10_000 })
  })

  it('is what production pays, at every distance from the deadline', () => {
    for (const estimate of [0.1, 1, 2.5, 40, 150]) {
      for (const minutes of [-30, 0, 39, 40, 41, 60, 119, 120, 121, 600]) {
        const now = DEADLINE - minutes * MINUTE
        const todaysRate = today.urgencyFeeRate(estimate, (10_330 - ONCHAIN_DUST_SATS) / VSIZE, DEADLINE, now)
        expect(refund().fee(rate(estimate), null, t(now)), `${estimate} sat/vB, ${minutes} min left`).toEqual({
          kind: 'pay',
          sats: today.affordableFee(VSIZE, todaysRate, 10_330, ONCHAIN_DUST_SATS),
          feeRate: rate(todaysRate),
        })
      }
    }
  })

  it('is never below what a node relays', () => {
    expect(refund().fee(rate(0.1), null, minutesLeft(120))).toEqual({ kind: 'pay', sats: 100, feeRate: rate(1) })
  })

  it('replaces a refund only by one sat per vbyte more', () => {
    expect(refund().fee(rate(2.99), rate(2), minutesLeft(120))).toEqual({ kind: 'stands', sats: 200 })
    expect(refund().fee(rate(3), rate(2), minutesLeft(120))).toEqual({ kind: 'pay', sats: 300, feeRate: rate(3) })
    expect(refund().fee(rate(2), rate(100), minutesLeft(10)).kind).toBe('stands')
  })

  it('cannot be paid by an HTLC worth less than dust and one sat per vbyte', () => {
    expect([refund(429).canPayForItself, refund(429).fee(rate(2), null, minutesLeft(120))]).toEqual([
      false,
      { kind: 'unaffordable' },
    ])
    expect([refund(430).canPayForItself, refund(430).fee(rate(2), null, minutesLeft(120)).kind]).toEqual([true, 'pay'])
    expect(today.affordableFee(VSIZE, 2, 429, ONCHAIN_DUST_SATS)).toBeNull()
  })
})

describe('the timing of our refund', () => {
  it('must confirm while the deposit can still be claimed, by the earlier of its refund and its batch', () => {
    const deadlines = [null, DEPOSIT_REFUND - 500, DEPOSIT_REFUND + 500].map((batch) => [
      refund(10_330, batch).deadline.toUnixSeconds(),
      onchainRefundConfirmDeadline(DEPOSIT_REFUND, batch ?? undefined),
    ])
    expect(deadlines).toEqual([
      [DEADLINE, DEADLINE],
      [DEADLINE - 500, DEADLINE - 500],
      [DEADLINE, DEADLINE],
    ])
  })

  it('is bumped twenty minutes after the last one was sent', () => {
    expect(isBumpDue(t(1_000), t(1_000 + 20 * MINUTE - 1))).toBe(false)
    expect(isBumpDue(t(1_000), t(1_000 + 20 * MINUTE))).toBe(true)
  })

  it('funds at a whole fee rate, never below what a node relays', () => {
    expect([0.2, 2.4, 2.5].map((estimate) => fundingFeeRate(rate(estimate)))).toEqual([1, 2, 3].map(rate))
  })
})
