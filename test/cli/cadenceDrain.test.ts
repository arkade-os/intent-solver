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
  it('drains a cadence started before that list, which a rejecting startup would leave running', () => {
    const early = [...cliSource.matchAll(/startCadence\(\{/g)]
      .map((match) => match.index!)
      .filter((at) => at < listAt())
    for (const start of early) {
      const stopped = cliSource.indexOf('.stop()', start)
      expect(stopped).toBeGreaterThan(start)
      expect(stopped).toBeLessThan(listAt())
    }
  })

  it('stops the list from a finally, so a throwing loop drains it too', () => {
    const drain = cliSource.indexOf('cadences.map((cadence) => cadence.stop())')
    expect(drain).toBeGreaterThan(listAt())
    expect(cliSource.lastIndexOf('} finally {', drain)).toBeGreaterThan(listAt())
  })
})
