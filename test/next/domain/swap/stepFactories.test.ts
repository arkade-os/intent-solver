import { describe, expect, it } from 'vitest'
import { Step } from '@arkade-os/solver-next/domain/swap/next_step.js'

describe('Step factories', () => {
  it('builds the step each one names', () => {
    expect(Step.fill()).toStrictEqual({ kind: 'fill' })
    expect(Step.settle()).toStrictEqual({ kind: 'settle' })
    expect(Step.refund()).toStrictEqual({ kind: 'refund' })
    expect(Step.refuse('quote_expired')).toStrictEqual({ kind: 'refuse', reason: 'quote_expired' })
    expect(Step.halt('no preimage')).toStrictEqual({ kind: 'halt', reason: 'no preimage' })
  })

  it('carries a warning on a wait only when there is one', () => {
    const warning = { code: 'funding_unconfirmed', figures: { txid: 'aa' } }
    expect(Step.wait()).toStrictEqual({ kind: 'wait' })
    expect(Step.wait(warning)).toStrictEqual({ kind: 'wait', warning })
  })
})
