import { describe, expect, it } from 'vitest'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

describe('a reason', () => {
  const failed = Reason.of(ReasonCode.PaymentFailed)

  it('names its code and carries only the data that code has', () => {
    expect([failed.code, failed.data, failed.after]).toEqual(['payment_failed', null, null])
    expect(Reason.lockupTimeoutPartial(4_000).data).toEqual({ claimableSats: 4_000 })
    expect(Reason.depositNotLocked(9_999n, 10_000n).data).toEqual({ heldUnits: '9999', neededUnits: '10000' })
  })

  it('keeps the reason it came after', () => {
    const notReturned = Reason.depositNotReturned(failed)
    expect([notReturned.code, notReturned.after]).toEqual(['deposit_not_returned', failed])
  })

  it('equals another by code, data and what it came after', () => {
    expect(failed.equals(Reason.of(ReasonCode.PaymentFailed))).toBe(true)
    expect(failed.equals(Reason.of(ReasonCode.LockupTimeout))).toBe(false)
    expect(failed.equals(null)).toBe(false)
    expect(Reason.lockupTimeoutPartial(1).equals(Reason.lockupTimeoutPartial(2))).toBe(false)
    expect(Reason.outputsUncollected(['a:0', 'b:1']).equals(Reason.outputsUncollected(['a:0', 'b:1']))).toBe(true)
    expect(Reason.depositNotReturned(failed).equals(Reason.depositNotReturned(failed))).toBe(true)
    expect(Reason.depositNotReturned(failed).equals(Reason.depositNotReturned(null))).toBe(false)
  })

  it('narrows to the data of the code it is asked about', () => {
    const reason: Reason = Reason.refundedOffchain(OutputScript.of('5120ab'))
    expect(reason.is(ReasonCode.RefundedOffchain) && reason.data.pkScript).toBe('5120ab')
  })

  it('has no two codes alike', () => {
    const codes = Object.values(ReasonCode)
    expect(new Set(codes).size).toBe(codes.length)
  })
})
