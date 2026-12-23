import { describe, expect, it } from 'vitest'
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

  it('says a pending fill was not sent, or may be sent again, only through its own factory', () => {
    const terms = { refundOpensAt: t(3_000), unilateralRefundAfter: Duration.seconds(60) }
    const pending = Observation.pending(terms)
    expect(Observation.pending()).toStrictEqual({ state: 'pending' })
    expect(pending).toStrictEqual({ state: 'pending', ...terms })
    expect(Observation.pendingNotSent()).toStrictEqual({ state: 'pending', wasNotSent: true })
    expect(Observation.pendingResendable(pending)).toStrictEqual({ state: 'pending', ...terms, canResend: true })
  })

  it('says nothing of ours is out on an unusable leg only through its own factory', () => {
    expect(Observation.unusable('short')).toStrictEqual({ state: 'unusable', reason: 'short' })
    expect(Observation.unusable('short', { figures, units: 5n })).toStrictEqual({
      state: 'unusable',
      reason: 'short',
      figures,
      units: 5n,
    })
    expect(Observation.unusableNotSent('failed')).toStrictEqual({
      state: 'unusable',
      reason: 'failed',
      wasNotSent: true,
    })
  })
})
