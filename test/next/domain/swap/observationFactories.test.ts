import { describe, expect, it } from 'vitest'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { Duration } from '@arkade-os/solver-next/domain/shared/time.js'
import { Observation, Reference } from '@arkade-os/solver-next/domain/swap/leg.js'
import { SECRET, t } from '../support.js'

const reference = Reference.of('aa:0')
const warning = { code: 'funding_unconfirmed' }
const figures = { held: '1', needed: '2' }

describe('Observation factories', () => {
  it('builds the state each one names', () => {
    expect(Observation.unknown()).toStrictEqual({ state: 'unknown' })
    expect(Observation.locked()).toStrictEqual({ state: 'locked' })
    expect(Observation.refundable()).toStrictEqual({ state: 'refundable' })
    expect(Observation.claimed()).toStrictEqual({ state: 'claimed' })
    expect(Observation.refunded()).toStrictEqual({ state: 'refunded' })
  })

  it('keeps what the rail knew about value that is held', () => {
    const held = { units: 5n, refundOpensAt: t(3_000), reference, warning }
    expect(Observation.locked(held)).toStrictEqual({ state: 'locked', ...held })
    expect(Observation.refundable(held)).toStrictEqual({ state: 'refundable', ...held })
    expect(Observation.claimed({ preimage: SECRET, reference, warning })).toStrictEqual({
      state: 'claimed',
      preimage: SECRET,
      reference,
      warning,
    })
    expect(Observation.refunded(reference)).toStrictEqual({ state: 'refunded', reference })
  })

  it('always states whether a pending fill was not sent and whether it may be sent again', () => {
    const fill = { refundOpensAt: t(3_000), unilateralRefundAfter: Duration.seconds(60) }
    const pending = Observation.pending(fill)
    expect(Observation.pending()).toStrictEqual({ state: 'pending', wasNotSent: false, canResend: false })
    expect(pending).toStrictEqual({ state: 'pending', ...fill, wasNotSent: false, canResend: false })
    expect(Observation.pending({ ...fill, unilateralRefundAfter: null })).toStrictEqual({
      state: 'pending',
      refundOpensAt: t(3_000),
      wasNotSent: false,
      canResend: false,
    })
    expect(Observation.pendingNotSent()).toStrictEqual({ state: 'pending', wasNotSent: true, canResend: false })
    expect(Observation.pendingNotSentResendable(fill)).toStrictEqual({
      state: 'pending',
      ...fill,
      wasNotSent: true,
      canResend: true,
    })
    expect(Observation.pendingResendable(pending)).toStrictEqual({ ...pending, canResend: true })
  })

  it('always states whether anything of ours is out on an unusable leg', () => {
    const short = Reason.of(ReasonCode.DepositShort)
    const failed = Reason.of(ReasonCode.PaymentFailed)
    expect(Observation.unusable(short)).toStrictEqual({ state: 'unusable', reason: short, wasNotSent: false })
    expect(Observation.unusable(short, { units: 5n })).toStrictEqual({
      state: 'unusable',
      reason: short,
      units: 5n,
      wasNotSent: false,
    })
    expect(Observation.unusableNotSent(failed)).toStrictEqual({
      state: 'unusable',
      reason: failed,
      wasNotSent: true,
    })
  })
})
