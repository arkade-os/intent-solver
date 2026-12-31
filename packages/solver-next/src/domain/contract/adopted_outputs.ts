import { Timestamp } from '../shared/time.js'
import { Txid } from '../shared/txid.js'

/** An output as it stood when it was taken on. */
export interface AdoptedOutput {
  readonly txid: Txid
  readonly vout: number
  readonly value: number
  /** When the batch it sat in expires, where that is known. */
  readonly expiresAt?: Timestamp
}

const OUTPUT = '[^:,]+:\\d+:\\d+(:\\d+)?'
const PACKED = new RegExp(`^${OUTPUT}(,${OUTPUT})*$`)

const unpack = (packed: string): AdoptedOutput => {
  const [txid = '', vout, value, expiresAt] = packed.split(':')
  const output = { txid: Txid.of(txid), vout: Number(vout), value: Number(value) }
  return expiresAt === undefined ? output : { ...output, expiresAt: Timestamp.ofUnixSeconds(Number(expiresAt)) }
}

const pack = ({ txid, vout, value, expiresAt }: AdoptedOutput): string => {
  const packed = `${txid}:${vout}:${value}`
  return expiresAt === undefined ? packed : `${packed}:${expiresAt.toUnixSeconds()}`
}

/** Every output of a lockup taken on at funding, packed into one string: `txid:vout:value[:expiresAt]`, comma-separated. */
// TODO(db): the swap keeps the outputs themselves once a table holds them; the packing goes then.
export class AdoptedOutputs {
  private constructor(readonly outputs: readonly AdoptedOutput[]) {}

  static of(outputs: readonly AdoptedOutput[]): AdoptedOutputs {
    return new AdoptedOutputs(outputs.map((output) => unpack(pack(output))))
  }

  /** Null for a string that names a lockup any other way. */
  static parse(packed: string | null): AdoptedOutputs | null {
    if (packed === null || !PACKED.test(packed)) {
      return null
    }
    return new AdoptedOutputs(packed.split(',').map(unpack))
  }

  get packed(): string {
    return this.outputs.map(pack).join(',')
  }

  get totalSats(): number {
    return this.outputs.reduce((sum, output) => sum + output.value, 0)
  }
}
