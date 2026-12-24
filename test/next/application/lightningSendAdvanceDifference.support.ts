import { Side, runScenario, type Tick, type Trace } from './lightningSendAdvance.support.js'

/** One tick both sides started from the same row and ended apart. */
export interface Parting {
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

export const Skipped = { NotQuoted: 'not_quoted', Coupled: 'coupled' } as const
export type Skipped = (typeof Skipped)[keyof typeof Skipped]

/** What must never be outside the register, whatever the other classes say. */
export const Breach = {
  PaysAlone: 'the model sends a payment that production, from the same row, does not',
  ActsWhereHalted: 'the model moves money where production, from the same row, stands halted',
} as const
export type Breach = (typeof Breach)[keyof typeof Breach]

export interface Compared {
  readonly seed: number
  /** The class of every tick that started from the same row on both sides and ended apart, in the order met. */
  readonly classes: readonly string[]
  /** Such ticks that no class explains, as `tick: today | model`. */
  readonly unexplained: readonly string[]
  readonly breaches: readonly string[]
  /** Ticks after the rows parted on which the model moved no money: not compared one to one. */
  readonly drifted: number
  /** Ticks after the rows parted on which the model moved money exactly as production does from that row. */
  readonly followed: number
  /** Final states, as `today/model`. */
  readonly ends: string
  readonly endsTheSame: boolean
  /** How many more calls the model made than production over the scenario: payInvoice, claim, refund. */
  readonly more: readonly [pay: number, claim: number, refund: number]
  /** Ticks the model moved money while production's own run stood halted: each is also judged from the same row. */
  readonly actedWhileHalted: number
}

const HALTED = 'stuck'
const PAY = 'ln.payInvoice'
const COUNTED = [PAY, 'ark.claim', 'ark.refund'] as const

const text = (value: unknown): string => JSON.stringify(value)
const facts = (tick: Tick): string => text([tick.row, tick.calls, tick.threw])
const verbs = (tick: Tick): string[] => tick.calls.map((call) => call.replace(/\(.*/, ''))
const brief = (tick: Tick): string =>
  text([tick.row.state, tick.row.failureReason, tick.row.refundOutcome, verbs(tick), tick.threw])
const count = (trace: Trace, verb: string): number =>
  trace.ticks.reduce((sum, tick) => sum + verbs(tick).filter((name) => name === verb).length, 0)
const standsHalted = (tick: Tick): boolean =>
  tick.loaded.state === HALTED && tick.row.state === HALTED && tick.calls.length === 0

const breachesOf = ({ today, model }: Parting): Breach[] => {
  const breaches: Breach[] = []
  if (verbs(model).includes(PAY) && !verbs(today).includes(PAY)) {
    breaches.push(Breach.PaysAlone)
  }
  if (standsHalted(today) && model.calls.length > 0) {
    breaches.push(Breach.ActsWhereHalted)
  }
  return breaches
}

/**
 * Every tick of the model is held against production from the same row: production's own run while the rows
 * agree, and after they part a second run that follows the model up to that tick and hands over to production.
 * The second run is made only for ticks on which the model moves money.
 */
export const compareScenario = async (seed: number, known: readonly DifferenceClass[]): Promise<Compared | Skipped> => {
  const today = await runScenario(seed, Side.Today)
  if (!today.quoted) {
    return Skipped.NotQuoted
  }
  const model = await runScenario(seed, Side.Model)
  if (today.coupled || model.coupled) {
    return Skipped.Coupled
  }
  const found = { classes: [] as string[], unexplained: [] as string[], breaches: [] as string[] }
  const judge = (at: number, parting: Parting): void => {
    const explained = known.find((candidate) => candidate.explains(parting))
    if (explained === undefined) {
      const keys = Object.keys(parting.today.row).filter((name) => parting.today.row[name] !== parting.model.row[name])
      found.unexplained.push(`${at}: ${keys.join(',')} ${brief(parting.today)} | ${brief(parting.model)}`)
    } else if (!found.classes.includes(explained.name)) {
      found.classes.push(explained.name)
    }
    if (explained?.isInRegister !== true) {
      found.breaches.push(...breachesOf(parting).map((breach) => `${at}: ${breach}`))
    }
  }
  let drifted = 0
  let followed = 0
  let actedWhileHalted = 0
  for (const [at, own] of today.ticks.entries()) {
    const ours = model.ticks[at]!
    actedWhileHalted += standsHalted(own) && ours.calls.length > 0 ? 1 : 0
    if (text(own.loaded) === text(ours.loaded)) {
      if (facts(own) !== facts(ours)) {
        judge(at, { today: own, model: ours, events: today.events })
      }
      continue
    }
    if (ours.calls.length === 0) {
      drifted += facts(own) === facts(ours) ? 0 : 1
      continue
    }
    const inOurPlace = (await runScenario(seed, { modelUntil: at })).ticks[at]!
    if (facts(inOurPlace) === facts(ours)) {
      followed += 1
    } else {
      judge(at, { today: inOurPlace, model: ours, events: today.events })
    }
  }
  const last = { today: today.ticks.at(-1), model: model.ticks.at(-1) }
  const [pay, claim, refund] = COUNTED.map((verb) => count(model, verb) - count(today, verb))
  return {
    seed,
    ...found,
    drifted,
    followed,
    actedWhileHalted,
    ends: `${last.today?.row.state}/${last.model?.row.state}`,
    endsTheSame: text(last.today?.row) === text(last.model?.row),
    more: [pay ?? 0, claim ?? 0, refund ?? 0],
  }
}
