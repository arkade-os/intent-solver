import { describe, expect, it } from 'vitest'
import type { IntentId } from '@arkade-os/solver/domain/intent.js'
import type { LegId } from '@arkade-os/solver/domain/solution/leg.js'
import { value } from '@arkade-os/solver/domain/value.js'
import type { InTerms, LegTerms, Observation } from '@arkade-os/solver/domain/solution/leg.js'
import { atomic, hashlock, type Link } from '@arkade-os/solver/domain/solution/link.js'
import { nextStep } from '@arkade-os/solver/domain/solution/next.js'
import { Solution, type Act, type Plan } from '@arkade-os/solver/domain/solution/solution.js'
import { fromJson, toJson } from '@arkade-os/solver/infrastructure/json.js'
import { HASH, HOUR, SECRET } from './world.js'

const NOW = 1_000_000
const [IN, IN2, OUT, MORE] = ['in', 'in-2', 'out', 'more']
const intent = 'i'

const contract = (id: string) => ({ definition: 'test', arguments: { leg: id } })
const into = (id: string, units: bigint): InTerms => ({
  id: id,
  direction: 'in',
  value: value('lightning', 'BTC', units),
  serves: intent,
  deadline: null,
  collectWindow: HOUR,
  contract: contract(id),
})
const out = (id: string, units: bigint) => ({
  id: id,
  direction: 'out' as const,
  value: value('arkade', 'BTC', units),
  serves: intent,
  deadline: NOW + 2 * HOUR,
  contract: contract(id),
})
const leg = (id: string, direction: 'in' | 'out', units: bigint) =>
  direction === 'in' ? into(id, units) : out(id, units)

// Any plan, sound or not, so that commit's own checks can be tested.
const plan = (
  changes: { link?: Link; legs?: readonly LegTerms[]; validUntil?: number; intents?: readonly IntentId[] } = {},
): Plan =>
  ({
    id: 's',
    strategy: 'test',
    intents: [intent],
    link: hashlock(HASH),
    validUntil: NOW + HOUR,
    legs: [into('in', 100n), out('out', 99n)],
    ...changes,
  }) as Plan

// A solution after a sequence of changes, each one a step below.
type Change = (solution: Solution) => Solution
const apply = (solution: Solution, ...changes: Change[]): Solution => changes.reduce((s, change) => change(s), solution)
const seen =
  (id: LegId, observation: Observation, at = NOW): Change =>
  (s) =>
    Solution.record(s, id, observation, at)
const started =
  (id: LegId, act: Act, at = NOW): Change =>
  (s) =>
    Solution.begin(s, id, act, at)
const refusal = (s: Solution, id: LegId, act: Act, at = NOW) => Solution.refusal(s, id, act, at)
const stateOf = (s: Solution, id: LegId) => Solution.leg(s, id).state

const locked = { state: 'locked', units: 100n, deadline: NOW + 6 * HOUR } as const
const committed = (p = plan()): Solution => Solution.commit(p, NOW)
const secured = (): Solution => apply(committed(), seen(IN, locked))
const opened = (): Solution => apply(secured(), started(OUT, 'open'), seen(OUT, { state: 'locked' }))
const twoOuts = plan({ legs: [...plan().legs, leg('more', 'out', 1n)] })
const twoInsOpened = (): Solution =>
  apply(
    committed(plan({ legs: [leg('in', 'in', 100n), leg('in-2', 'in', 50n), leg('out', 'out', 99n)] })),
    seen(IN, locked),
    seen(IN2, { ...locked, units: 50n }),
    started(OUT, 'open'),
  )

