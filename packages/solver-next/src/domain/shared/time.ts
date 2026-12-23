import { InvalidValue } from './error.js'

const isWholeAndNotNegative = (value: number): boolean => Number.isSafeInteger(value) && value >= 0

/** A length of time, in whole seconds. */
export class Duration {
  static readonly ZERO = new Duration(0)

  private constructor(private readonly value: number) {}

  static seconds(value: number): Duration {
    if (!isWholeAndNotNegative(value)) throw new InvalidValue(`not a duration in seconds: ${value}`)
    return new Duration(value)
  }

  static minutes(value: number): Duration {
    return Duration.seconds(value * 60)
  }

  static hours(value: number): Duration {
    return Duration.seconds(value * 3_600)
  }

  static days(value: number): Duration {
    return Duration.seconds(value * 86_400)
  }

  /** A row's or a port's number taken as it is. Arithmetic results are not checked either. */
  static unchecked(value: number): Duration {
    return new Duration(value)
  }

  plus(other: Duration): Duration {
    return new Duration(this.value + other.value)
  }

  minus(other: Duration): Duration {
    return new Duration(this.value - other.value)
  }

  times(factor: number): Duration {
    return new Duration(this.value * factor)
  }

  isLongerThan(other: Duration): boolean {
    return this.value > other.value
  }

  isShorterThan(other: Duration): boolean {
    return this.value < other.value
  }

  isAtLeast(other: Duration): boolean {
    return this.value >= other.value
  }

  isAtMost(other: Duration): boolean {
    return this.value <= other.value
  }

  equals(other: Duration): boolean {
    return this.value === other.value
  }

  toSeconds(): number {
    return this.value
  }
}

/** A moment, in whole seconds since the Unix epoch. */
export class Timestamp {
  private constructor(private readonly value: number) {}

  static ofUnixSeconds(value: number): Timestamp {
    if (!isWholeAndNotNegative(value)) throw new InvalidValue(`not a unix timestamp in seconds: ${value}`)
    return new Timestamp(value)
  }

  /** A row's or a port's number taken as it is. Arithmetic results are not checked either. */
  static unchecked(value: number): Timestamp {
    return new Timestamp(value)
  }

  static earliest(...moments: Timestamp[]): Timestamp {
    return new Timestamp(Math.min(...moments.map((moment) => moment.value)))
  }

  /** Throws where an unchecked number or arithmetic left something that is no timestamp. */
  validated(): Timestamp {
    return Timestamp.ofUnixSeconds(this.value)
  }

  plus(duration: Duration): Timestamp {
    return new Timestamp(this.value + duration.toSeconds())
  }

  minus(duration: Duration): Timestamp {
    return new Timestamp(this.value - duration.toSeconds())
  }

  since(earlier: Timestamp): Duration {
    return Duration.unchecked(this.value - earlier.value)
  }

  isBefore(other: Timestamp): boolean {
    return this.value < other.value
  }

  isAfter(other: Timestamp): boolean {
    return this.value > other.value
  }

  isAtOrAfter(other: Timestamp): boolean {
    return this.value >= other.value
  }

  equals(other: Timestamp): boolean {
    return this.value === other.value
  }

  toUnixSeconds(): number {
    return this.value
  }
}
