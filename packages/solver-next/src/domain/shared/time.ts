import type { Brand } from './brand.js'
import { InvalidValue } from './error.js'

export type UnixSeconds = Brand<number, 'UnixSeconds'>
export type Seconds = Brand<number, 'Seconds'>

export const UnixSeconds = {
  of(value: number): UnixSeconds {
    if (!Number.isSafeInteger(value) || value < 0) throw new InvalidValue(`not a unix timestamp in seconds: ${value}`)
    return value as UnixSeconds
  },
  // Arithmetic on values already made is not checked again.
  after: (instant: UnixSeconds, ...durations: Seconds[]): UnixSeconds =>
    durations.reduce<number>((at, duration) => at + duration, instant) as UnixSeconds,
  before: (instant: UnixSeconds, ...durations: Seconds[]): UnixSeconds =>
    durations.reduce<number>((at, duration) => at - duration, instant) as UnixSeconds,
  earliest: (...instants: UnixSeconds[]): UnixSeconds => Math.min(...instants) as UnixSeconds,
}

export const Seconds = {
  of(value: number): Seconds {
    if (!Number.isSafeInteger(value) || value < 0) throw new InvalidValue(`not a duration in seconds: ${value}`)
    return value as Seconds
  },
}
