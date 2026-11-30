import {
  createCorridorReaderSet,
  createCorridorSet,
  type Corridor,
  type CorridorReaderSet,
  type CorridorSet,
} from '@arkade-os/solver-core/core/corridor.js'
import { rfqRefusalPayload } from '@arkade-os/solver-core/core/rfqProtocol.js'
import type { Solver } from '../../application/solver.js'
import { Solution } from '../../domain/solution/solution.js'
import type { SolutionRepository } from '../../ports/solutionRepository.js'
import { intentOf, PAIRS, quotePayload, stateOf, statusPayload, VHTLC_V1, type Us } from './wire.js'

const STATES = {
  live: ['quoted', 'funded', 'filling', 'filled', 'stuck'],
  exposed: ['filling', 'filled', 'stuck'],
  delivered: ['filled', 'settled'],
}

/**
 * The rest of the corridor surface belongs to the old per-pair stores and is left empty: the scheduler drives every
 * solution, and the admin console reads the repository.
 */
export const corridorsFor = (
  solver: Solver,
  solutions: SolutionRepository,
  us: Us,
): { corridors: CorridorSet; readers: CorridorReaderSet } => {
  const statusFor = async (rfqId: string) => {
    const stored = await solutions.load(rfqId)
    return stored === null ? null : statusPayload(stored.solution)
  }
  const list = PAIRS.map((pairProfile): Corridor => ({
    descriptor: {
      pair: pairProfile.pair,
      envStem: pairProfile.envStem,
      contractVersion: pairProfile.baseline,
      contractVersions: [VHTLC_V1],
      payoutRail: pairProfile.pair.split('->')[1]!.split(':')[0]!,
      states: STATES,
    },
    async quote(payload) {
      const parsed = intentOf(pairProfile, payload)
      const rfqId = (payload as { rfq_id?: string }).rfq_id
      if ('invalid' in parsed) {
        return { kind: 'invalid', payload: rfqRefusalPayload(rfqId, 'unsupported_payload'), detail: parsed.invalid }
      }
      const quoted = await solver.quote(parsed.intent)
      if ('refused' in quoted) {
        const kind = quoted.refused === 'unsupported_payload' ? 'invalid' : 'refused'
        return { kind, payload: rfqRefusalPayload(rfqId, quoted.refused) }
      }
      return { kind: 'quote', payload: quotePayload(pairProfile, quoted, us) }
    },
    statusFor,
    tick: async (id) => void (await solver.advance(id)),
    tickAll: async () => 0,
    park: async (id, reason) => ({ state: stateOf(await solver.change(id, (s) => Solution.halt(s, reason))) }),
    findRecoverable: async () => [],
    committedSats: async () => 0,
    page: async () => ({ swaps: [], nextCursor: null }),
    detail: async () => null,
    close: async () => {},
  }))
  return { corridors: createCorridorSet(list), readers: createCorridorReaderSet(list) }
}