describe('the rules that bind what we do', () => {
  it('is never the first to move', () => {
    const fresh = committed()
    expect(refusal(fresh, OUT, 'open')).toBe('not_secured')
    expect(() => Solution.begin(fresh, OUT, 'open', NOW)).toThrow('not_secured')
    expect(refusal(apply(fresh, seen(IN, { ...locked, units: 99n })), OUT, 'open')).toBe('not_secured')
    expect(refusal(secured(), OUT, 'open')).toBeNull()
  })

  it('does not open against a deadline it cannot read, or one that is too close', () => {
    const blind = apply(committed(), seen(IN, { state: 'locked', units: 100n }))
    expect(refusal(blind, OUT, 'open')).toBe('deadline_unknown')
    const close = apply(committed(), seen(IN, { ...locked, deadline: NOW + 3 * HOUR - 1 }))
    expect(refusal(close, OUT, 'open')).toBe('too_late')
    expect(refusal(secured(), OUT, 'open', NOW + HOUR)).toBe('expired')
  })

  it('collects only with the secret, and only a secret that opens the hash', () => {
    expect(refusal(opened(), IN, 'collect')).toBe('no_secret')
    const lied = apply(opened(), seen(OUT, { state: 'released', secret: 'bb'.repeat(32) }))
    expect([lied.haltReason, lied.secret]).toEqual(['leg out showed a secret that does not open the hash', null])
    const claimed = apply(opened(), seen(OUT, { state: 'released', secret: SECRET }))
    expect(stateOf(apply(claimed, started(IN, 'collect')), IN)).toBe('releasing')
  })

  it('takes its value back only once it may', () => {
    expect(refusal(opened(), OUT, 'reclaim')).toBe('too_early')
    expect(refusal(opened(), OUT, 'reclaim', NOW + 2 * HOUR)).toBeNull()
  })

  it('is paid before it takes its own back', () => {
    const both = apply(opened(), seen(OUT, { state: 'locked', secret: SECRET }))
    expect(nextStep(both, NOW + 2 * HOUR)).toEqual({ do: 'collect', leg: 'in' })
  })

  it('owes what is left once paid, however late, and only once paid', () => {
    const claimed = apply(
      committed(twoOuts),
      seen(IN, locked),
      started(OUT, 'open'),
      seen(OUT, { state: 'released', secret: SECRET }),
    )
    const late = NOW + 7 * HOUR
    expect(refusal(claimed, MORE, 'open', late)).toBe('expired')

    const owing = apply(claimed, seen(IN, { state: 'released' }))
    expect([Solution.position(owing), Solution.exposure(owing)]).toEqual(['owing', []])
    expect(nextStep(owing, late)).toEqual({ do: 'open', leg: 'more' })
    // Its planned deadline has passed: it gets the two hours the plan gave, from the open.
    const opening = apply(owing, started(MORE, 'open', late))
    expect(Solution.leg(opening, MORE).deadline).toBe(late + 2 * HOUR)
    expect(nextStep(opening, late)).toEqual({ do: 'wait' })
    expect(nextStep(apply(opening, seen(MORE, { state: 'locked' }, late)), late)).toEqual({ do: 'wait' })
  })

  it('is not closed while our value may be out, and opens nothing once closed', () => {
    expect(() => Solution.close(opened(), 'changed our mind')).toThrow('cannot be closed')
    const closed = Solution.close(secured(), 'changed our mind')
    expect(Solution.position(closed)).toBe('unwound')
    expect(refusal(closed, OUT, 'open')).toBe('closed')
  })

  it('forgets an open only while it is still opening', () => {
    const begun = apply(secured(), started(OUT, 'open'))
    expect(stateOf(Solution.abort(begun, OUT, NOW), OUT)).toBe('absent')
    expect(() => Solution.abort(opened(), OUT, NOW)).toThrow('cannot go locked -> absent')
  })

  it('opens nothing once halted, and still takes what is ours', () => {
    const halted = Solution.halt(Solution.halt(opened(), 'look at this'), 'and this')
    expect([halted.haltReason, refusal(halted, OUT, 'open')]).toEqual(['look at this', 'halted'])
    const claimed = apply(halted, seen(OUT, { state: 'released', secret: SECRET }))
    expect(nextStep(claimed, NOW)).toEqual({ do: 'collect', leg: 'in' })
    expect(nextStep(halted, NOW + 2 * HOUR)).toEqual({ do: 'reclaim', leg: 'out' })
    expect(refusal(Solution.resume(Solution.halt(secured(), 'x')), OUT, 'open')).toBeNull()
  })

  it('takes nothing more of theirs while it holds theirs with ours back', () => {
    const odd = apply(twoInsOpened(), seen(OUT, { state: 'returned' }), seen(IN, { state: 'released', secret: SECRET }))
    expect(Solution.position(odd)).toBe('irregular')
    expect(nextStep(odd, NOW)).toEqual({ do: 'halt', reason: 'we hold their value with ours back' })
    expect(nextStep(Solution.halt(odd, 'held'), NOW)).toEqual({ do: 'wait' })
  })
})

