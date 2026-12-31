import { InvalidDuration, InvalidTimestamp } from './error.js'

const isValidSeconds = (value: number): boolean => Number.isSafeInteger(value) && value >= 0

/** A length of time, in whole seconds. Never negative. */
export class Duration {
  static readonly ZERO = new Duration(0)

  private constructor(private readonly value: number) {}

  static seconds(value: number): Duration {
    if (!isValidSeconds(value)) {
      throw new InvalidDuration(value)
    }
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

  plus(other: Duration): Duration {
    return Duration.seconds(this.value + other.value)
  }

  minus(other: Duration): Duration {
    return Duration.seconds(this.value - other.value)
  }

  times(factor: number): Duration {
    return Duration.seconds(this.value * factor)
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
    if (!isValidSeconds(value)) {
      throw new InvalidTimestamp(value)
    }
    return new Timestamp(value)
  }

  static ofUnixSecondsOrNull(value: number | null): Timestamp | null {
    return value === null ? null : Timestamp.ofUnixSeconds(value)
  }

  /** A figure from outside: a fraction is cut off, and null where it names no moment. */
  static ofUntrustedSeconds(value: number | null): Timestamp | null {
    const whole = value === null ? null : Math.floor(value)
    return whole !== null && isValidSeconds(whole) ? new Timestamp(whole) : null
  }

  static earliest(...moments: Timestamp[]): Timestamp {
    return new Timestamp(Math.min(...moments.map((moment) => moment.value)))
  }

  plus(duration: Duration): Timestamp {
    return Timestamp.ofUnixSeconds(this.value + duration.toSeconds())
  }

  minus(duration: Duration): Timestamp {
    return Timestamp.ofUnixSeconds(this.value - duration.toSeconds())
  }

  since(earlier: Timestamp): Duration {
    return Duration.seconds(this.value - earlier.value)
  }

  until(later: Timestamp): Duration {
    return later.since(this)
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

  isAtOrBefore(other: Timestamp): boolean {
    return this.value <= other.value
  }

  equals(other: Timestamp): boolean {
    return this.value === other.value
  }

  toUnixSeconds(): number {
    return this.value
  }
}
