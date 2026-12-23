import { Seconds } from '../../domain/shared/time.js'

const MINUTE = 60

export const SECONDS_PER_BLOCK = Seconds.of(10 * MINUTE)
export const SHORTEST_INVOICE_LIFE_LEFT = Seconds.of(2 * MINUTE)
