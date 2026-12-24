import { writeFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { KNOWN } from './lightningSendAdvanceClasses.support.js'
import { Skipped, compareScenario, type Compared } from './lightningSendAdvanceDifference.support.js'

// A longer run: SEND_ADVANCE_SEEDS=20000 SEND_ADVANCE_REPORT=/path/report.json pnpm exec vitest run <this file>
const SEEDS = Number(process.env.SEND_ADVANCE_SEEDS ?? 400)
const FROM = Number(process.env.SEND_ADVANCE_FROM ?? 0)
const REPORT = process.env.SEND_ADVANCE_REPORT
const BATCH = 200
const MAX_LISTED = 60

interface ClassTally {
  leans: string
  scenarios: number
  /** Scenarios in which this was the only class met. */
  alone: number
  endTheSame: number
  callsAlike: number
  /** `payInvoice,claim,refund` the model made more of than production, by how many scenarios. */
  moreCalls: Record<string, number>
  firstSeeds: number[]
}

const tally = {
  identical: 0,
  classed: 0,
  skipped: { [Skipped.NotQuoted]: 0, [Skipped.Coupled]: 0 } as Record<Skipped, number>,
  classes: {} as Record<string, ClassTally>,
  unexplained: [] as { seed: number; ticks: readonly string[] }[],
  unexplainedScenarios: 0,
  breaches: [] as { seed: number; ticks: readonly string[] }[],
  drifted: 0,
  followed: 0,
  actedWhileHalted: [] as number[],
}

const leansOf = (name: string): string => KNOWN.find((known) => known.name === name)?.leans ?? '?'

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

const note = (compared: Compared | Skipped): void => {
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

const batches = Array.from({ length: Math.ceil(SEEDS / BATCH) }, (_, index) => FROM + index * BATCH)

describe('advancing a Lightning send, against production on the same random scenarios', () => {
  it.each(batches)(
    'compares the scenarios from seed %i',
    async (first) => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      for (let seed = first; seed < Math.min(first + BATCH, FROM + SEEDS); seed++) {
        note(await compareScenario(seed, KNOWN))
      }
    },
    3_600_000,
  )

  it('never pays alone, and never moves money where production stands halted, outside the register', () => {
    if (REPORT !== undefined) {
      writeFileSync(REPORT, JSON.stringify({ from: FROM, seeds: SEEDS, ...tally }, null, 1))
    }
    expect(tally.breaches).toEqual([])
  })

  it('parts ways with production only where a class names the one cause', () => {
    const compared = tally.identical + tally.classed + tally.unexplainedScenarios
    expect(compared).toBeGreaterThan(SEEDS / 2)
    expect(tally.identical).toBeGreaterThan(compared / 2)
    expect(tally.skipped[Skipped.Coupled]).toBeGreaterThan(0)
    // A long run reports what it could not explain instead of failing on it: the count is the finding.
    if (REPORT === undefined) {
      expect(tally.unexplained).toEqual([])
    }
  })
})
