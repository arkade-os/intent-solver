import { describe, expect, it } from 'vitest'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { ArkadeLockup, type LockupRules } from '@arkade-os/solver-next/domain/contract/arkade_lockup.js'
import { Duration } from '@arkade-os/solver-next/domain/shared/time.js'
import { t } from '../support.js'

const MINUTE = 60
const NOW = t(1_800_000_000)
const after = (seconds: number) => t(NOW.toUnixSeconds() + seconds)

const rules = (override: Partial<LockupRules> = {}): LockupRules => ({
  amountSats: 10_000,
  maxOutputs: 4,
  quotedAt: after(-MINUTE),
  invoiceExpiresAt: after(30 * MINUTE),
  maxWait: Duration.seconds(15 * MINUTE),
  ...override,
})

const wholeLockup = () => ({ heldSats: 10_000, spendableSats: [10_000] })

describe('the client lockup of a Lightning send', () => {
  it('is adopted when exactly the amount is spendable, and waited for while less is', () => {
    expect(ArkadeLockup.of(rules()).step(wholeLockup(), NOW)).toEqual({ kind: 'adopt' })
    expect(ArkadeLockup.of(rules()).step({ heldSats: 4_000, spendableSats: [4_000] }, NOW)).toEqual({ kind: 'wait' })
    expect(ArkadeLockup.of(rules()).step({ heldSats: 0, spendableSats: [] }, NOW)).toEqual({ kind: 'wait' })
  })

  it('is refused at once when it holds more than the amount, saying what the client has to take back', () => {
    expect(ArkadeLockup.of(rules()).step({ heldSats: 10_001, spendableSats: [10_001] }, NOW)).toEqual({
      kind: 'refuse',
      reason: Reason.lockupOverfunded({ claimableSats: 10_001, amountSats: 10_000 }),
      heldSats: 10_001,
    })
  })

  it('is refused when the amount came in too many outputs, or where a claim cannot spend it', () => {
    const five = { heldSats: 10_000, spendableSats: [2_000, 2_000, 2_000, 2_000, 2_000] }
    expect(ArkadeLockup.of(rules()).step(five, NOW)).toMatchObject({
      reason: Reason.lockupInTooManyOutputs({ outputs: 5, maxOutputs: 4 }),
    })
    expect(ArkadeLockup.of(rules()).step({ heldSats: 10_000, spendableSats: [] }, NOW)).toMatchObject({
      reason: Reason.lockupOnAssetOutput({ heldSats: 10_000, spendableSats: 0 }),
    })
  })

  it('waits the longest wait and no less for a quote with no invoice to outlive', () => {
    const open = rules({ invoiceExpiresAt: null, quotedAt: after(-15 * MINUTE + 1) })
    const whole = wholeLockup()
    expect(ArkadeLockup.of(open).step(whole, NOW)).toEqual({ kind: 'adopt' })
    expect(ArkadeLockup.of({ ...open, quotedAt: after(-15 * MINUTE) }).step(whole, NOW)).toMatchObject({
      reason: Reason.of(ReasonCode.LockupArrivedLate),
    })
  })

  it('is refused once the wait is over, in words that say what arrived', () => {
    const late = rules({ quotedAt: after(-15 * MINUTE) })
    expect(ArkadeLockup.of(late).step({ heldSats: 0, spendableSats: [] }, NOW)).toEqual({
      kind: 'refuse',
      reason: Reason.of(ReasonCode.LockupTimeout),
      heldSats: null,
    })
    expect(ArkadeLockup.of(late).step({ heldSats: 4_000, spendableSats: [4_000] }, NOW)).toMatchObject({
      reason: Reason.lockupTimeoutPartial(4_000),
      heldSats: 4_000,
    })
    expect(ArkadeLockup.of(late).step(wholeLockup(), NOW)).toMatchObject({
      reason: Reason.of(ReasonCode.LockupArrivedLate),
    })
    const expired = rules({ invoiceExpiresAt: NOW })
    expect(ArkadeLockup.of(expired).step(wholeLockup(), NOW)).toMatchObject({
      reason: Reason.of(ReasonCode.InvoiceExpiredBeforeFunding),
    })
  })
})
