import { InvalidFeeRate } from './error.js'

/** What a Bitcoin transaction pays for its size, in sats per vbyte. It need not be whole. */
export class FeeRate {
  /** The least a node relays. */
  static readonly MIN_RELAY = new FeeRate(1)

  private constructor(private readonly value: number) {}

  static satsPerVbyte(value: number): FeeRate {
    if (!Number.isFinite(value) || value < 0) {
      throw new InvalidFeeRate(value)
    }
    return new FeeRate(value)
  }

  static highest(...rates: FeeRate[]): FeeRate {
    return new FeeRate(Math.max(...rates.map((rate) => rate.value)))
  }

  rounded(): FeeRate {
    return new FeeRate(Math.round(this.value))
  }

  /** The rate `progress` of the way to `target`, from 0 to 1, by equal factors and not equal steps. */
  climbTo(target: FeeRate, progress: number): FeeRate {
    return new FeeRate(this.value * (target.value / this.value) ** progress)
  }

  isAtMost(other: FeeRate): boolean {
    return this.value <= other.value
  }

  feeSats(vsize: number): number {
    return Math.ceil(vsize * this.value)
  }

  toSatsPerVbyte(): number {
    return this.value
  }
}
