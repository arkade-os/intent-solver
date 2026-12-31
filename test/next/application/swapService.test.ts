import { ASSET_RFQ, LIGHTNING_SEND, ONCHAIN_SEND } from '@arkade-os/solver-next/domain/swap/routes.js'
import { NO_GATES, RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { describe, expect, it } from 'vitest'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { SwapService } from '@arkade-os/solver-next/application/swap_service.js'
import {
  FillDeferred,
  RuleViolated,
  StaleSwap,
  SwapNotFound,
  UnknownRoute,
} from '@arkade-os/solver-next/domain/shared/error.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Duration } from '@arkade-os/solver-next/domain/shared/time.js'
import { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import { Binding } from '@arkade-os/solver-next/domain/swap/binding.js'
import type { FillWindows } from '@arkade-os/solver-next/domain/swap/next_step.js'
import type { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import type { FillGates } from '@arkade-os/solver-next/ports/gates.js'
import {
  DepositReturnKind,
  Fill,
  SettlementKind,
  Transfer,
  type FromLeg,
  type ToLeg,
} from '@arkade-os/solver-next/ports/leg.js'
import { btc, quoted, ref, SECRET, t } from '../domain/support.js'
import { MemorySwaps } from './support.js'

const WINDOWS: FillWindows = {
  timeToSettle: Duration.seconds(600),
  refundMargin: Duration.seconds(100),
  unilateralMargin: Duration.seconds(200),
}
const ID = SwapId.of('swap-1')
const DEPOSIT = Observation.locked({ units: 10_000n, refundOpensAt: t(4_000) })
const TERMS = { refundOpensAt: t(3_000), unilateralRefundAfter: null }
const PAYOUT = Observation.pending(TERMS)
const UNKNOWN = Observation.unknown()

const send = (): Swap =>
  quoted({ to: { rail: 'lightning', amount: btc(9_990n), contract: 'lightning', version: null } })
const funded = (swap = send()): Swap => swap.record('from', DEPOSIT, t(1_100)).record('to', PAYOUT, t(1_100))
const filling = (): Swap => funded().startFill(t(1_150))
const paid = (): Swap => filling().record('to', Observation.claimed({ preimage: SECRET }), t(1_160))

const NOT_SENT = 'nothing was sent'
const fillNotSent = async (): Promise<Fill> => Fill.notSent(NOT_SENT)
const fillPrepared = async (): Promise<Fill> => Fill.prepared()

interface Script {
  from?: Observation
  to?: Observation
  hasUnrecordedFill?: boolean
  fill?: () => Promise<Fill>
  settle?: () => Promise<Transfer>
  returned?: () => Promise<Transfer>
  payoutRefund?: () => Promise<Transfer>
  gates?: FillGates
}

const world = (swap: Swap, script: Script, route = LIGHTNING_SEND) => {
  const calls: string[] = []
  const swaps = new MemorySwaps(swap)
  const act = <T>(name: string, run: (() => Promise<T>) | undefined, otherwise: T): Promise<T> => {
    calls.push(`${name} after ${swaps.saved.length} saves`)
    return run ? run() : Promise.resolve(otherwise)
  }
  const from: FromLeg = {
    observe: async () => script.from ?? UNKNOWN,
    settlement: {
      kind: SettlementKind.ByClaim,
      settle: () => act('settle', script.settle, Transfer.final(ref('claim-tx'))),
    },
    depositReturn: {
      kind: DepositReturnKind.ByUs,
      refund: () => act('return', script.returned, Transfer.final(ref('refund-tx'))),
    },
    closeDeposit: () => act('close', undefined, undefined),
  }
  const to: ToLeg = {
    observe: async () => script.to ?? UNKNOWN,
    fill: () => act('fill', script.fill, Fill.sent(ref('pay-1'))),
    refund: () => act('refund', script.payoutRefund, Transfer.partial(ref('our-refund'))),
    hasUnrecordedFill: async () => script.hasUnrecordedFill ?? false,
  }
  const service = new SwapService([new RouteLegs(route.with(WINDOWS), { from, to }, script.gates ?? NO_GATES)], swaps)
  const states = () => swaps.saved.map((saved) => `${saved.state} ${saved.from.state}/${saved.to.state}`)
  return { service, swaps, calls, states }
}

describe('advance, one step at a time', () => {
  it('changes nothing and saves nothing while there is nothing to do', async () => {
    const { service, swaps, calls } = world(send(), { from: Observation.pending() })
    const pass = await service.advance(ID, t(1_200))
    expect([pass.step, pass.hasMoved, swaps.saved, calls]).toEqual([{ kind: 'wait' }, false, [], []])
  })

  it('saves what the legs show, and leaves the step to the pass after', async () => {
    const { service, states, calls } = world(send(), { from: DEPOSIT })
    const pass = await service.advance(ID, t(1_200))
    expect([pass.hasMoved, states(), calls]).toEqual([true, ['funded locked/pending'], []])
  })

  it('saves that it is about to fill before it fills, then what the fill is called', async () => {
    const { service, states, calls } = world(funded(), { from: DEPOSIT, to: PAYOUT })
    const pass = await service.advance(ID, t(1_200))
    expect(states()).toEqual(['filling locked/locking', 'filling locked/locking'])
    expect(calls).toEqual(['fill after 1 saves'])
    expect([pass.step, pass.swap.to.fact('funding'), pass.swap.to.since]).toEqual([{ kind: 'fill' }, 'pay-1', t(1_200)])
  })

  it('sends nothing on the pass that prepared the fill: the next one asks the gates again and sends', async () => {
    const { service, states, calls } = world(funded(), { from: DEPOSIT, to: PAYOUT, fill: fillPrepared })
    expect((await service.advance(ID, t(1_150))).hasMoved).toBe(true)
    expect([states(), calls]).toEqual([['filling locked/locking'], ['fill after 1 saves']])
  })

  it('ends the swap with the fill when one transaction pays the client and takes the deposit', async () => {
    const payment = { rail: 'arkade', amount: btc(9_990n), contract: 'asset_swap_payout', version: null } as const
    const offer = { rail: 'arkade', amount: btc(10_000n), contract: 'asset_swap', version: null } as const
    const atOffer = funded(quoted({ binding: Binding.atomic(), from: offer, to: payment }))
    const paysAndTakes = { from: DEPOSIT, to: PAYOUT, fill: async () => Fill.final(ref('fill-tx')) }
    const { service, states, calls } = world(atOffer, paysAndTakes, ASSET_RFQ)
    const { swap } = await service.advance(ID, t(1_200))
    expect([states(), calls]).toEqual([['filling locked/locking', 'settled claimed/claimed'], ['fill after 1 saves']])
    expect([swap.to.fact('funding'), swap.from.fact('claim')]).toEqual(['fill-tx', 'fill-tx'])
  })

  it('saves that it is about to settle before it settles, then the claim', async () => {
    const { service, states, calls } = world(paid(), { from: DEPOSIT })
    const pass = await service.advance(ID, t(1_200))
    expect(states()).toEqual(['settling claiming/claimed', 'settled claimed/claimed'])
    expect([calls, pass.swap.from.fact('claim')]).toEqual([['settle after 1 saves'], 'claim-tx'])
  })

  it('keeps the transaction of a claim that left part of the deposit out, and does not call it settled', async () => {
    const partial = { from: DEPOSIT, settle: async () => Transfer.partial(ref('claim-tx')) }
    const { service, states } = world(paid(), partial)
    const pass = await service.advance(ID, t(1_200))
    expect(states().at(-1)).toBe('settling claiming/claimed')
    expect(pass.swap.from.fact('claim')).toBe('claim-tx')
  })

  it('refuses a fill that comes too late, and leaves the deposit to a later pass', async () => {
    const { service, states, calls } = world(funded(), { from: DEPOSIT, to: PAYOUT })
    const pass = await service.advance(ID, t(3_500))
    expect([pass.step, states(), calls]).toEqual([
      { kind: 'refuse', reason: Reason.of(ReasonCode.QuoteExpired) },
      ['refused locked/pending'],
      [],
    ])
    const sweep = await service.advance(ID, t(3_600))
    expect([states().at(-1), calls, sweep.swap.from.fact('refund')]).toEqual([
      'refused refunded/pending',
      ['return after 1 saves'],
      'refund-tx',
    ])
  })

  it('halts a fill that was started and never seen once its refund is due', async () => {
    const { service, states, calls } = world(filling(), {})
    const pass = await service.advance(ID, t(3_000))
    expect([pass.step.kind, states(), calls]).toEqual(['halt', ['stuck locked/locking'], []])
  })

  it('starts our refund before it sends it, and waits for the rail to say it is back', async () => {
    const locked = funded(quoted())
      .startFill(t(1_150))
      .record('to', Observation.locked({ reference: ref('htlc') }), t(1_160))
    const { service, states, calls } = world(locked, { to: Observation.refundable() }, ONCHAIN_SEND)
    const pass = await service.advance(ID, t(5_000))
    expect(states()).toEqual(['refunding locked/refunding', 'refunding locked/refunding'])
    expect([calls, pass.swap.to.fact('refund')]).toEqual([['refund after 1 saves'], 'our-refund'])
  })
})

describe('a swap refused before anything was locked', () => {
  it('closes the deposit on its rail before it is saved as refused', async () => {
    const late = { from: UNKNOWN, to: PAYOUT }
    const { service, states, calls } = world(send(), late)
    await service.advance(ID, t(9_000_000))
    expect([calls, states()]).toEqual([['close after 0 saves'], ['refused pending/pending']])
  })
})

describe('a refund of our payout', () => {
  const locked = (): Swap =>
    funded(quoted())
      .startFill(t(1_150))
      .record('to', Observation.locked({ reference: ref('htlc') }), t(1_160))
  const refunding = (payoutRefund: Script['payoutRefund']) =>
    world(locked(), { to: Observation.refundable(), payoutRefund }, ONCHAIN_SEND)

  it('is recorded as back at once when the rail says it is final', async () => {
    const { service, states } = refunding(async () => Transfer.final(ref('back')))
    const pass = await service.advance(ID, t(5_000))
    expect(states()).toEqual(['refunding locked/refunding', 'refunded locked/refunded'])
    expect(pass.swap.to.fact('refund')).toBe('back')
  })

  it('stays started when the rail has nothing of ours to send back', async () => {
    const { service, states } = refunding(async () => Transfer.notSent(NOT_SENT))
    await service.advance(ID, t(5_000))
    expect(states()).toEqual(['refunding locked/refunding'])
  })

  it('halts for the reason the leg gives once the leg gives up', async () => {
    const blocked = Reason.refundFailing('server down')
    const { service } = refunding(async () => Transfer.blocked(blocked))
    const pass = await service.advance(ID, t(5_000))
    expect([pass.swap.state, pass.swap.outcomeReason]).toEqual(['stuck', blocked])
  })
})

describe('a fill the rail did not take', () => {
  it('is taken back and thrown on when nothing moved and nothing says it never will', async () => {
    const deferred = async () => Fill.deferred('the lockup was not funded')
    const { service, states } = world(funded(), { from: DEPOSIT, to: PAYOUT, fill: deferred })
    await expect(service.advance(ID, t(1_200))).rejects.toBeInstanceOf(FillDeferred)
    expect(states()).toEqual(['filling locked/locking', 'funded locked/pending'])
  })

  it('is refused, and the deposit handed back, when it is certain that nothing was sent', async () => {
    const { service, states } = world(funded(), { from: DEPOSIT, to: PAYOUT, fill: fillNotSent })
    const pass = await service.advance(ID, t(1_200))
    expect(states()).toEqual(['filling locked/locking', 'refused locked/pending', 'refused refunded/pending'])
    expect(pass.swap.outcomeReason).toEqual(Reason.of(ReasonCode.FillNotSent))
  })

  it('is not refused on a resend: that says nothing of the send before it', async () => {
    const again = { from: DEPOSIT, to: Observation.pendingResendable(PAYOUT), fill: fillNotSent }
    const { service, states, calls } = world(filling(), again)
    await service.advance(ID, t(1_200))
    expect([states(), calls]).toEqual([['filling locked/locking'], ['fill after 1 saves']])
  })

  it('stays started when the fill throws, and is sent once by the pass that finds it never left', async () => {
    let isDown = true
    const script: Script = {
      from: DEPOSIT,
      to: PAYOUT,
      fill: async () => (isDown ? Promise.reject(new Error('node unreachable')) : Fill.sent(ref('pay-1'))),
    }
    const { service, swaps, calls, states } = world(funded(), script)
    await expect(service.advance(ID, t(1_200))).rejects.toThrow('node unreachable')
    expect((await swaps.load(ID)).to.state).toBe('locking')

    isDown = false
    script.to = Observation.pendingNotSent()
    await service.advance(ID, t(1_300))
    script.to = PAYOUT
    const pass = await service.advance(ID, t(1_301))
    expect(states().slice(1)).toEqual(['funded locked/pending', 'filling locked/locking', 'filling locked/locking'])
    expect([calls.length, pass.swap.to.fact('funding')]).toEqual([2, 'pay-1'])
  })
})

describe('a fill that never left and is sent again as it stands', () => {
  const neverLeft = Observation.pendingNotSentResendable(TERMS)

  it('is saved as sent again before it is sent, and keeps the moment it started', async () => {
    const { service, states, calls } = world(filling(), { from: DEPOSIT, to: neverLeft })
    const pass = await service.advance(ID, t(1_300))
    expect([calls, states()]).toEqual([['fill after 1 saves'], ['filling locked/locking', 'filling locked/locking']])
    expect([pass.swap.to.since, pass.swap.to.lastTriedAt, pass.swap.to.fact('funding')]).toEqual([
      t(1_150),
      t(1_300),
      'pay-1',
    ])
  })

  it('is refused and the deposit handed back when the rail says this send did not start either', async () => {
    const { service, states, calls } = world(filling(), { from: DEPOSIT, to: neverLeft, fill: fillNotSent })
    const pass = await service.advance(ID, t(1_300))
    expect(states()).toEqual(['filling locked/locking', 'refused locked/pending', 'refused refunded/pending'])
    expect([pass.swap.outcomeReason, calls]).toEqual([
      Reason.of(ReasonCode.FillNotSent),
      ['fill after 1 saves', 'return after 2 saves'],
    ])
  })

  it('is refused where it could not be sent now, and nothing is sent', async () => {
    const late = Observation.locked({ units: 10_000n, refundOpensAt: t(3_050) })
    const { service, calls } = world(filling(), { from: late, to: neverLeft })
    const pass = await service.advance(ID, t(1_300))
    expect([pass.step, pass.swap.state]).toEqual([
      { kind: 'refuse', reason: Reason.of(ReasonCode.RefundOpensTooLate) },
      'refused',
    ])
    expect(calls.filter((call) => call.startsWith('fill'))).toEqual([])
  })

  it('halts, and is neither sent nor handed back, once its deposit backs another swap', async () => {
    const gates = { isApproved: async () => true, takeDeposit: async () => false }
    const { service, states, calls } = world(filling(), { from: DEPOSIT, to: neverLeft, gates })
    const pass = await service.advance(ID, t(1_300))
    await service.advance(ID, t(1_400))
    expect([pass.step, states(), calls]).toEqual([
      { kind: 'halt', reason: Reason.of(ReasonCode.DepositTakenElsewhere) },
      ['stuck locked/locking'],
      [],
    ])
  })

  it('halts, and hands nothing back, once the rail will never take it', async () => {
    const blocked = async () => Fill.blocked(Reason.orphanedRegistration('left to a person'))
    const { service, states, calls } = world(filling(), { from: DEPOSIT, to: neverLeft, fill: blocked })
    const pass = await service.advance(ID, t(2_500))
    await service.advance(ID, t(2_600))
    expect([pass.swap.outcomeReason, states(), calls]).toEqual([
      Reason.orphanedRegistration('left to a person'),
      ['filling locked/locking', 'stuck locked/locking'],
      ['fill after 1 saves'],
    ])
  })
})

describe('the deposit of a swap that ended', () => {
  const failed = Observation.unusableNotSent(Reason.of(ReasonCode.PaymentFailed))

  it('is handed back before the swap is closed when the payment failed for good', async () => {
    const { service, states, calls } = world(filling(), { to: failed })
    await service.advance(ID, t(1_300))
    expect([states(), calls]).toEqual([['refused refunded/pending'], ['return after 0 saves']])
  })

  it.each([
    ['the refund fails', { returned: async () => Promise.reject(new Error('server down')) }],
    ['nothing is found to refund', { returned: async () => Transfer.notSent(NOT_SENT) }],
    ['it is gone with no refund of ours', { returned: async () => Transfer.nothingLeft() }],
    ['it backs another swap', { gates: { isApproved: async () => true, takeDeposit: async () => false } }],
    ['the rail shows a fill the swap has no record of', { hasUnrecordedFill: true }],
  ])('leaves a dead fill to a person, and tries no more, when %s', async (_why, script: Script) => {
    const { service, states, calls } = world(filling(), { to: failed, ...script })
    const pass = await service.advance(ID, t(1_300))
    await service.advance(ID, t(1_400))
    expect([states(), calls.length <= 1]).toEqual([['stuck locked/locking'], true])
    expect(pass.swap.outcomeReason).toEqual(Reason.depositNotReturned(Reason.of(ReasonCode.PaymentFailed)))
  })

  it('is refused on a part handed back, and the rest follows on later passes', async () => {
    const script: Script = { to: failed, returned: async () => Transfer.partial(ref('part')) }
    const { service, states, calls } = world(filling(), script)
    await service.advance(ID, t(1_300))
    expect(states()).toEqual(['refused locked/pending'])
    script.returned = async () => Promise.reject(new Error('server down'))
    await expect(service.advance(ID, t(1_400))).rejects.toThrow('server down')
    script.returned = async () => Transfer.final(ref('rest'))
    const pass = await service.advance(ID, t(1_500))
    expect([pass.swap.from.state, pass.swap.from.facts.refund]).toEqual(['refunded', ['part', 'rest']])
    await service.advance(ID, t(1_600))
    expect(calls.length).toBe(3)
  })

  it('stays where it is when it backs another swap', async () => {
    const gates = { isApproved: async () => true, takeDeposit: async () => false }
    const { service, states, calls } = world(funded(), { from: DEPOSIT, to: PAYOUT, gates })
    const pass = await service.advance(ID, t(1_200))
    await service.advance(ID, t(1_300))
    expect([pass.step, states(), calls]).toEqual([
      { kind: 'refuse', reason: Reason.of(ReasonCode.DepositTakenElsewhere) },
      ['refused locked/pending'],
      [],
    ])
  })

  it('is not handed back while the rail shows a fill the swap has no record of', async () => {
    const { service, states, calls } = world(funded().refuse(Reason.of(ReasonCode.QuoteExpired)), {
      hasUnrecordedFill: true,
    })
    await expect(service.advance(ID, t(1_300))).rejects.toBeInstanceOf(RuleViolated)
    expect([states(), calls]).toEqual([[], []])
  })

  it('is left to a person, and not handed back, once a refused swap holds the preimage', async () => {
    const refusedAfterPaying = funded()
      .refuse(Reason.of(ReasonCode.QuoteExpired))
      .record('to', Observation.claimed({ preimage: SECRET }), t(1_200))
    const { service, calls } = world(refusedAfterPaying, {})
    const pass = await service.advance(ID, t(1_300))
    const again = await service.advance(ID, t(1_400))
    expect([pass.swap.state, pass.swap.outcomeReason, calls]).toEqual([
      'stuck',
      Reason.of(ReasonCode.RefusedHoldingPreimage),
      [],
    ])
    expect(again.hasMoved).toBe(false)
  })

  it('is left to a person when the leg says it cannot be handed back', async () => {
    const swept = Reason.lockupSwept(['a:0'])
    const { service } = world(funded().refuse(Reason.of(ReasonCode.QuoteExpired)), {
      returned: async () => Transfer.blocked(swept),
    })
    const pass = await service.advance(ID, t(1_300))
    expect([pass.swap.state, pass.swap.outcomeReason]).toEqual(['stuck', swept])
  })

  it('is never handed back by a swap that halted', async () => {
    const { service, calls } = world(filling(), {
      to: Observation.unusable(Reason.of(ReasonCode.OwnInvoiceMayCollect)),
    })
    const pass = await service.advance(ID, t(1_300))
    await service.advance(ID, t(1_400))
    expect([pass.swap.state, calls]).toEqual(['stuck', []])
  })
})

describe('a settle that fails', () => {
  const down = async () => Promise.reject(new Error('server down'))

  it('is tried again while the client cannot take the deposit back', async () => {
    const { service, swaps } = world(paid(), { from: DEPOSIT, settle: down })
    await expect(service.advance(ID, t(1_200))).rejects.toThrow('server down')
    expect((await swaps.load(ID)).state).toBe('settling')
  })

  it('halts for the reason the leg gives when the deposit can never be collected, whatever the deadline', async () => {
    const blocked = async () => Transfer.blockedAfterPartial(Reason.outputsUncollected(['b:0']), ref('claim-tx'))
    const { service, calls } = world(paid(), { from: DEPOSIT, settle: blocked })
    const pass = await service.advance(ID, t(1_200))
    await service.advance(ID, t(1_300))
    expect([pass.swap.state, pass.swap.outcomeReason, pass.swap.from.fact('claim'), calls.length]).toEqual([
      'stuck',
      Reason.outputsUncollected(['b:0']),
      'claim-tx',
      1,
    ])
  })

  it('halts once the client can: nothing is left to try with the server', async () => {
    const { service } = world(paid(), { from: Observation.refundable({ units: 10_000n }), settle: down })
    const pass = await service.advance(ID, t(4_100))
    expect([pass.swap.state, pass.swap.outcomeReason]).toEqual([
      'stuck',
      Reason.settleFailedRefundOpen(Reason.unexpectedError('server down')),
    ])
  })
})

describe('a swap another writer saved first', () => {
  it('throws StaleSwap, and nothing is sent on the stale read', async () => {
    const { service, swaps, calls } = world(funded(), { from: DEPOSIT, to: PAYOUT })
    swaps.beforeSave = async () =>
      void (await swaps.save((await swaps.load(ID)).refuse(Reason.of(ReasonCode.QuoteExpired))))
    await expect(service.advance(ID, t(1_200))).rejects.toBeInstanceOf(StaleSwap)
    expect([calls, (await swaps.load(ID)).state]).toEqual([[], 'refused'])
  })
})

describe('the routes a service is given', () => {
  const legs = { from: {} as FromLeg, to: {} as ToLeg }

  it('serve a swap by the pair of its legs, and no other', async () => {
    const service = new SwapService(
      [new RouteLegs(ONCHAIN_SEND.with(WINDOWS), legs, NO_GATES)],
      new MemorySwaps(send()),
    )
    await expect(service.advance(ID, t(1_200))).rejects.toBeInstanceOf(UnknownRoute)
    await expect(service.decide(send(), t(1_200))).rejects.toBeInstanceOf(UnknownRoute)
    await expect(service.advance(SwapId.of('nobody'), t(1_200))).rejects.toBeInstanceOf(SwapNotFound)
  })

  it('cannot hold the same pair twice', () => {
    const twice = [
      new RouteLegs(LIGHTNING_SEND.with(WINDOWS), legs, NO_GATES),
      new RouteLegs(LIGHTNING_SEND.with(WINDOWS), legs, NO_GATES),
    ]
    expect(() => new SwapService(twice, new MemorySwaps(send()))).toThrow('registered twice')
  })

  it('decide through the route of the swap, changing nothing', async () => {
    const { service, swaps } = world(funded(), { from: DEPOSIT, to: PAYOUT })
    expect((await service.decide(funded(), t(1_200))).step).toEqual({ kind: 'fill' })
    expect(swaps.saved).toEqual([])
  })
})
