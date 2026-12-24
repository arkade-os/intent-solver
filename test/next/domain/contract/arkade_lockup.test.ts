import { describe, expect, it } from 'vitest'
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
      reason: 'overfunded lockup: 10001 > 10000 sats',
      heldSats: 10_001,
    })
  })

  it('is refused when the amount came in too many outputs, or where a claim cannot spend it', () => {
    const five = { heldSats: 10_000, spendableSats: [2_000, 2_000, 2_000, 2_000, 2_000] }
    expect(ArkadeLockup.of(rules()).step(five, NOW)).toMatchObject({ reason: 'lockup funded in 5 outputs, over 4' })
    expect(ArkadeLockup.of(rules()).step({ heldSats: 10_000, spendableSats: [] }, NOW)).toMatchObject({
      reason: 'lockup funded on an asset vtxo a claim cannot spend: 10000 held, 0 spendable',
    })
  })

  it('waits the longest wait and no less for a quote with no invoice to outlive', () => {
    const open = rules({ invoiceExpiresAt: null, quotedAt: after(-15 * MINUTE + 1) })
    const whole = wholeLockup()
    expect(ArkadeLockup.of(open).step(whole, NOW)).toEqual({ kind: 'adopt' })
    expect(ArkadeLockup.of({ ...open, quotedAt: after(-15 * MINUTE) }).step(whole, NOW)).toMatchObject({
      reason: 'lockup arrived after the funding deadline',
    })
  })

  it('is refused once the wait is over, in words that say what arrived', () => {
    const late = rules({ quotedAt: after(-15 * MINUTE) })
    expect(ArkadeLockup.of(late).step({ heldSats: 0, spendableSats: [] }, NOW)).toEqual({
      kind: 'refuse',
      reason: 'lockup timeout',
      heldSats: null,
    })
    expect(ArkadeLockup.of(late).step({ heldSats: 4_000, spendableSats: [4_000] }, NOW)).toMatchObject({
      reason: 'lockup timeout with partial 4000 sats',
      heldSats: 4_000,
    })
    expect(ArkadeLockup.of(late).step(wholeLockup(), NOW)).toMatchObject({
      reason: 'lockup arrived after the funding deadline',
    })
    const expired = rules({ invoiceExpiresAt: NOW })
    expect(ArkadeLockup.of(expired).step(wholeLockup(), NOW)).toMatchObject({
      reason: 'invoice expired before funding completed',
    })
  })
})