describe('what happened is recorded, whatever the rules say', () => {
  it('never moves a leg backwards on a rail that lags', () => {
    const begun = apply(secured(), started(OUT, 'open'))
    expect(stateOf(apply(begun, seen(OUT, { state: 'absent' })), OUT)).toBe('opening')
    const noted = apply(begun, seen(OUT, { state: 'unknown', railRef: 'tx-1' }))
    expect(Solution.leg(noted, OUT).railRef).toBe('tx-1')
  })

  it('halts on a rail that contradicts a final state', () => {
    const returned = apply(opened(), seen(OUT, { state: 'returned' }))
    const contradicted = apply(returned, seen(OUT, { state: 'released' }))
    expect(contradicted.haltReason).toBe('leg out is returned, the rail says released')
  })

  it('takes a leg locked and taken back between two looks', () => {
    expect(stateOf(apply(committed(), seen(IN, { state: 'returned' })), IN)).toBe('returned')
  })

  it('names a loss', () => {
    const lost = apply(opened(), seen(OUT, { state: 'released', secret: SECRET }), seen(IN, { state: 'returned' }))
    expect(Solution.position(lost)).toBe('lost')
    expect(Solution.isDone(lost)).toBe(true)
    expect(Solution.exposure(lost)).toEqual([value('arkade', 'BTC', 99n)])
  })

  it('is not done with a loss while a leg can still be taken', () => {
    const ours = apply(
      committed(twoOuts),
      seen(IN, locked),
      started(OUT, 'open'),
      started(MORE, 'open'),
      seen(MORE, { state: 'locked' }),
      seen(OUT, { state: 'released', secret: SECRET }),
      seen(IN, { state: 'returned' }),
    )
    expect([Solution.position(ours), Solution.isDone(ours)]).toEqual(['lost', false])
    expect(nextStep(ours, NOW + 2 * HOUR)).toEqual({ do: 'reclaim', leg: 'more' })

    const theirs = apply(
      twoInsOpened(),
      seen(OUT, { state: 'released', secret: SECRET }),
      seen(IN, { state: 'returned' }),
    )
    expect([Solution.position(theirs), Solution.isDone(theirs)]).toEqual(['lost', false])
    expect(nextStep(theirs, NOW)).toEqual({ do: 'collect', leg: 'in-2' })
  })

  it('names holding their value with ours back, which no act of ours leads to', () => {
    const odd = apply(opened(), seen(OUT, { state: 'returned' }), seen(IN, { state: 'released' }))
    expect(Solution.position(odd)).toBe('irregular')
  })

  it('comes back from storage as it went, and refuses what no solution can be', () => {
    const stored = fromJson<Solution>(toJson(opened()))
    expect(Solution.restore(stored)).toEqual(opened())
    const [first, second] = stored.legs
    expect(() => Solution.restore({ ...stored, legs: [first!, { ...second!, state: 'lost' as never }] })).toThrow(
      'no state lost',
    )
    expect(() => Solution.restore({ ...stored, link: { kind: 'swap' } as never })).toThrow('no link of kind')
    expect(() => Solution.restore({ ...stored, secret: 'bb'.repeat(32) })).toThrow('does not open its link')
  })
})

describe('paid, and what it takes to deliver', () => {
  it('halts on an in leg released short, and pays nothing out', () => {
    const short = apply(
      committed(),
      seen(IN, { ...locked, units: 1n }),
      seen(IN, { state: 'released', units: 1n, secret: SECRET }),
    )
    expect(short.haltReason).toBe('leg in was released short: 1 of 100')
    expect(Solution.position(short)).toBe('waiting')
    expect(nextStep(short, NOW)).toEqual({ do: 'wait' })
  })

  it('asks for a person when it is paid and cannot deliver, rather than waiting forever', () => {
    const closedThenPaid = apply(
      Solution.close(secured(), 'expired'),
      seen(IN, { state: 'released', secret: SECRET }, NOW + 2 * HOUR),
    )
    expect(nextStep(closedThenPaid, NOW + 2 * HOUR)).toEqual({
      do: 'halt',
      reason: 'paid, but leg out cannot be opened: closed',
    })
    const paidWithoutSecret = apply(secured(), seen(IN, { state: 'released' }))
    expect(nextStep(paidWithoutSecret, NOW)).toEqual({ do: 'open', leg: 'out' })
    expect(nextStep(paidWithoutSecret, NOW + HOUR)).toEqual({
      do: 'halt',
      reason: 'paid, but leg out cannot be opened: expired',
    })
  })

  it('keeps a valid secret that comes with a contradiction, for the person who looks', () => {
    const contradicted = apply(
      opened(),
      seen(OUT, { state: 'returned' }),
      seen(OUT, { state: 'released', secret: SECRET }),
    )
    expect([contradicted.haltReason, contradicted.secret]).toEqual([
      'leg out is returned, the rail says released',
      SECRET,
    ])
    // Ours came back, so taking theirs now would be taking without delivering.
    expect(nextStep(contradicted, NOW)).toEqual({ do: 'wait' })
  })

  it('renews a late deadline only for a leg that is owed', () => {
    const known = apply(
      committed(twoOuts),
      seen(IN, locked),
      started(OUT, 'open'),
      seen(OUT, { state: 'released', secret: SECRET }),
    )
    const unpaid = apply(known, started(MORE, 'open', NOW + 10 * 60))
    expect(Solution.leg(unpaid, MORE).deadline).toBe(NOW + 2 * HOUR)
  })
})

