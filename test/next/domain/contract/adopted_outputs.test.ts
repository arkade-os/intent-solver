import { describe, expect, it } from 'vitest'
import { AdoptedOutputs } from '@arkade-os/solver-next/domain/contract/adopted_outputs.js'
import { ref, t } from '../support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'

const A = { txid: Txid.of('a'), vout: 0, value: 6_000, expiresAt: t(1_800_000_000) }
const B = { txid: Txid.of('b'), vout: 1, value: 4_000 }

describe('the outputs of a lockup, carried in one reference', () => {
  it('keeps the batch expiry of each output that has one, and nothing else an output carries', () => {
    const adopted = AdoptedOutputs.of([{ ...A, assets: [{}] } as typeof A, B])
    expect([adopted.packed, adopted.totalSats]).toEqual(['a:0:6000:1800000000,b:1:4000', 10_000])
    expect(AdoptedOutputs.parse(adopted.packed)?.outputs).toEqual([A, B])
  })

  it('reads no outputs from a reference that names a lockup by its first outpoint alone', () => {
    expect([AdoptedOutputs.parse(ref('a:0')), AdoptedOutputs.parse(null)]).toEqual([null, null])
  })
})
