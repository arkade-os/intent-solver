import type { Brand } from './brand.js'
import { InvalidValue } from './error.js'

export type UnixSeconds = Brand<number, 'UnixSeconds'>

export const UnixSeconds = {
  of(value: number): UnixSeconds {
    if (!Number.isSafeInteger(value) || value < 0) throw new InvalidValue(`not a unix timestamp in seconds: ${value}`)
    return value as UnixSeconds
  },
}

export type Seconds = Brand<number, 'Seconds'>

export const Seconds = {
  of(value: number): Seconds {
    if (!Number.isSafeInteger(value) || value < 0) throw new InvalidValue(`not a duration in seconds: ${value}`)
    return value as Seconds
  },
}
