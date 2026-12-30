import { Binding } from '@arkade-os/solver-next/domain/swap/binding.js'
import { describe, expect, it } from 'vitest'
import {
  DepositAlreadyMoved,
  DepositBindingMismatch,
  DomainError,
  QuoteBindingMismatch,
  QuoteExpiredAtCreation,
} from '@arkade-os/solver-next/domain/shared/error.js'
import { FillNotStarted, LegCannotMove, NotStuck } from '@arkade-os/solver-next/domain/swap/error.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Reason } from '@arkade-os/solver-next/domain/shared/reason.js'
import { Hashlock, Preimage } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import {
  ContractKind,
  Leg,
  type LegState,
  type LegTerms,
  Observation,
  type Side,
} from '@arkade-os/solver-next/domain/swap/leg.js'
import { Quote } from '@arkade-os/solver-next/domain/swap/quote.js'
import { Swap, type NewSwap } from '@arkade-os/solver-next/domain/swap/swap.js'
import { SwapState } from '@arkade-os/solver-next/domain/swap/swap_state.js'
import { btc, ref, t, why } from '../support.js'

const SECRET = Preimage.of('11'.repeat(32))
const OTHER_SECRET = Preimage.of('22'.repeat(32))
const HASH = Hashlock.ofPreimage(SECRET)
const QUOTE = Quote.of(t(100), { fee: btc(10n), spreadBps: 5 })

const leg = (contract: ContractKind): LegTerms => ({
  rail: contract === 'lightning' ? 'lightning' : 'arkade',
  amount: btc(1_000n),
  contract,
  version: null,
})

const quoted = (over: Partial<NewSwap> = {}): Swap =>
  Swap.quote({
    id: SwapId.of('swap-1'),
    rfqId: null,
    quote: QUOTE,
    binding: Binding.hashlock(HASH),
    from: leg('vhtlc'),
    to: leg('lightning'),
    at: t(1),
    ...over,
  })

const offer = (): Swap => quoted({ binding: Binding.atomic(), from: leg('asset_swap'), to: leg('asset_swap_payout') })

type Step = (swap: Swap) => Swap

const run = (swap: Swap, ...steps: Step[]): Swap => steps.reduce((current, step) => step(current), swap)

const seen =
  (side: Side, observation: Observation, at = 9): Step =>
  (swap) =>
    swap.record(side, observation, t(at))

const funded = seen('from', { state: 'locked', units: 1_000n }, 2)
const filling: Step = (swap) => swap.startFill(t(3))
const filled = seen('to', { state: 'claimed', preimage: SECRET }, 4)
const toLocked = seen('to', { state: 'locked' }, 3)
const settled = seen('from', { state: 'claimed' }, 6)
const refunded = seen('to', { state: 'refunded' }, 5)
const clientRefunded = seen('from', { state: 'refunded' }, 6)
const stuck: Step = (swap) => swap.halt(why('x'))
const onArkade = (): Swap => quoted({ to: leg('vhtlc') })

describe('Swap.quote', () => {
  it('starts quoted, with both legs pending and nothing stored yet', () => {
    const swap = quoted()
    expect([swap.state, swap.from.state, swap.to.state, swap.version, swap.preimage]).toEqual([
      'quoted',
      'pending',
      'pending',
      0,
      null,
    ])
  })

  it('needs a hashlock exactly when the swap is not an offer', () => {
    expect(() => quoted({ binding: Binding.atomic() })).toThrow(QuoteBindingMismatch)
    expect(() => quoted({ from: leg('asset_swap'), to: leg('asset_swap_payout') })).toThrow(QuoteBindingMismatch)
    expect(offer().binding.kind).toBe('atomic')
  })

  it('refuses a quote that is already expired', () => {
    expect(() => quoted({ at: t(100) })).toThrow(QuoteExpiredAtCreation)
  })
})

