import { json } from '@arkade-os/solver-core/util/poll.js'

export interface ShadowCounts {
  compared: number
  same: number
  different: number
  skipped: number
  failed: number
  /** Where the new model differs on purpose. Counted, never logged. */
  onPurpose: number
}

interface Row {
  readonly id: string
  readonly state: string
}

interface Said {
  readonly kind: string
  readonly reason?: string | null
}

const SUMMARY_EVERY = 500
const DIFFS_REMEMBERED = 10_000
const MAX_ALERTS = 50

type Say = (line: string) => void

/**
 * Counts what a shadow compared, under `name`. Where the new model differed or threw goes to `log` and, once
 * for each row and state, to `alert`.
 */
export const shadowReport = (name: string, log: Say, alert: Say) => {
  const counts: ShadowCounts = { compared: 0, same: 0, different: 0, skipped: 0, failed: 0, onPurpose: 0 }
  const logged = new Set<string>()
  const onPurposeBy: Record<string, number> = {}
  let alerts = 0

  // The alarms of live swaps share the queue behind `alert`, so a shadow may not fill it.
  const alerted = (line: string): void => {
    if (alerts > MAX_ALERTS) {
      return
    }
    alerts += 1
    alert(alerts > MAX_ALERTS ? `${name}: over ${MAX_ALERTS} differences, the rest are in the log only` : line)
  }

  const counted = (outcome: keyof ShadowCounts): void => {
    counts[outcome] += 1
    if ((counts.compared + counts.skipped + counts.failed + counts.onPurpose) % SUMMARY_EVERY === 0)
      log(`${name} ${json(Object.keys(onPurposeBy).length > 0 ? { ...counts, onPurposeBy } : counts)}`)
  }

  return {
    counts: (): ShadowCounts => ({ ...counts }),
    skipped: (): void => counted('skipped'),
    /** How often each named difference was met. Empty where a shadow does not name them. */
    onPurposeBy: (): Record<string, number> => ({ ...onPurposeBy }),
    onPurpose: (difference?: string): void => {
      if (difference !== undefined) onPurposeBy[difference] = (onPurposeBy[difference] ?? 0) + 1
      counted('onPurpose')
    },

    /** `note` is logged with a difference and is not compared. */
    compared(row: Row, old: Said, next: Said, note?: string | null): void {
      const oldReason = old.reason ?? undefined
      const nextReason = next.reason ?? undefined
      if (old.kind === next.kind && oldReason === nextReason) {
        counts.same += 1
        return counted('compared')
      }
      counts.different += 1
      // A row that keeps differing the same way is logged once, not on every tick.
      const difference = `${row.id} ${row.state} ${old.kind} ${next.kind}`
      if (logged.has(difference)) return counted('compared')
      if (logged.size >= DIFFS_REMEMBERED) logged.clear()
      logged.add(difference)
      const line = `${name}_diff ${json({
        swapId: row.id,
        state: row.state,
        old: old.kind,
        next: next.kind,
        ...(oldReason === undefined ? {} : { oldReason }),
        ...(nextReason === undefined ? {} : { nextReason }),
        ...(note ? { note } : {}),
      })}`
      log(line)
      alerted(line)
      counted('compared')
    },

    failed(row: Row, error: unknown): void {
      const message = error instanceof Error ? error.message : String(error)
      const line = `${name}_failed ${json({ swapId: row.id, state: row.state, error: message })}`
      log(line)
      const failure = `${row.id} ${row.state} failed`
      if (!logged.has(failure)) {
        logged.add(failure)
        alerted(line)
      }
      counted('failed')
    },
  }
}
