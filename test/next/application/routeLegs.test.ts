import { ONCHAIN_SEND } from '@arkade-os/solver-next/domain/swap/routes.js'
import { Route } from '@arkade-os/solver-next/domain/swap/route.js'
import { NO_GATES, RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { describe, expect, it } from 'vitest'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { Duration } from '@arkade-os/solver-next/domain/shared/time.js'
import type { FillGates } from '@arkade-os/solver-next/ports/gates.js'
import { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import type { FillWindows } from '@arkade-os/solver-next/domain/swap/next_step.js'
import { quoted, t } from '../domain/support.js'

const WINDOWS: FillWindows = {
  timeToSettle: Duration.seconds(600),
  refundMargin: Duration.seconds(100),
  unilateralMargin: Duration.seconds(200),
}
const DEPOSIT: Observation = { state: 'locked', units: 10_000n, refundOpensAt: t(4_000) }
const PAYOUT = Observation.pending({ refundOpensAt: t(3_000), unilateralRefundAfter: null })
const legs = { from: { observe: async () => DEPOSIT }, to: { observe: async () => PAYOUT } }
const funded = quoted().record('from', DEPOSIT, t(1_100))

describe('the last gates before a fill', () => {
  const asked: string[] = []
  const gates = (approved: boolean, ours: boolean): FillGates => ({
    isApproved: async () => (asked.push('approved'), approved),
    takeDeposit: async () => (asked.push('takeDeposit'), ours),
  })
  const stepWith = async (g: FillGates = NO_GATES) => (
    asked.splice(0),
    (await new RouteLegs(Route.of(ONCHAIN_SEND.ends, WINDOWS), legs, g).decide(funded, t(1_200))).step
  )

  it('fills when nothing holds it back, and asks no gate when none is given', async () => {
    expect(await stepWith()).toEqual({ kind: 'fill' })
    expect(await stepWith(gates(true, true))).toEqual({ kind: 'fill' })
    expect(asked).toEqual(['approved', 'takeDeposit'])
  })

  it('waits while an admin holds the fill, without taking the deposit', async () => {
    expect(await stepWith(gates(false, true))).toEqual({ kind: 'wait' })
    expect(asked).toEqual(['approved'])
  })

  it('refuses when the deposit already backs another swap', async () => {
    expect(await stepWith(gates(true, false))).toEqual({
      kind: 'refuse',
      reason: Reason.of(ReasonCode.DepositTakenElsewhere),
    })
  })

  it('halts a fill already started when the deposit backs another swap: it may be out', async () => {
    const again = { from: legs.from, to: { observe: async () => Observation.pendingResendable(PAYOUT) } }
    const route = new RouteLegs(Route.of(ONCHAIN_SEND.ends, WINDOWS), again, gates(true, false))
    const { step } = await route.decide(funded.startFill(t(1_150)), t(1_200))
    expect(step).toEqual({ kind: 'halt', reason: Reason.of(ReasonCode.DepositTakenElsewhere) })
  })

  it('asks no gate when the fill is already stopped', async () => {
    asked.splice(0)
    const late = (
      await new RouteLegs(Route.of(ONCHAIN_SEND.ends, WINDOWS), legs, gates(true, false)).decide(funded, t(3_500))
    ).step
    expect(late.kind).toBe('refuse')
    expect(asked).toEqual([])
  })
})

describe('a pass that records something new', () => {
  it('waits for the next one, and still passes on what the leg warned about', async () => {
    const warning = { code: 'late', figures: { secondsLeft: 5 } }
    const found = { from: legs.from, to: { observe: async (): Promise<Observation> => ({ state: 'locked', warning }) } }
    const decision = await new RouteLegs(Route.of(ONCHAIN_SEND.ends, WINDOWS), found, NO_GATES).decide(funded, t(1_200))
    expect([decision.swap.to.state, decision.step]).toEqual(['locked', { kind: 'wait', warning }])
  })
})
