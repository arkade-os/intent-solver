import { betterSqliteDriver } from '@arkade-os/solver-db/driver.js'
import { describe, expect, it } from 'vitest'
import { hashlock } from '@arkade-os/solver/domain/solution/link.js'
import { Solution, type Plan } from '@arkade-os/solver/domain/solution/solution.js'
import { value } from '@arkade-os/solver/domain/value.js'
import { MemorySolutionRepository } from '@arkade-os/solver/infrastructure/store/memorySolutionRepository.js'
import { SqlSolutionRepository } from '@arkade-os/solver/infrastructure/store/sqlSolutionRepository.js'
import { Taken, type SolutionRepository } from '@arkade-os/solver/ports/solutionRepository.js'
import { HASH, HOUR, START } from './world.js'

const OTHER_HASH = 'bb'.repeat(32)

const plan = (id: string, intent = id, hash = HASH): Plan => ({
  id,
  strategy: 'test',
  intents: [intent],
  link: hashlock(hash),
  validUntil: START + HOUR,
  legs: [
    {
      id: 'in',
      direction: 'in',
      value: value('lightning', 'BTC', 100n),
      serves: intent,
      deadline: null,
      collectWindow: HOUR,
      contract: { definition: 'test', arguments: { leg: `${id}-in` } },
    },
    {
      id: 'out',
      direction: 'out',
      value: value('arkade', 'BTC', 99n),
      serves: intent,
      deadline: START + 2 * HOUR,
      contract: { definition: 'test', arguments: { leg: `${id}-out` } },
    },
  ],
})
const commit = (id: string, intent?: string, hash?: string) => Solution.commit(plan(id, intent, hash), START)

const repositories: [string, () => Promise<SolutionRepository>][] = [
  ['in memory', async () => new MemorySolutionRepository()],
  ['over SQLite', () => SqlSolutionRepository.open(betterSqliteDriver(':memory:'))],
]

describe.each(repositories)('a solution repository %s', (_, open) => {
  it('gives back what it was given, and saves only over the version it was loaded at', async () => {
    const repository = await open()
    const solution = commit('s')
    await repository.add(solution, 'request')
    expect(await repository.load('s')).toEqual({ solution, version: 0, request: 'request' })
    expect(await repository.load('nope')).toBeNull()

    const halted = Solution.halt(solution, 'look')
    expect(await repository.save(halted, 0)).toBe(1)
    await expect(repository.save(solution, 0)).rejects.toThrow('changed since loaded')
    expect((await repository.load('s'))?.solution.haltReason).toBe('look')
  })

  it('refuses a second live solution for the same id, intent, or hash on the same in rail', async () => {
    const repository = await open()
    await repository.add(commit('s'), 'r')
    await expect(repository.add(commit('s'), 'r')).rejects.toBeInstanceOf(Taken)
    await expect(repository.add(commit('t', 's', OTHER_HASH), 'r')).rejects.toBeInstanceOf(Taken)
    await expect(repository.add(commit('u', 'u', HASH), 'r')).rejects.toBeInstanceOf(Taken)
    await repository.add(commit('v', 'v', OTHER_HASH), 'r')
    expect([...(await repository.live())].sort()).toEqual(['s', 'v'])
  })

  it('frees the id, the intent and the hash once a solution ends with nothing locked, and keeps counting', async () => {
    const repository = await open()
    await repository.add(commit('s'), 'first')
    await repository.save(Solution.close(commit('s'), 'expired'), 0)
    expect(await repository.live()).toEqual([])

    await repository.add(commit('s'), 'second')
    expect(await repository.load('s')).toMatchObject({ version: 2, request: 'second' })
    await expect(repository.add(commit('u', 'u', HASH), 'r')).rejects.toBeInstanceOf(Taken)
  })
})
