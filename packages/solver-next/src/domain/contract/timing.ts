import { Duration } from '../shared/time.js'

export const BLOCK_TIME = Duration.minutes(10)
export const SHORTEST_INVOICE_LIFE_LEFT = Duration.minutes(2)

export const blocksToDuration = (blocks: number): Duration => BLOCK_TIME.times(blocks)

export const durationToBlocks = (duration: Duration): number =>
  Math.floor(duration.toSeconds() / BLOCK_TIME.toSeconds())
