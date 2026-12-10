/**
 * A consumer corridor reaches the shipped daemon, not just a hand-built host.
 *
 * `createServices` cannot be called here — it needs an Arkade wallet, a
 * Lightning node and a chain — so the registry assembly it delegates to is
 * tested directly, plus a source check that it threads the option through.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as sdk from '@arkade-os/solver-app/index.js'
import {
  corridorSetFromDeps,
  readerSetFromDeps,
  servedContractVersions,
  type FlatCorridorDeps,
} from '@arkade-os/solver-app/ops/corridorSet.js'
import { descriptorFor } from '@arkade-os/solver-corridors/corridors/index.js'
import type { Corridor, CorridorDescriptor } from '@arkade-os/solver-app/index.js'

const servicesSource = readFileSync(
  fileURLToPath(new URL('../../packages/solver-app/src/ops/services.ts', import.meta.url)),
  'utf8',
)

const descriptor = (pair: string, envStem: string): CorridorDescriptor => ({
  pair,
  envStem,
  contractVersion: 'example-v1',
  payoutRail: 'arkade',
  states: { live: ['open'], exposed: [], delivered: ['done'] },
})

const corridorFor = (pair: string, envStem: string): Corridor => ({
  descriptor: descriptor(pair, envStem),
  quote: async () => ({ kind: 'refused' as const, payload: { reason: 'unsupported_pair' } }),
  statusFor: async (rfqId) => (rfqId === 'known' ? { v: 1, type: 'rfq_status' } : null),
  tick: async () => {},
  tickAll: async () => 3,
  park: async () => ({ state: 'stuck' }),
  findRecoverable: async () => [],
  committedSats: async () => 0,
  page: async () => ({ swaps: [], nextCursor: null }),
  detail: async () => null,
  close: async () => {},
})

/** Only the two stores `readerSetFromDeps` requires; no corridor is enabled. */
const bareDeps = { store: {}, onchainStore: {} } as unknown as FlatCorridorDeps

describe('a consumer corridor joins the shipped registry', () => {
  it('is quotable beside the built-ins', () => {
    const set = corridorSetFromDeps(bareDeps, [corridorFor('arkade:BTC->example:BTC', 'EXAMPLE')])
    expect(set.get('arkade:BTC->example:BTC')?.descriptor.envStem).toBe('EXAMPLE')
  })

  it('is driven by the same sweep, so its swaps reach a terminal state', async () => {
    // The watch loop iterates `services.corridors` (ASSET_ plugin corridors skip
    // and ride `assetRfqService.tickAll()` once). An injected stem is still driven.
    const set = corridorSetFromDeps(bareDeps, [corridorFor('arkade:BTC->example:BTC', 'EXAMPLE')])
    let ticked = 0
    for (const corridor of set) ticked += await corridor.tickAll()
    expect(ticked).toBe(3)
  })

  it('answers rfq_status_request, which needs it in the READER set too', async () => {
    const readers = readerSetFromDeps(bareDeps, [corridorFor('arkade:BTC->example:BTC', 'EXAMPLE')])
    const found = await readers.get('arkade:BTC->example:BTC')?.statusFor('known')
    expect(found).toMatchObject({ type: 'rfq_status' })
  })

  it('cannot shadow a built-in pair — the collision is refused at composition', () => {
    // Silently overriding `arkade:BTC->lightning:BTC` would route real swaps to
    // consumer code. `createCorridorSet` refuses duplicates, and routing the
    // extras through it rather than merging afterwards is what applies that.
    const deps = { store: {}, onchainStore: {}, service: {}, onchainService: {} } as unknown as FlatCorridorDeps
    expect(() => corridorSetFromDeps(deps, [corridorFor('arkade:BTC->lightning:BTC', 'HIJACK')])).toThrow(
      /duplicate corridor pair/,
    )
  })

  it('keeps quoting where rfq.contractVersions is unset, and is gated once the operator lists versions', async () => {
    const extra = [corridorFor('arkade:BTC->example:BTC', 'EXAMPLE')]
    const quoteWith = (configured: readonly string[] | null) =>
      corridorSetFromDeps({ ...bareDeps, rfqContractVersions: servedContractVersions(configured, extra) }, extra)
        .get('arkade:BTC->example:BTC')!
        .quote({ v: 1, type: 'rfq_request', rfq_id: 'a'.repeat(64) })
    expect((await quoteWith(null)).detail).toBeUndefined()
    expect((await quoteWith(['lightning-send-v2'])).detail).toContain('example-v1')
  })

  it('serves every version an injected corridor builds, not only its baseline', () => {
    const base = corridorFor('arkade:BTC->example:BTC', 'EXAMPLE')
    const multi = { ...base, descriptor: { ...base.descriptor, contractVersions: ['example-v1', 'example-v2'] } }
    const served = servedContractVersions(null, [multi])
    expect([served.has('example-v1'), served.has('example-v2')]).toEqual([true, true])
  })

  it('never serves a withheld version, listed or defaulted', () => {
    const withheld = new Set(['example-v1'])
    const base = corridorFor('arkade:BTC->example:BTC', 'EXAMPLE')
    const injected = { ...base, descriptor: { ...base.descriptor, contractVersions: ['example-v1', 'example-v2'] } }
    for (const served of [
      servedContractVersions(null, [injected], withheld),
      servedContractVersions(['example-v1', 'example-v2'], [], withheld),
    ]) {
      expect([served.has('example-v1'), served.has('example-v2')]).toEqual([false, true])
    }
  })

  it('cannot shadow a built-in env stem either', () => {
    // A duplicate stem darkens a corridor the operator did not name, because
    // `<STEM>_ENABLED=false` would hit both.
    const deps = { store: {}, onchainStore: {}, service: {} } as unknown as FlatCorridorDeps
    const stem = descriptorFor('arkade:BTC->lightning:BTC').envStem
    expect(() => corridorSetFromDeps(deps, [corridorFor('arkade:BTC->other:BTC', stem)])).toThrow(
      /duplicate corridor env stem/,
    )
  })
})

describe('createServices exposes the extension point', () => {
  it('is exported from the entrypoint', () => {
    expect(sdk.createServices).toBeTypeOf('function')
  })

  it('threads opts.corridors into BOTH the quoting set and the readers', () => {
    // Passing it to only one leaves a corridor that quotes but reports no
    // status, or reports status it never served.
    expect(servicesSource).toContain('const extraCorridors = opts?.corridors ?? []')
    expect(servicesSource).toContain('corridorSetFromDeps({ ...shared, assetRfqMarkets: serving }, extraCorridors)')
    expect(servicesSource).toContain('readerSetFromDeps({ ...shared, assetRfqMarkets: readable }, extraCorridors)')
    expect(servicesSource).toContain('servedContractVersions(livePolicy.rfqContractVersions, extraCorridors, withheld)')
  })
})
