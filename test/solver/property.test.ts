import { describe, expect, it } from 'vitest'
import type { Time } from '@arkade-os/solver/domain/intent.js'
import { value } from '@arkade-os/solver/domain/value.js'
import type { InTerms, Leg } from '@arkade-os/solver/domain/solution/leg.js'
import { atomic, hashlock } from '@arkade-os/solver/domain/solution/link.js'
import { Solution } from '@arkade-os/solver/domain/solution/solution.js'
import { FakeRail, HASH, HOUR, MINUTE, SECRET, world } from './world.js'

// mulberry32: the same seed replays the same run.
const random = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

// A failed open, its lost answer, and the pass that lost a race to save.
const EXPECTED = /rail down|answer lost|changed since loaded/

/**
 * One solution, played to its end: random legs on two rails, an honest client acting at random,
 * rails that fail or lose answers, passes that race. With `lie`, a rail once shows a secret that opens nothing.
 */
const play = async (seed: number, lie: boolean): Promise<string[]> => {
  const r = random(seed)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(r() * items.length)]!
  const w = world()
  const rails: Record<string, FakeRail> = { arkade: w.arkade, lightning: w.lightning }
  const violations: string[] = []
  const intent = 'i'
  const isAtomic = r() < 0.2
  // Each leg its own party, so no two legs share a contract.
  const terms = (id: string, rail: string, index: number) => {
    const byte = (16 + index).toString(16)
    const party = { pubkey: `02${byte.repeat(32)}`, program: byte.repeat(32), invoice: `lntb${index}${HASH}` }
    return { id: id, value: value(rail, 'BTC', 1_000n), serves: intent, payer: party, payee: party }
  }
  const into = (id: string, rail: string, index: number): InTerms => ({
    ...terms(id, rail, index),
    direction: 'in',
    deadline: isAtomic ? null : w.now() + 8 * HOUR,
    collectWindow: HOUR,
  })
  const out = (id: string, rail: string, index: number) => ({
    ...terms(id, rail, index),
    direction: 'out' as const,
    deadline: w.now() + 2 * HOUR,
  })
  const count = (most: number) => Array.from({ length: 1 + Math.floor(r() * most) }, (_, i) => i)
  const common = {
    id: `s${seed}`,
    strategy: 'random',
    intents: [intent],
    validUntil: w.now() + pick([15, 30, 60]) * MINUTE,
  }
  const solution = await w.commit(
    isAtomic
      ? { ...common, link: atomic, legs: [into('in-0', 'arkade', 0), { ...out('out-0', 'arkade', 1), deadline: null }] }
      : {
          ...common,
          link: hashlock(HASH),
          legs: [
            // One hold invoice per hash: at most one Lightning in leg.
            ...count(2).map((i) => into(`in-${i}`, i === 0 ? pick(['arkade', 'lightning']) : 'arkade', i)),
            ...count(3).map((i) => out(`out-${i}`, pick(['arkade', 'lightning']), 10 + i)),
          ],
        },
  )
  w.lightning.payeeSecret = r() < 0.5 ? SECRET : null
  const railOf = (each: Leg): FakeRail => rails[each.value.rail]!
  const seen = (each: Leg) => railOf(each).held.get(`${solution.id}/${each.id}`)
  const held = (each: Leg) => seen(each)?.state ?? 'absent'
  const funded = (each: Leg) => {
    const shown = seen(each)
    return shown?.state === 'released' || (shown?.state === 'locked' && (shown.units ?? 0n) >= each.value.units)
  }
  const lockedUntil = new Map<string, Time>()

  // Never the first to move: an open goes out only while every in leg is locked to us in full, or ours.
  for (const rail of Object.values(rails)) {
    const open = rail.open.bind(rail)
    rail.open = async (each, current) => {
      if (Solution.incoming(current).some((into) => !funded(into))) {
        violations.push(`opened ${each.id} with an in leg not locked in full`)
      }
      return open(each, current)
    }
  }

  const client = (draining: boolean) => {
    for (const into of Solution.incoming(solution)) {
      if (!draining && held(into) === 'absent' && r() < 0.3) {
        // Some too short to be worth our while, some locked and taken back before we look, some short of the value.
        const until = w.now() + pick([0, 10 * MINUTE, HOUR, 3 * HOUR, 6 * HOUR, 8 * HOUR])
        lockedUntil.set(into.id, until)
        railOf(into).lock(solution, into.id, isAtomic ? undefined : until, r() < 0.25 ? 999n : undefined)
      }
      if (!isAtomic && held(into) === 'locked' && w.now() >= lockedUntil.get(into.id)!) {
        if (draining || r() < 0.5) railOf(into).takeBack(solution, into.id)
      }
    }
    for (const out of Solution.outgoing(solution)) {
      if (!isAtomic && held(out) === 'locked' && (draining || r() < 0.3)) railOf(out).claim(solution, out.id, SECRET)
    }
  }

  // We are offline for a step at most, so two looks are under 24 minutes apart: well inside the hour to collect.
  let offline = false
  const step = async (draining: boolean) => {
    w.pass(Math.floor(r() * 12 * MINUTE))
    client(draining)
    for (const rail of Object.values(rails)) rail.failOpen = !draining && r() < 0.15 ? pick(['lost', 'landed']) : null
    offline = !offline && r() < 0.2
    const passes = Array.from({ length: offline ? 0 : r() < 0.2 ? 2 : 1 }, () => w.advance(solution))
    for (const result of await Promise.allSettled(passes)) {
      if (result.status === 'rejected' && !EXPECTED.test(String(result.reason))) {
        violations.push(`a pass threw ${String(result.reason)}`)
      }
    }
    if (!lie && Solution.position(w.read(solution)) === 'lost') violations.push('lost while every rail was honest')
  }

  const lieAt = lie ? Math.floor(r() * 30) : -1
  for (let i = 0; i < 30; i++) {
    if (i === lieAt) {
      const liar = pick(solution.legs)
      railOf(liar).held.set(`${solution.id}/${liar.id}`, { state: 'released', secret: 'bb'.repeat(32) })
    }
    await step(false)
  }
  for (let i = 0; i < 200; i++) await step(true)

  const end = w.read(solution)
  for (const rail of Object.values(rails)) {
    const opens = rail.acts.filter((act) => act.startsWith('open '))
    if (new Set(opens).size !== opens.length) violations.push(`paid twice: ${opens.join(', ')}`)
  }
  if (lie && end.haltReason === null) violations.push('a lying rail did not halt it')
  if (!Solution.isDone(end) && end.haltReason === null)
    violations.push(`never ended: ${Solution.position(end)}, ${end.legs.map((l) => l.state)}`)
  return violations
}

describe('whatever the client and the rails do', () => {
  it('pays once, never first, never loses, and always ends', async () => {
    for (let seed = 1; seed <= 400; seed++) expect([seed, await play(seed, false)]).toEqual([seed, []])
  })

  it('halts, rather than throws, when a rail lies', async () => {
    for (let seed = 1; seed <= 100; seed++) expect([seed, await play(seed, true)]).toEqual([seed, []])
  })
})
