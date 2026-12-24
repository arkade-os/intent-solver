import { describe, expect, it } from 'vitest'
import { AdoptedOutputs } from '@arkade-os/solver-next/infrastructure/legs/adopted_outputs.js'
import { ref } from '../../domain/support.js'

const A = { txid: 'a', vout: 0, value: 6_000, expiresAt: 1_800_000_000 }
const B = { txid: 'b', vout: 1, value: 4_000 }

describe('the outputs of a lockup, carried in one reference', () => {
  it('keeps the batch expiry of each output that has one, and nothing else an output carries', () => {
    const adopted = AdoptedOutputs.of([{ ...A, assets: [{}] } as typeof A, B])
    expect([adopted.reference, adopted.totalSats]).toEqual(['a:0:6000:1800000000,b:1:4000', 10_000])
    expect(AdoptedOutputs.parse(adopted.reference)?.outputs).toEqual([A, B])
  })

  it('reads no outputs from a reference that names a lockup by its first outpoint alone', () => {
    expect([AdoptedOutputs.parse(ref('a:0')), AdoptedOutputs.parse(null)]).toEqual([null, null])
  })
})
