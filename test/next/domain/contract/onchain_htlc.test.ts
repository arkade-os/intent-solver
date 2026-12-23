import { describe, expect, it } from 'vitest'
import * as today from '@arkade-os/solver-core/core/onchainSend.js'
import { FUNDING_STUCK_ALERT_SECONDS } from '@arkade-os/solver-core/core/onchainSendPlan.js'
import * as rules from '@arkade-os/solver-next/domain/contract/onchain_htlc.js'
import { LONGEST_WAIT_FOR_THE_LOCKUP } from '@arkade-os/solver-next/domain/contract/arkade_lockup.js'
import { ONCHAIN_SEND_WINDOWS } from '@arkade-os/solver-next/application/routes.js'
import { Seconds } from '@arkade-os/solver-next/domain/shared/time.js'
import { t } from '../support.js'

const NOW = 1_800_000_000
const DELAY = 34 * 512

describe('the rules of an onchain send against production', () => {
  it('has the same numbers', () => {
    expect(rules.TIME_THE_CLIENT_NEEDS_TO_CLAIM).toBe(today.ONCHAIN_CLAIM_MARGIN_SECONDS)
    expect(rules.REFUND_TIMELOCK_LAG).toBe(today.HTLC_REFUND_MTP_MARGIN)
    expect(rules.SPARE_AFTER_THE_REFUND_DELAY).toBe(today.BIP68_ARM_MARGIN_SECONDS)
    expect(rules.TIME_FOR_OUR_REFUND_TO_CONFIRM).toBe(today.LOCKUP_REFUND_CONFIRM_BUDGET)
    expect(rules.TIME_TO_COLLECT_THE_DEPOSIT).toBe(today.ARKADE_CLAIM_WINDOW_SECONDS)
    expect(rules.SHORTEST_TIME_LEFT_TO_FUND).toBe(today.MIN_ONCHAIN_FUND_WINDOW)
    expect(rules.DEPOSIT_OUTLASTS_OUR_REFUND_BY).toBe(2 * today.ONCHAIN_ORDER_MARGIN_SECONDS)
    expect(rules.LEAST_TIME_FOR_OUR_REFUND_TO_CONFIRM).toBe(today.REFUND_CONFIRM_BUDGET_SECONDS)
    expect(rules.FUNDING_UNCONFIRMED_TOO_LONG).toBe(FUNDING_STUCK_ALERT_SECONDS)
    expect(LONGEST_WAIT_FOR_THE_LOCKUP).toBe(today.DEFAULT_ONCHAIN_LOCKUP_TIMEOUT)
  })

  it('opens the windows of the route from them', () => {
    expect(ONCHAIN_SEND_WINDOWS).toEqual({
      timeToSettle: today.MIN_ONCHAIN_FUND_WINDOW + 1,
      spareAfterRefundOpens: 2 * today.ONCHAIN_ORDER_MARGIN_SECONDS,
      spareAfterRefundAlone: 0,
    })
  })

  it.each([null, DELAY])('times an HTLC whose refund delay is %s as production does', (refundDelay) => {
    const terms = rules.refundTerms(NOW + 9_000, refundDelay)
    const row = { htlcLocktime: terms.refundNotBefore, htlcRefundDelay: refundDelay }
    expect(rules.refundOpensAsQuoted(terms)).toBe(today.htlcRefundOpensAt(row))
    expect(rules.depositNeededUntil(terms)).toBe(today.lockupExpiryFloor(today.htlcRefundOpensAt(row)))
    for (const confirmations of [1, 3, 6]) {
      const funding = { refundLocktime: NOW + 900_000, htlcLocktime: NOW, minConfirmations: confirmations }
      const edge = rules.timeTheClaimNeeds(confirmations)
      expect(today.evaluateOnchainSendFunding({ ...funding, now: NOW - edge }).fund).toBe(false)
      expect(today.evaluateOnchainSendFunding({ ...funding, now: NOW - edge - 1 }).fund).toBe(true)
    }
  })

  it('opens the refund of a plain HTLC a lag after its timelock, and of a delayed one from its confirmation', () => {
    const plain = rules.refundTerms(NOW, null)
    expect(rules.refundOpensAt(plain, null)).toBe(NOW + today.HTLC_REFUND_MTP_MARGIN)
    const delayed = rules.refundTerms(NOW, DELAY)
    expect(rules.refundOpensAt(delayed, null)).toBeNull()
    expect(rules.refundOpensAt(delayed, t(NOW + 7))).toBe(today.unifiedRefundArmsAt(NOW + 7, DELAY))
  })

  it('reads a delay of zero as no delay', () => {
    expect(rules.refundTerms(NOW, 0)).toEqual(rules.refundTerms(NOW, null))
    expect(rules.refundTerms(NOW, DELAY).kind).toBe(rules.RefundKind.Delayed)
  })

  it.each([undefined, NOW + 30_000])('gives a late funding the deadlines production gives it (batch: %s)', (batch) => {
    const refundLocktime = NOW + 40_000
    const { bumpBy, noReturn } = today.unifiedFillDeadlines({ refundLocktime, htlcRefundDelay: DELAY }, batch)
    expect(
      rules.lateFundingDeadlines(Seconds.of(DELAY), t(refundLocktime), batch === undefined ? null : t(batch)),
    ).toEqual({ confirmBy: bumpBy, noReturn })
  })
})
