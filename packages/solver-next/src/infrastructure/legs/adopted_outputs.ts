import { Reference } from '../../domain/swap/leg.js'
import type { ClientLockupOutput } from '../../ports/arkade.js'

/** An output as it stood when it was taken on, with the expiry of the batch it sat in where one is known. */
export type AdoptedOutput = Pick<ClientLockupOutput, 'txid' | 'vout' | 'value' | 'expiresAt'>

const OUTPUT = '[^:,]+:\\d+:\\d+(:\\d+)?'
const PACKED = new RegExp(`^${OUTPUT}(,${OUTPUT})*$`)

const unpack = (packed: string): AdoptedOutput => {
  const [txid = '', vout, value, expiresAt] = packed.split(':')
  const output = { txid, vout: Number(vout), value: Number(value) }
  return expiresAt === undefined ? output : { ...output, expiresAt: Number(expiresAt) }
}

const pack = ({ txid, vout, value, expiresAt }: AdoptedOutput): string => {
  const packed = `${txid}:${vout}:${value}`
  return expiresAt === undefined ? packed : `${packed}:${expiresAt}`
}

/** Every output of a lockup taken on at funding, carried in one reference: `txid:vout:value[:expiresAt]`, comma-separated. */
export class AdoptedOutputs {
  private constructor(readonly outputs: readonly AdoptedOutput[]) {}

  static of(outputs: readonly AdoptedOutput[]): AdoptedOutputs {
    return new AdoptedOutputs(outputs.map((output) => unpack(pack(output))))
  }

  /** Null for a reference that names a lockup any other way. */
  static parse(reference: Reference | null): AdoptedOutputs | null {
    if (reference === null || !PACKED.test(reference)) {
      return null
    }
    return new AdoptedOutputs(reference.split(',').map(unpack))
  }

  get reference(): Reference {
    return Reference.of(this.outputs.map(pack).join(','))
  }

  get totalSats(): number {
    return this.outputs.reduce((sum, output) => sum + output.value, 0)
  }
}
