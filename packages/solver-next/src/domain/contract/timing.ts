import { Duration } from '../shared/time.js'

export const BLOCK_TIME = Duration.minutes(10)
export const MIN_INVOICE_LIFE = Duration.minutes(2)

export const blocksToDuration = (blocks: number): Duration => BLOCK_TIME.times(blocks)

export const durationToBlocks = (duration: Duration): number =>
  Math.floor(duration.toSeconds() / BLOCK_TIME.toSeconds())

export const durationToBlocksRoundedUp = (duration: Duration): number =>
  Math.ceil(duration.toSeconds() / BLOCK_TIME.toSeconds())
