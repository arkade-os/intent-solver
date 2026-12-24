import { Reference } from '../../domain/swap/leg.js'
import type { FundedOutput } from '../../ports/arkade.js'

const PACKED = /^[^:,]+:\d+:\d+(,[^:,]+:\d+:\d+)*$/

const unpack = (packed: string): FundedOutput => {
  const [txid = '', vout, value] = packed.split(':')
  return { txid, vout: Number(vout), value: Number(value) }
}

/** Every output of a lockup taken on at funding, carried in one reference: `txid:vout:value`, comma-separated. */
export class AdoptedOutputs {
  private constructor(readonly outputs: readonly FundedOutput[]) {}

  static of(outputs: readonly FundedOutput[]): AdoptedOutputs {
    return new AdoptedOutputs(outputs.map(({ txid, vout, value }) => ({ txid, vout, value })))
  }

  /** Null for a reference that names a lockup any other way. */
  static parse(reference: Reference | null): AdoptedOutputs | null {
    if (reference === null || !PACKED.test(reference)) {
      return null
    }
    return new AdoptedOutputs(reference.split(',').map(unpack))
  }

  get reference(): Reference {
    return Reference.of(this.outputs.map(({ txid, vout, value }) => `${txid}:${vout}:${value}`).join(','))
  }

  get totalSats(): number {
    return this.outputs.reduce((sum, output) => sum + output.value, 0)
  }
}
