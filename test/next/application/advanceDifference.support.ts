import Database from 'better-sqlite3'
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

export const Side = { Today: 'today', Model: 'model' } as const
export type Side = (typeof Side)[keyof typeof Side]

// Production prepares a statement on every call, and a scenario asks the same few over and over.
const prepare = Database.prototype.prepare
const PREPARED = new WeakMap<object, Map<string, ReturnType<typeof prepare>>>()
Database.prototype.prepare = function (this: InstanceType<typeof Database>, sql: string) {
  const ofThis = PREPARED.get(this) ?? new Map<string, ReturnType<typeof prepare>>()
  PREPARED.set(this, ofThis)
  const known = ofThis.get(sql) ?? prepare.call(this, sql)
  ofThis.set(sql, known)
  return known
} as typeof prepare

/** One side throughout, or the model up to a tick and production from there: production put in the model's place. */
export type Drive = Side | { readonly modelUntil: number }

export const sideAt = (drive: Drive, tick: number): Side => {
  if (typeof drive === 'string') {
    return drive
  }
  return tick < drive.modelUntil ? Side.Model : Side.Today
}

type Row = Readonly<Record<string, string | number | null>>

/** One tick of one side: the calls that move money, in order, what it threw, and the row it left. */
export interface Tick {
  readonly at: number
  readonly calls: readonly string[]
  readonly threw: string | null
  /** The row the tick started from: an edit by hand lands between two ticks. */
  readonly loaded: Row
  readonly row: Row
  /** What the rail held when the tick began, where the row alone does not say: two sides on one row can still differ. */
  readonly world?: string
  /** The injected read faults still waiting: the sides read in another order, so one can use a fault up sooner. */
  readonly faults: string
}

export interface Trace {
  readonly events: readonly string[]
  readonly ticks: readonly Tick[]
}

export const seeded = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/** One tick both sides started from the same row and ended apart. */
export interface Parting {
  /** Which tick of the scenario: an event is named with the tick it came before. */
  readonly index: number
  readonly today: Tick
  readonly model: Tick
  readonly events: readonly string[]
}

export const Leans = { Safer: 'safer', Same: 'same', Bolder: 'bolder' } as const
export type Leans = (typeof Leans)[keyof typeof Leans]

export interface DifferenceClass {
  readonly name: string
  readonly leans: Leans
  /** Listed in `packages/solver-next/DIFFERENCES.md`: the only classes that may be bolder than production. */
  readonly isInRegister: boolean
  readonly explains: (parting: Parting) => boolean
}

export type Send =
  | 'ark.claim'
  | 'ark.fund'
  | 'ark.refund'
  | 'chain.broadcastFunding'
  | 'chain.broadcastRefund'
  | 'chain.signFunding'
  | 'ln.cancelHold'
  | 'ln.payInvoice'
  | 'ln.settleHold'

/** All that may differ under a class. Every list is closed: a parting with anything more is not of that class. */
export interface Bounds {
  readonly columns: readonly string[]
  /** By the state production leaves the row in, the states the model may leave it in. */
  readonly ends: Readonly<Record<string, readonly string[]>>
  readonly onlyModelSends: readonly Send[]
  readonly onlyTodaySends: readonly Send[]
}

const without = (calls: readonly string[], others: readonly string[]): string[] => {
  const left = [...others]
  return calls.filter((call) => {
    const at = left.indexOf(call)
    if (at >= 0) {
      left.splice(at, 1)
    }
    return at < 0
  })
}