describe('a swap', () => {
  it('walks to settled one step at a time, leaving each earlier swap as it was', () => {
    const start = quoted()
    const steps: Step[] = [funded, filling, filled, (swap) => swap.startSettle(t(5)), settled]
    const states: string[] = []
    const end = steps.reduce((swap, step) => {
      const next = step(swap)
      states.push(`${swap.state}>${next.state}`)
      return next
    }, start)
    expect(states).toEqual(['quoted>funded', 'funded>filling', 'filling>filled', 'filled>settling', 'settling>settled'])
    expect([start.state, end.preimage, end.isExposed]).toEqual(['quoted', SECRET, false])
  })

  it('moves the leg each act names and files the reference under the right fact', () => {
    const locked = run(onArkade(), funded, toLocked)
    const refunding = locked.startRefund(t(4), ref('back'))
    expect([refunding.from.state, refunding.to.state, refunding.to.fact('refund')]).toEqual([
      'locked',
      'refunding',
      'back',
    ])
    expect(filled(locked).startSettle(t(5), ref('collect')).from.fact('claim')).toBe('collect')
    expect(funded(quoted()).startFill(t(3), ref('pay')).to.fact('funding')).toBe('pay')
    const released = funded(quoted()).refuse(why('x')).startClientRefund(t(5), ref('sent'))
    expect([released.from.state, released.from.fact('refund')]).toEqual(['refunding', 'sent'])
  })

  it('refuses an act the leg does not allow, and a pair of legs that makes no sense', () => {
    expect(() => quoted().startRefund(t(2))).toThrow(LegCannotMove)
    expect(() => quoted().startFill(t(2))).toThrow('legs pending/locking make no sense')
  })

  it('collects only once the preimage is known', () => {
    // The legs alone would allow this pair once `to` is claimed; without the preimage there is nothing to claim with.
    const blind = Swap.restore(
      { ...run(quoted(), funded, filling, filled).snapshot, binding: Binding.hashlock(HASH) },
      3,
    )
    expect(() => blind.startSettle(t(9))).toThrow('before the preimage is known')
  })

  it('keeps the version it was loaded with', () => {
    expect(funded(Swap.restore(quoted().snapshot, 7)).version).toBe(7)
  })
})

describe('abortFill', () => {
  it('lets a Lightning payment be tried again', () => {
    const retried = funded(quoted()).startFill(t(3), ref('pay-1')).abortFill(t(4))
    expect([retried.state, retried.to.state]).toEqual(['funded', 'pending'])
  })

  it('is refused once a transaction that may still land is on record', () => {
    const onchain = funded(quoted({ to: leg('onchain-htlc') }))
    const unsent = onchain.startFill(t(3))
    const sent = onchain.startFill(t(3), ref('txid'))
    expect([unsent.canAbortFill, sent.canAbortFill, onchain.canAbortFill]).toEqual([true, false, false])
    expect(() => sent.abortFill(t(9))).toThrow('may still land')
    expect(() => quoted().abortFill(t(9))).toThrow(FillNotStarted)
  })
})

describe('an offer', () => {
  it('has no preimage, and is settled once both legs are seen claimed', () => {
    const fill: Observation = { state: 'claimed', reference: ref('fill') }
    const done = run(offer(), funded, filling, seen('to', fill), seen('from', fill))
    expect([done.state, done.preimage, done.from.fact('claim'), done.to.fact('claim')]).toEqual([
      'settled',
      null,
      'fill',
      'fill',
    ])
  })
})

describe('a failed swap', () => {
  it('takes its outcome as its state, the reason with it, and is not counted as exposed', () => {
    const refused = funded(quoted()).refuse(why('quote_expired'))
    expect([refused.state, refused.outcome, refused.outcomeReason]).toEqual([
      'refused',
      'refused',
      why('quote_expired'),
    ])
    const out = run(onArkade(), funded, toLocked)
    expect([out.isExposed, stuck(out).isExposed]).toEqual([true, false])
  })

  it('is the same swap when told its outcome again', () => {
    const refused = funded(quoted()).refuse(why('first'))
    expect(refused.refuse(why('second'))).toBe(refused)
  })

  it('may be judged again only while stuck', () => {
    const lost = run(quoted(), funded, filling, stuck).markLost(why('y'))
    expect(lost.state).toBe('lost')
    expect(() => lost.halt(why('z'))).toThrow('already lost')
    const returned = clientRefunded(funded(quoted()).refuse(why('x')).startClientRefund(t(5)))
    expect(() => returned.halt(why('z'))).toThrow('already refused')
    const done = settled(run(quoted(), funded, filling, filled).startSettle(t(5)))
    expect(() => done.halt(why('z'))).toThrow('already settled')
  })

  it('is left to a person from refused while its deposit is still locked and cannot go back', () => {
    expect(funded(quoted()).refuse(why('x')).halt(why('z')).state).toBe('stuck')
  })

  it('still records what the rails do, so the client lock of a refused swap can go back', () => {
    const released = clientRefunded(funded(quoted()).refuse(why('x')).startClientRefund(t(5)))
    expect([released.state, released.from.state]).toEqual(['refused', 'refunded'])
  })

  it('is rearmed once the preimage is known or our payout is back, never before', () => {
    const waiting = run(quoted(), funded, filling, stuck)
    expect([waiting.canRearm, filled(waiting).canRearm]).toEqual([false, true])
    expect(() => waiting.rearm()).toThrow('no preimage is known')
    expect(() => run(quoted(), funded, filling).rearm()).toThrow(NotStuck)
    const collectable = filled(waiting).rearm()
    expect([collectable.state, collectable.outcome, collectable.snapshot.outcomeReason]).toEqual(['filled', null, null])
    const back = run(onArkade(), funded, toLocked, stuck, refunded).rearm()
    expect([back.state, back.outcome]).toEqual(['refunded', null])
  })
})