describe('an open on record', () => {
  it('takes its contract only while opening', () => {
    expect(() => Solution.bind(secured(), OUT, contract('x'))).toThrow('is absent, not opening')
    const begun = apply(secured(), started(OUT, 'open'))
    expect(Solution.leg(Solution.bind(begun, OUT, contract('x')), OUT).contract).toEqual(contract('x'))
    expect(refusal(begun, OUT, 'open')).toBe('wrong_state')
  })

  it('asks for a person when an open with no deadline is not seen within the hour', () => {
    const atomicPlan = plan({
      link: atomic,
      legs: [
        { ...into('in', 100n), value: value('arkade', 'BTC', 100n) },
        { ...out('out', 99n), deadline: null },
      ],
    })
    const begun = apply(committed(atomicPlan), seen(IN, { state: 'locked', units: 100n }), started(OUT, 'open'))
    expect(Solution.leg(begun, OUT).deadline).toBeNull()
    expect(nextStep(begun, NOW + HOUR - 1)).toEqual({ do: 'wait' })
    expect(nextStep(begun, NOW + HOUR)).toEqual({ do: 'halt', reason: 'leg out was opened and never seen' })
  })
})

describe('taking what is ours', () => {
  it('collects once closed or past the quote, as long as the secret is known', () => {
    const claimed = apply(opened(), seen(OUT, { state: 'released', secret: SECRET }))
    expect(refusal(claimed, IN, 'collect', NOW + 3 * HOUR)).toBeNull()
  })

  it('stays collecting when the rail still shows the leg locked', () => {
    const collecting = apply(opened(), seen(OUT, { state: 'released', secret: SECRET }), started(IN, 'collect'))
    expect(stateOf(apply(collecting, seen(IN, locked)), IN)).toBe('releasing')
  })
})

describe('a plan', () => {
  it('needs value both ways, and one rail when atomic', () => {
    const [inLeg, outLeg] = plan().legs
    expect(() => committed(plan({ legs: [inLeg!] }))).toThrow('coming in and value going out')
    expect(() => Solution.commit(plan({ link: atomic }), NOW)).toThrow('one rail')
    expect(() => Solution.commit(plan(), NOW + HOUR)).toThrow('expired')
    expect(() => Solution.commit(plan({ legs: [inLeg!, outLeg!, outLeg!] }), NOW)).toThrow('leg ids repeat')
    expect(() => Solution.commit(plan({ intents: ['other'] }), NOW)).toThrow('does not name')
  })

  it('cannot be written under a hashlock without a time to take ours back: the compiler refuses it', () => {
    // @ts-expect-error an out leg under a hashlock carries the time we can take it back
    const unreclaimable: Plan = {
      id: 's',
      strategy: 'test',
      intents: [intent],
      validUntil: NOW + HOUR,
      link: hashlock(HASH),
      legs: [into('in', 100n), { ...out('out', 99n), deadline: null }],
    }
    expect(unreclaimable.legs).toHaveLength(2)
  })

  it('needs a contract for every hashlocked leg, each its own', () => {
    const [inLeg, outLeg] = plan().legs
    const { contract: _, ...bare } = outLeg!
    expect(() => Solution.commit(plan({ legs: [inLeg!, bare] }), NOW)).toThrow('needs its contract')
    const same = { ...outLeg!, contract: inLeg!.contract! }
    expect(() => Solution.commit(plan({ legs: [inLeg!, same] }), NOW)).toThrow('share a contract')
  })
})
