import { describe, expect, it } from 'vitest'
import { decide } from '@arkade-os/solver-next/application/decide.js'
import { Duration } from '@arkade-os/solver-next/domain/shared/time.js'
import type { FillGates } from '@arkade-os/solver-next/ports/gates.js'
import type { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import type { FillWindows } from '@arkade-os/solver-next/domain/swap/next_step.js'
import { quoted, t } from '../domain/support.js'

const WINDOWS: FillWindows = {
  timeToSettle: Duration.seconds(600),
  spareAfterRefundOpens: Duration.seconds(100),
  spareAfterRefundAlone: Duration.seconds(200),
}
const DEPOSIT: Observation = { state: 'locked', units: 10_000n, refundOpensAt: t(4_000) }
const PAYOUT: Observation = { state: 'pending', refundOpensAt: t(3_000) }
const legs = { from: { observe: async () => DEPOSIT }, to: { observe: async () => PAYOUT } }
const funded = quoted().record('from', DEPOSIT, t(1_100))

describe('the last gates before a fill', () => {
  const asked: string[] = []
  const gates = (approved: boolean, ours: boolean): FillGates => ({
    approved: async () => (asked.push('approved'), approved),
    takeDeposit: async () => (asked.push('takeDeposit'), ours),
  })
  const stepWith = async (g?: FillGates) => (asked.splice(0), (await decide(funded, legs, t(1_200), WINDOWS, g)).step)

  it('fills when nothing holds it back, and asks no gate when none is given', async () => {
    expect(await stepWith()).toEqual({ kind: 'fill' })
    expect(await stepWith(gates(true, true))).toEqual({ kind: 'fill' })
    expect(asked).toEqual(['approved', 'takeDeposit'])
  })

  it('waits while an operator holds the fill, without taking the deposit', async () => {
    expect(await stepWith(gates(false, true))).toEqual({ kind: 'wait' })
    expect(asked).toEqual(['approved'])
  })

  it('refuses when the deposit already backs another swap', async () => {
    expect(await stepWith(gates(true, false))).toEqual({ kind: 'refuse', reason: 'deposit_taken_elsewhere' })
  })

  it('asks no gate when the fill is already stopped', async () => {
    asked.splice(0)
    const late = (await decide(funded, legs, t(3_500), WINDOWS, gates(true, false))).step
    expect(late.kind).toBe('refuse')
    expect(asked).toEqual([])
  })
})

describe('a pass that records something new', () => {
  it('waits for the next one, and still passes on what the leg warned about', async () => {
    const warning = { code: 'late', figures: { secondsLeft: 5 } }
    const found = { from: legs.from, to: { observe: async (): Promise<Observation> => ({ state: 'locked', warning }) } }
    const decision = await decide(funded, found, t(1_200), WINDOWS)
    expect([decision.swap.to.state, decision.step]).toEqual(['locked', { kind: 'wait', warning }])
  })
})