describe('refuse', () => {
  it('is turned down while our payout is out', () => {
    expect(() => run(quoted(), funded, filling).refuse(why('x'))).toThrow('our payout may be out')
  })

  it('is turned down on a stuck swap whose payout went out after it stuck', () => {
    const after: Step[] = [filling, toLocked, filled]
    for (const step of after) {
      expect(() => run(onArkade(), stuck, step).refuse(why('y'))).toThrow('may be out')
    }
    const paidAndClientRefunded = run(onArkade(), funded, filling, stuck, clientRefunded)
    expect(() => paidAndClientRefunded.refuse(why('y'))).toThrow('may be out')
  })

  it('is the same swap when already refused, whatever the rails did since', () => {
    const refused = funded(onArkade()).refuse(why('x')).startFill(t(5))
    expect(refused.refuse(why('again'))).toBe(refused)
  })

  it('says a final swap is final before it looks at the payout', () => {
    const lost = run(onArkade(), funded, filling).markLost(why('x'))
    expect(() => lost.refuse(why('y'))).toThrow('already lost')
  })

  it('is allowed on a stuck swap once nothing of ours is out', () => {
    expect(run(onArkade(), funded, stuck).refuse(why('y')).state).toBe('refused')
    expect(run(onArkade(), funded, toLocked, stuck, refunded).refuse(why('y')).state).toBe('refused')
  })
})

describe('a restored swap whose legs disagree', () => {
  const stored = (from: LegState, to: LegState): Swap => {
    const { snapshot } = quoted()
    const at = (side: Side, state: LegState): Leg =>
      Leg.restore(side, snapshot[side].terms, state, snapshot[side].facts, t(1))
    return Swap.restore({ ...snapshot, from: at('from', from), to: at('to', to) }, 4)
  }

  it('reads as stuck and says why, and can still be given an outcome', () => {
    const swap = stored('claimed', 'pending')
    expect([swap.state, swap.outcome, swap.outcomeReason, swap.version]).toEqual([
      'stuck',
      null,
      Reason.legsContradict('claimed', 'pending'),
      4,
    ])
    expect(swap.halt(why('admin')).outcomeReason).toEqual(why('admin'))
  })

  it('is not refused while its payout may be out, and its fill is not aborted into another contradiction', () => {
    expect(() => stored('pending', 'locked').refuse(why('x'))).toThrow('may be out')
    expect(() => stored('refunded', 'locking').abortFill(t(9))).toThrow('make no sense')
  })
})

// Seeded so a failure can be replayed.
const random = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296
}

interface Move {
  readonly name: string
  readonly step: Step
}

const SEEN: Observation[] = [
  { ...Observation.pending(), reference: ref('seen') },
  { state: 'locked', units: 1_000n },
  { state: 'locked', units: 999n },
  { state: 'claimed' },
  { state: 'claimed', preimage: SECRET },
  { state: 'claimed', preimage: OTHER_SECRET },
  { state: 'refunded' },
  Observation.unusable(why('u')),
]

const MOVES: Move[] = [
  ...(['from', 'to'] as const).flatMap((side) => SEEN.map((shown) => ({ name: 'record', step: seen(side, shown) }))),
  { name: 'startFill', step: (s) => s.startFill(t(9)) },
  { name: 'startFill sent', step: (s) => s.startFill(t(9), ref('pay')) },
  { name: 'abortFill', step: (s) => s.abortFill(t(9)) },
  { name: 'startSettle', step: (s) => s.startSettle(t(9)) },
  { name: 'startRefund', step: (s) => s.startRefund(t(9)) },
  { name: 'startClientRefund', step: (s) => s.startClientRefund(t(9)) },
  { name: 'refuse', step: (s) => s.refuse(why('r')) },
  { name: 'markLost', step: (s) => s.markLost(why('l')) },
  { name: 'halt', step: (s) => s.halt(why('s')) },
  { name: 'rearm', step: (s) => s.rearm() },
]

