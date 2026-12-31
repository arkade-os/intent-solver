import { Duration } from '../shared/time.js'
import { assertUnreachable } from '../shared/unreachable.js'

/** A relative timelock counts seconds in steps of this many, and holds at most `MAX_STEPS` of them. */
const STEP_SECONDS = 512
const MAX_STEPS = 0xffff

const AskedKind = { Usable: 'usable', Unusable: 'unusable' } as const

type Asked =
  { readonly kind: typeof AskedKind.Usable; readonly delay: Duration } | { readonly kind: typeof AskedKind.Unusable }

/** How long the operator makes an output on Bitcoin wait before one party alone can spend it, as it asks today. */
export class BoardingExitDelay {
  private constructor(private readonly asked: Asked) {}

  /** Unusable where no relative timelock can hold `seconds`. */
  static ofSeconds(seconds: number): BoardingExitDelay {
    const isWholeSteps = Number.isInteger(seconds) && seconds > 0 && seconds % STEP_SECONDS === 0
    return isWholeSteps && seconds <= STEP_SECONDS * MAX_STEPS
      ? new BoardingExitDelay({ kind: AskedKind.Usable, delay: Duration.seconds(seconds) })
      : BoardingExitDelay.unusable()
  }

  /** The operator gave none, or one that cannot be used: no delay meets it. */
  static unusable(): BoardingExitDelay {
    return new BoardingExitDelay({ kind: AskedKind.Unusable })
  }

  isMetBy(delay: Duration): boolean {
    const { asked } = this
    switch (asked.kind) {
      case AskedKind.Usable:
        return delay.isAtLeast(asked.delay)
      case AskedKind.Unusable:
        return false
      default:
        return assertUnreachable(asked)
    }
  }
}
