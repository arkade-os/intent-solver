/** A source-level guard, as `watchSyncCadence.test.ts` explains: `watchSwaps` is module-private and
 * `cli.ts` runs `main()` at module load, so importing it would run the CLI instead of the loop. */

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const cliSource = readFileSync(fileURLToPath(new URL('../../packages/solver-app/src/cli.ts', import.meta.url)), 'utf8')

const listAt = (): number => {
  const at = cliSource.indexOf('const cadences = [')
  if (at === -1) throw new Error('the watch loop no longer collects its cadences in one list')
  return at
}

describe('the watch loop — every cadence it starts is drained', () => {
  /** Only the caller's scope covers a throw from the startup between the cadence and that list. */
  it('hands a cadence started before that list to the caller, not to a local catch', () => {
    const early = [...cliSource.matchAll(/startCadence\(\{/g)]
      .map((match) => match.index!)
      .filter((at) => at > cliSource.indexOf('const watchSwaps =') && at < listAt())
    for (const start of early) {
      const registered = cliSource.indexOf('recovery.drained(', start)
      expect(registered).toBeGreaterThan(start)
      expect(registered).toBeLessThan(listAt())
    }
  })

  it('aborts the recovery sweep before draining it, on every exit path', () => {
    const owner = cliSource.indexOf('const watchUntilStopped =')
    const finallyAt = cliSource.indexOf('} finally {', owner)
    const aborted = cliSource.indexOf('draining.abort()', finallyAt)
    const drained = cliSource.indexOf('await Promise.all(drains', finallyAt)
    expect(aborted).toBeGreaterThan(finallyAt)
    expect(drained).toBeGreaterThan(aborted)
    expect(drained).toBeLessThan(cliSource.indexOf('const watchSwaps ='))
  })

  it('stops scheduling direct-fill recovery once the sweep signal aborts, not only the caller', () => {
    const start = cliSource.indexOf('const directFillRecovery = startCadence({')
    expect(start).toBeGreaterThan(-1)
    const options = cliSource.slice(start, cliSource.indexOf('pass:', start))
    expect(options).toMatch(/\bsignal: sweeping,/)
  })

  it('stops the list from a finally, so a throwing loop drains it too', () => {
    const drain = cliSource.indexOf('cadences.map((cadence) => cadence.stop())')
    expect(drain).toBeGreaterThan(listAt())
    expect(cliSource.lastIndexOf('} finally {', drain)).toBeGreaterThan(listAt())
  })
})
