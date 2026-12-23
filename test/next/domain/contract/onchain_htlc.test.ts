import { describe, expect, it } from 'vitest'
import * as today from '@arkade-os/solver-core/core/onchainSend.js'
import { FUNDING_STUCK_ALERT_SECONDS } from '@arkade-os/solver-core/core/onchainSendPlan.js'
import * as rules from '@arkade-os/solver-next/domain/contract/onchain_htlc.js'
import { MAX_LOCKUP_WAIT } from '@arkade-os/solver-next/domain/contract/arkade_lockup.js'
import { ONCHAIN_SEND_WINDOWS } from '@arkade-os/solver-next/application/routes.js'
import { Duration } from '@arkade-os/solver-next/domain/shared/time.js'
import { t } from '../support.js'

const NOW = 1_800_000_000
const DELAY = 34 * 512

describe('the rules of an onchain send against production', () => {
  it('has the same numbers', () => {
    expect(rules.CLIENT_CLAIM_TIME.toSeconds()).toBe(today.ONCHAIN_CLAIM_MARGIN_SECONDS)
    expect(rules.MEDIAN_TIME_PAST_LAG.toSeconds()).toBe(today.HTLC_REFUND_MTP_MARGIN)
    expect(rules.CSV_MARGIN.toSeconds()).toBe(today.BIP68_ARM_MARGIN_SECONDS)
    expect(rules.REFUND_CONFIRM_BUDGET.toSeconds()).toBe(today.LOCKUP_REFUND_CONFIRM_BUDGET)
    expect(rules.DEPOSIT_CLAIM_TIME.toSeconds()).toBe(today.ARKADE_CLAIM_WINDOW_SECONDS)
    expect(rules.MIN_FUNDING_WINDOW.toSeconds()).toBe(today.MIN_ONCHAIN_FUND_WINDOW)
    expect(rules.DEPOSIT_REFUND_MARGIN.toSeconds()).toBe(2 * today.ONCHAIN_ORDER_MARGIN_SECONDS)
    expect(rules.MIN_REFUND_CONFIRM_TIME.toSeconds()).toBe(today.REFUND_CONFIRM_BUDGET_SECONDS)
    expect(rules.MAX_UNCONFIRMED_FUNDING_TIME.toSeconds()).toBe(FUNDING_STUCK_ALERT_SECONDS)
    expect(MAX_LOCKUP_WAIT.toSeconds()).toBe(today.DEFAULT_ONCHAIN_LOCKUP_TIMEOUT)
  })

  it('opens the windows of the route from them', () => {
    expect(ONCHAIN_SEND_WINDOWS).toEqual({
      timeToSettle: Duration.seconds(today.MIN_ONCHAIN_FUND_WINDOW + 1),
      refundMargin: Duration.seconds(2 * today.ONCHAIN_ORDER_MARGIN_SECONDS),
      unilateralMargin: Duration.ZERO,
    })
  })

  it.each([null, DELAY])('times an HTLC whose refund delay is %s as production does', (refundCsvDelay) => {
    const terms = rules.refundTerms(t(NOW + 9_000), refundCsvDelay === null ? null : Duration.seconds(refundCsvDelay))
    const row = { htlcLocktime: NOW + 9_000, htlcRefundDelay: refundCsvDelay }
    expect(rules.quotedRefundOpensAt(terms)).toEqual(t(today.htlcRefundOpensAt(row)))
    expect(rules.depositNeededUntil(terms)).toEqual(t(today.lockupExpiryFloor(today.htlcRefundOpensAt(row))))
    for (const confirmations of [1, 3, 6]) {
      const funding = { refundLocktime: NOW + 900_000, htlcLocktime: NOW, minConfirmations: confirmations }
      const edge = rules.minClaimTime(confirmations).toSeconds()
      expect(today.evaluateOnchainSendFunding({ ...funding, now: NOW - edge }).fund).toBe(false)
      expect(today.evaluateOnchainSendFunding({ ...funding, now: NOW - edge - 1 }).fund).toBe(true)
    }
  })

  it('opens the refund of a plain HTLC a lag after its timelock, and of a delayed one from its confirmation', () => {
    const plain = rules.refundTerms(t(NOW), null)
    expect(rules.refundOpensAt(plain, null)).toEqual(t(NOW + today.HTLC_REFUND_MTP_MARGIN))
    const delayed = rules.refundTerms(t(NOW), Duration.seconds(DELAY))
    expect(rules.refundOpensAt(delayed, null)).toBeNull()
    expect(rules.refundOpensAt(delayed, t(NOW + 7))).toEqual(t(today.unifiedRefundArmsAt(NOW + 7, DELAY)))
  })

  it('reads a delay of zero as no delay', () => {
    expect(rules.refundTerms(t(NOW), Duration.ZERO)).toEqual(rules.refundTerms(t(NOW), null))
    expect(rules.refundTerms(t(NOW), Duration.seconds(DELAY)).kind).toBe(rules.RefundKind.Delayed)
  })

  it.each([undefined, NOW + 30_000])('gives a late funding the deadlines production gives it (batch: %s)', (batch) => {
    const refundLocktime = NOW + 40_000
    const { bumpBy, noReturn } = today.unifiedFillDeadlines({ refundLocktime, htlcRefundDelay: DELAY }, batch)
    expect(
      rules.lateFundingDeadlines(Duration.seconds(DELAY), t(refundLocktime), batch === undefined ? null : t(batch)),
    ).toEqual({ confirmBy: t(bumpBy), noReturn: t(noReturn) })
  })
})