const STARTS: (() => Swap)[] = [
  quoted,
  offer,
  onArkade,
  () => quoted({ to: leg('vhtlc'), from: leg('lightning') }),
  () => quoted({ to: leg('onchain-htlc') }),
  () => quoted({ to: leg('evm-htlc') }),
]

describe('any sequence of steps', () => {
  it('keeps every swap in a state that makes sense', () => {
    const next = random(20261123)
    const reached = new Set<string>()
    for (let trial = 0; trial < 4_000; trial++) {
      let swap = STARTS[Math.floor(next() * STARTS.length)]!()
      for (let turn = 0; turn < 25; turn++) {
        const move = MOVES[Math.floor(next() * MOVES.length)]!
        const before = swap
        const snapshot = before.snapshot
        let after: Swap | null = null
        try {
          after = move.step(before)
        } catch (error) {
          expect(error).toBeInstanceOf(DomainError)
        }
        if (move.name === 'record') {
          expect(after, 'what a rail shows must never throw').not.toBeNull()
        }
        if (move.name === 'rearm') {
          expect(before.canRearm).toBe(after !== null)
        }
        if (move.name === 'abortFill' && after !== null) {
          expect(before.canAbortFill).toBe(true)
        }
        expect(before.snapshot).toEqual(snapshot)
        if (after === null) {
          continue
        }
        swap = after
        reached.add(swap.state)

        const legs = SwapState.derive(swap.from.state, swap.to.state)
        if (swap.outcome === null) {
          expect(legs, `live swap with legs ${swap.from.state}/${swap.to.state}`).not.toBeNull()
        }
        if (swap.preimage !== null) {
          expect(Preimage.opens(swap.preimage, swap.hashlock!)).toBe(true)
        }
        if (before.preimage !== null) {
          expect(swap.preimage).toBe(before.preimage)
        }
        if (swap.to.state === 'claimed' && swap.binding.kind === 'hashlock') {
          expect(swap.preimage).not.toBeNull()
        }
        if (swap.from.state === 'claimed' && swap.outcome === null) {
          expect(swap.to.state).toBe('claimed')
        }
        const needsAPerson = before.outcome === 'refused' && (before.preimage !== null || before.hasDepositToReturn)
        if ((before.outcome === 'refused' && !needsAPerson) || before.outcome === 'lost') {
          expect(swap.outcome).toBe(before.outcome)
        }
        if (needsAPerson) {
          expect(['refused', 'stuck']).toContain(swap.outcome)
        }
        if (move.name === 'refuse' && after !== before) {
          expect(['pending', 'refunded']).toContain(before.to.state)
        }
        expect(swap.version).toBe(before.version)
      }
    }
    expect([...reached].sort()).toEqual([
      'awaiting_claim',
      'filled',
      'filling',
      'funded',
      'lost',
      'quoted',
      'refunded',
      'refunding',
      'refused',
      'settled',
      'settling',
      'stuck',
    ])
  })
})

describe('a payer who is our own client', () => {
  const overLightning = (): Swap => quoted({ from: leg('lightning'), to: leg('vhtlc') })
  const onArkade = leg('vhtlc')

  it('deposits on Arkade instead, and the swap is then one of two Arkade legs on the same hash', () => {
    const swap = overLightning().replaceDeposit(onArkade, t(2))
    expect([swap.from.contract, swap.to.contract, swap.hashlock]).toEqual(['vhtlc', 'vhtlc', HASH])
    expect(swap.state).toBe('quoted')
    const settled = run(swap, funded, filling, seen('to', { state: 'locked' }, 4), filled, (s) => s.startSettle(t(5)))
    expect(settled.record('from', { state: 'claimed' }, t(6)).state).toBe('settled')
  })

  it.each([
    ['the deposit is there', funded],
    ['our fill has started', (s: Swap) => run(s, funded, filling)],
    ['the swap has ended', seen('from', Observation.unusable(why('why')), 2)],
  ])('cannot change the deposit once %s', (_, step) => {
    expect(() => step(overLightning()).replaceDeposit(onArkade, t(9))).toThrow(DepositAlreadyMoved)
  })

  it('cannot turn a hashlocked swap into an offer', () => {
    expect(() => overLightning().replaceDeposit(leg('asset_swap'), t(2))).toThrow(DepositBindingMismatch)
  })
})
