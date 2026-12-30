import type { ValueOf } from '../../domain/shared/brand.js'
import { PayoutExceedsDeposit } from '../../domain/swap/error.js'

export type Column = string | number | null

export const numberOrNull = (value: Column | undefined): number | null =>
  value === null || value === undefined ? null : Number(value)

export const textOrNull = (value: Column | undefined): string | null =>
  value === null || value === undefined ? null : String(value)

type Words = Record<string, string>

export const isOneOf = <T extends Words>(words: T, value: Column | undefined): value is ValueOf<T> =>
  (Object.values(words) as readonly unknown[]).includes(value)

/** A state no code of ours wrote is read as the halted one, in words that name it, so every row loads. */
export const stateAndReason = <T extends Words>(
  states: T,
  halted: ValueOf<T>,
  row: { readonly state?: Column; readonly failure_reason?: Column },
): { readonly state: ValueOf<T>; readonly failureReason: string | null } => {
  if (isOneOf(states, row.state)) {
    return { state: row.state, failureReason: textOrNull(row.failure_reason) }
  }
  return { state: halted, failureReason: `unknown row state: ${String(row.state)}` }
}

/** Null stays null. A word no code of ours wrote is read as the one that takes more care. */
export const wordOrCareful = <T extends Words>(
  words: T,
  careful: ValueOf<T>,
  value: Column | undefined,
): ValueOf<T> | null => {
  if (value === null || value === undefined) {
    return null
  }
  return isOneOf(words, value) ? value : careful
}

export const feeSats = (depositSats: number, payoutSats: number): number => {
  if (payoutSats > depositSats) {
    throw new PayoutExceedsDeposit(depositSats, payoutSats)
  }
  return depositSats - payoutSats
}
