import { Duration } from '../shared/time.js'

export const BLOCK_TIME = Duration.minutes(10)
export const MIN_INVOICE_LIFE = Duration.minutes(2)
/** `ORPHANED_REGISTRATION_SECONDS` of the send orchestrator: long enough to rule out a node catching up. */
export const MAX_ORPHANED_REGISTRATION = Duration.minutes(60)

export const blocksToDuration = (blocks: number): Duration => BLOCK_TIME.times(blocks)

export const durationToBlocks = (duration: Duration): number =>
  Math.floor(duration.toSeconds() / BLOCK_TIME.toSeconds())