const isWithin = ({ today, model }: Parting, bounds: Bounds): boolean => {
  const columns = Object.keys(today.row).filter((name) => today.row[name] !== model.row[name])
  const sends = (calls: readonly string[], allowed: readonly string[]) =>
    calls.every((call) => allowed.includes(call.replace(/\(.*/, '')))
  return (
    columns.every((name) => bounds.columns.includes(name)) &&
    bounds.ends[String(today.row.state)]?.includes(String(model.row.state)) === true &&
    sends(without(model.calls, today.calls), bounds.onlyModelSends) &&
    sends(without(today.calls, model.calls), bounds.onlyTodaySends)
  )
}

export const bounded = (
  classes: readonly DifferenceClass[],
  boundsOf: Readonly<Record<string, Bounds>>,
): readonly DifferenceClass[] => {
  const unknown = Object.keys(boundsOf).filter((name) => !classes.some((known) => known.name === name))
  if (unknown.length > 0) {
    throw new Error(`bounds of no class: ${unknown.join('; ')}`)
  }
  return classes.map((known) => {
    const bounds = boundsOf[known.name]
    if (bounds === undefined) {
      throw new Error(`a class without bounds: ${known.name}`)
    }
    return { ...known, explains: (parting) => known.explains(parting) && isWithin(parting, bounds) }
  })
}

const NOT_YET_COLLECTED = /not yet collected$/
const sameRow = ({ today, model }: Parting): boolean => JSON.stringify(today.row) === JSON.stringify(model.row)
const verbsOf = (calls: readonly string[]): string => calls.map((call) => call.replace(/\(.*/, '')).join(' ')

/** Both routes claim the client's lockup through the same leg, and part from production the same two ways. */
export const CLAIM_SENT_AGAIN_SAME_TICK: DifferenceClass = {
  name: 'an output the claim left out: the claim is sent again on the pass after, in the same tick',
  leans: Leans.Same,
  isInRegister: false,
  explains: (parting) =>
    sameRow(parting) &&
    parting.today.calls.length === 1 &&
    parting.today.calls[0]!.startsWith('ark.claim') &&
    parting.model.calls.join() === [parting.today.calls[0], parting.today.calls[0]].join() &&
    NOT_YET_COLLECTED.test(parting.today.threw ?? '') &&
    parting.model.threw === null,
}

export const LEFT_OUT_WAITED_FOR: DifferenceClass = {
  name: 'an output a claim left out: waited for without an error each pass',
  leans: Leans.Same,
  isInRegister: false,
  explains: (parting) =>
    sameRow(parting) &&
    verbsOf(parting.today.calls) === verbsOf(parting.model.calls) &&
    NOT_YET_COLLECTED.test(parting.today.threw ?? '') &&
    parting.model.threw === null,
}

const LEFT_AT_DEADLINE = /^lockup output\(s\) .* uncollected at the refund deadline$/

export const KEPT_OUT_CLAIMED_AGAIN: DifferenceClass = {
  name: 'an output the wallet kept out of the claim: claimed again, where production cannot read it and is done',
  leans: Leans.Safer,
  isInRegister: false,
  explains: ({ today, model }) =>
    today.row.state === 'claimed' &&
    model.row.state === 'claiming' &&
    model.row.claimArkTxid !== null &&
    today.calls.length === 1 &&
    model.calls.every((call) => call === today.calls[0]),
}

export const KEPT_OUT_HALTS_AT_DEADLINE: DifferenceClass = {
  name: 'an output the wallet kept out of the claim, at the deadline: halts, where production cannot read it',
  leans: Leans.Safer,
  isInRegister: false,
  explains: (parting) =>
    parting.today.row.state === 'claimed' &&
    parting.model.row.state === 'stuck' &&
    LEFT_AT_DEADLINE.test(String(parting.model.row.failureReason ?? '')) &&
    verbsOf(parting.today.calls) === verbsOf(parting.model.calls),
}

const ACTS_WHERE_HALTED = 'the model moves money where production, from the same row, stands halted'

/** A route's scenarios, and what must never happen in them outside the register. */
export interface Scenarios<T extends Trace, S extends string> {
  readonly run: (seed: number, drive: Drive) => Promise<T>
  /** Why a trace is out of scope, or null. */
  readonly skipOf: (trace: T) => S | null
  /** The call that sends our own money out, and the breach it is for the model to make it alone. */
  readonly pays: string
  readonly paysAlone: string
  /** The calls counted over a whole scenario, the model's against production's. */
  readonly counted: readonly string[]
  /** What the model's own run must never show, whatever production does. */
  readonly brokenIn: (model: T) => readonly string[]
}

export interface Compared {
  readonly seed: number
  /** The class of every tick that started from the same row on both sides and ended apart, in the order met. */
  readonly classes: readonly string[]
  /** Such ticks that no class explains, as `tick: today | model`. */
  readonly unexplained: readonly string[]
  readonly breaches: readonly string[]
  /** What would be a breach were its class not in the register, as `class: breach`. */
  readonly waived: readonly string[]
  /** Ticks after the rows parted on which the model moved no money: not compared one to one. */
  readonly drifted: number
  /** Ticks after the rows parted on which the model moved money exactly as production does from that row. */
  readonly followed: number
  /** Final states, as `today/model`. */
  readonly ends: string
  readonly endsTheSame: boolean
  /** How many more of each counted call the model made than production over the scenario. */
  readonly more: readonly number[]
  /** Ticks the model moved money while production's own run stood halted: each is also judged from the same row. */
  readonly actedWhileHalted: number
}

const HALTED = 'stuck'

const text = (value: unknown): string => JSON.stringify(value)
const facts = (tick: Tick): string => text([tick.row, tick.calls, tick.threw])
const verbs = (tick: Tick): string[] => tick.calls.map((call) => call.replace(/\(.*/, ''))
const brief = (tick: Tick): string =>
  text([tick.row.state, tick.row.failureReason, tick.row.refundOutcome, verbs(tick), tick.threw])
const count = (trace: Trace, verb: string): number =>
  trace.ticks.reduce((sum, tick) => sum + verbs(tick).filter((name) => name === verb).length, 0)
const standsHalted = (tick: Tick): boolean =>
  tick.loaded.state === HALTED && tick.row.state === HALTED && tick.calls.length === 0

/**
 * Every tick of the model is held against production from the same row: production's own run while the rows
 * agree, and after they part a second run that follows the model up to that tick and hands over to production.
 * The second run is made only for ticks on which the model moves money, or where only the waiting faults differ.
 */
export const compareScenario = async <T extends Trace, S extends string>(
  seed: number,
  known: readonly DifferenceClass[],
  scenarios: Scenarios<T, S>,
): Promise<Compared | S> => {
  const today = await scenarios.run(seed, Side.Today)
  const skippedToday = scenarios.skipOf(today)
  if (skippedToday !== null) {
    return skippedToday
  }
  const model = await scenarios.run(seed, Side.Model)
  const skippedModel = scenarios.skipOf(model)
  if (skippedModel !== null) {
    return skippedModel
  }
  const found = {
    classes: [] as string[],
    unexplained: [] as string[],
    breaches: [...scenarios.brokenIn(model)],
    waived: [] as string[],
  }
  const breachesOf = (parting: Parting): string[] => {
    const paysAlone = verbs(parting.model).includes(scenarios.pays) && !verbs(parting.today).includes(scenarios.pays)
    const actsWhereHalted = standsHalted(parting.today) && parting.model.calls.length > 0
    return [...(paysAlone ? [scenarios.paysAlone] : []), ...(actsWhereHalted ? [ACTS_WHERE_HALTED] : [])]
  }
  const judge = (at: number, parting: Parting): void => {
    const explained = known.find((candidate) => candidate.explains(parting))
    if (explained === undefined) {
      const keys = Object.keys(parting.today.row).filter((name) => parting.today.row[name] !== parting.model.row[name])
      found.unexplained.push(`${at}: ${keys.join(',')} ${brief(parting.today)} | ${brief(parting.model)}`)
    } else if (!found.classes.includes(explained.name)) {
      found.classes.push(explained.name)
    }
    if (explained?.isInRegister === true) {
      found.waived.push(...breachesOf(parting).map((breach) => `${explained.name}: ${breach}`))
    } else {
      found.breaches.push(...breachesOf(parting).map((breach) => `${at}: ${breach}`))
    }
  }
  let drifted = 0
  let followed = 0
  let actedWhileHalted = 0
  for (const [at, own] of today.ticks.entries()) {
    const ours = model.ticks[at]!
    actedWhileHalted += standsHalted(own) && ours.calls.length > 0 ? 1 : 0
    const isSameStart = text(own.loaded) === text(ours.loaded) && own.world === ours.world
    if (isSameStart && own.faults === ours.faults) {
      if (facts(own) !== facts(ours)) {
        judge(at, { index: at, today: own, model: ours, events: today.events })
      }
      continue
    }
    if (!isSameStart && ours.calls.length === 0) {
      drifted += facts(own) === facts(ours) ? 0 : 1
      continue
    }
    const handedOver = await scenarios.run(seed, { modelUntil: at })
    // Production may meet what makes a scenario one to skip only from the model's row.
    const skippedHandedOver = scenarios.skipOf(handedOver)
    if (skippedHandedOver !== null) {
      return skippedHandedOver
    }
    const inOurPlace = handedOver.ticks[at]!
    if (facts(inOurPlace) === facts(ours)) {
      followed += 1
    } else {
      judge(at, { index: at, today: inOurPlace, model: ours, events: today.events })
    }
  }
  const last = { today: today.ticks.at(-1), model: model.ticks.at(-1) }
  return {
    seed,
    ...found,
    drifted,
    followed,
    actedWhileHalted,
    ends: `${last.today?.row.state}/${last.model?.row.state}`,
    endsTheSame: text(last.today?.row) === text(last.model?.row),
    more: scenarios.counted.map((verb) => count(model, verb) - count(today, verb)),
  }
}

interface ClassTally {
  leans: string
  scenarios: number
  /** Scenarios in which this was the only class met. */
  alone: number
  endTheSame: number
  callsAlike: number
  /** The counted calls the model made more of than production, by how many scenarios. */
  moreCalls: Record<string, number>
  firstSeeds: number[]
}

export interface Differential<S extends string> {
  readonly title: string
  readonly breachTitle: string
  readonly known: readonly DifferenceClass[]
  readonly skips: readonly S[]
  readonly compare: (seed: number) => Promise<Compared | S>
  /** A longer run sets these: how many seeds, from which, and where the report goes. */
  readonly seeds: number
  readonly from: number
  readonly report: string | undefined
  /** A skip that must be met, so that the scenarios are known to reach it. */
  readonly mustSkip: S | null
}

const BATCH = 200
const MAX_LISTED = 60

/** The three tests of a differential: run the scenarios, hold the breaches at none, and name every parting. */
export const describeDifferential = <S extends string>(differential: Differential<S>): void => {
  const { known, seeds, from, report } = differential
  const tally = {
    identical: 0,
    classed: 0,
    skipped: Object.fromEntries(differential.skips.map((skip) => [skip, 0])) as Record<S, number>,
    classes: {} as Record<string, ClassTally>,
    unexplained: [] as { seed: number; ticks: readonly string[] }[],
    unexplainedScenarios: 0,
    breaches: [] as { seed: number; ticks: readonly string[] }[],
    waived: {} as Record<string, number>,
    drifted: 0,
    followed: 0,
    actedWhileHalted: [] as number[],
  }
  const leansOf = (name: string): string => known.find((candidate) => candidate.name === name)?.leans ?? '?'

  it('lists every difference it makes on purpose in the register', () => {
    const register = readFileSync(new URL('../../../packages/solver-next/DIFFERENCES.md', import.meta.url), 'utf8')
    const missing = known.filter(({ isInRegister, name }) => isInRegister && !register.includes(name))
    expect(missing.map(({ name }) => name)).toEqual([])
  })

  const noteClasses = (compared: Compared): void => {
    for (const name of compared.classes) {
      const found = (tally.classes[name] ??= {
        leans: leansOf(name),
        scenarios: 0,
        alone: 0,
        endTheSame: 0,
        callsAlike: 0,
        moreCalls: {},
        firstSeeds: [],
      })
      const more = compared.more.join(',')
      const isAlike = compared.more.every((calls) => calls === 0)
      found.scenarios += 1
      found.alone += compared.classes.length === 1 ? 1 : 0
      found.endTheSame += compared.endsTheSame ? 1 : 0
      found.callsAlike += isAlike ? 1 : 0
      found.moreCalls[more] = (found.moreCalls[more] ?? 0) + (isAlike ? 0 : 1)
      if (found.firstSeeds.length < 5) {
        found.firstSeeds.push(compared.seed)
      }
    }
  }

  const note = (compared: Compared | S): void => {
    if (typeof compared === 'string') {
      tally.skipped[compared] += 1
      return
    }
    const { seed } = compared
    tally.drifted += compared.drifted
    tally.followed += compared.followed
    if (compared.actedWhileHalted > 0) {
      tally.actedWhileHalted.push(seed)
    }
    if (compared.breaches.length > 0) {
      tally.breaches.push({ seed, ticks: compared.breaches })
    }
    for (const waived of compared.waived) {
      tally.waived[waived] = (tally.waived[waived] ?? 0) + 1
    }
    if (compared.unexplained.length > 0) {
      tally.unexplainedScenarios += 1
      if (tally.unexplained.length < MAX_LISTED) {
        tally.unexplained.push({ seed, ticks: compared.unexplained })
      }
      return
    }
    tally.identical += compared.classes.length === 0 ? 1 : 0
    tally.classed += compared.classes.length === 0 ? 0 : 1
    noteClasses(compared)
  }

  const batches = Array.from({ length: Math.ceil(seeds / BATCH) }, (_, index) => from + index * BATCH)

  describe(differential.title, () => {
    it.each(batches)(
      'compares the scenarios from seed %i',
      async (first) => {
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        for (let seed = first; seed < Math.min(first + BATCH, from + seeds); seed++) {
          note(await differential.compare(seed))
        }
      },
      3_600_000,
    )

    it(differential.breachTitle, () => {
      if (report !== undefined) {
        writeFileSync(report, JSON.stringify({ from, seeds, ...tally }, null, 1))
      }
      expect(tally.breaches).toEqual([])
    })

    it('parts ways with production only where a class names the one cause', () => {
      const compared = tally.identical + tally.classed + tally.unexplainedScenarios
      expect(compared).toBeGreaterThan(seeds / 2)
      expect(tally.identical).toBeGreaterThan(compared / 2)
      if (differential.mustSkip !== null) {
        expect(tally.skipped[differential.mustSkip]).toBeGreaterThan(0)
      }
      expect(tally.unexplained).toEqual([])
    })
  })
}
