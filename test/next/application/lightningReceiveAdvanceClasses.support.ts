import { Leans, bounded, type DifferenceClass, type Parting, type Tick } from './advanceDifference.support.js'
import { BOUNDS } from './lightningReceiveAdvanceBounds.support.js'

const INJECTED = /^(ark|ln|coupled)\.\w+ failed$|^finalize refused$/
const NOT_FUNDED = /the lockup was not funded$/
const PENDING_REFUND = 'pending-refund-txid'
const SETTLE_HALTS = /^settle failing past E: |^claimed state with no htlcExpiresAt recorded$/
const OUTPUT_GONE = 'funded output gone during refunding with no matching claim found; needs review'
const SETTLE = 'ln.settleHold'
const CANCEL = 'ln.cancelHold'
const BEFORE_FUNDING = ['quoted', 'armed']
const RECOURSE = /^ — (no )?server-independent recourse/

const isInjected = (threw: string | null): boolean => threw !== null && INJECTED.test(threw)
const sameRow = ({ today, model }: Parting): boolean => JSON.stringify(today.row) === JSON.stringify(model.row)
const sameCalls = ({ today, model }: Parting): boolean => today.calls.join() === model.calls.join()
const made = (tick: Tick, ...calls: string[]): boolean => tick.calls.join() === calls.join()
const quiet = ({ today, model }: Parting): boolean => today.threw === null && model.threw === null

/** Every way the model parts from production on a Lightning receive. The first that explains a tick names it. */
const REFUSED_HOLDING_PREIMAGE = 'refused, and the preimage of the payment is known; needs review'
const CLAIMED_NO_PREIMAGE = 'claimed state with no preimage'
const HOLD_COLLECTED_NO_PREIMAGE = 'the from leg was collected and no preimage is known'
const CLASSES: readonly DifferenceClass[] = [
  {
    name: 'a row put back before its funding by hand, and a stray output at its lockup: the one on record stays the funding',
    leans: Leans.Bolder,
    isInRegister: true,
    explains: ({ today, model }) =>
      BEFORE_FUNDING.includes(String(today.loaded.state)) &&
      today.loaded.arkadeLockupTxid !== null &&
      today.row.arkadeLockupTxid !== today.loaded.arkadeLockupTxid &&
      model.row.arkadeLockupTxid === model.loaded.arkadeLockupTxid,
  },
  {
    name: 'an invoice that expired unpaid: cancelled only while the node calls it pending',
    leans: Leans.Safer,
    isInRegister: true,
    explains: (parting) =>
      sameRow(parting) &&
      quiet(parting) &&
      made(parting.today, CANCEL) &&
      made(parting.model) &&
      parting.today.row.state === 'refused',
  },
  {
    name: 'a funding the wallet did not submit: the lease is given back and the pass throws, in other words',
    leans: Leans.Same,
    isInRegister: true,
    explains: (parting) =>
      sameRow(parting) &&
      sameCalls(parting) &&
      parting.today.threw !== null &&
      NOT_FUNDED.test(parting.model.threw ?? ''),
  },
  {
    name: 'a hold that already reads settled: recorded settled without settling it again',
    leans: Leans.Same,
    isInRegister: true,
    explains: ({ today, model }) =>
      ['settled', 'claimed'].includes(String(today.row.state)) &&
      model.row.state === 'settled' &&
      made(today, SETTLE) &&
      made(model),
  },
  {
    name: 'a settle whose answer was lost: read off the node at once, where production reads on its second try',
    leans: Leans.Same,
    isInRegister: true,
    explains: ({ today, model }) =>
      today.row.state === 'claimed' &&
      model.row.state === 'settled' &&
      made(today, SETTLE) &&
      made(model, SETTLE) &&
      today.threw !== null &&
      model.threw === null,
  },
  {
    name: 'a hold the node calls settled after a settle that failed: recorded settled, where production halts',
    leans: Leans.Bolder,
    isInRegister: true,
    explains: ({ today, model }) =>
      today.row.state === 'stuck' &&
      SETTLE_HALTS.test(String(today.row.failureReason)) &&
      model.row.state === 'settled',
  },
  {
    name: 'a refund failing past the deadline is left to a person without the words on the recourse',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) => {
      const [said, kept] = [String(parting.today.row.failureReason), String(parting.model.row.failureReason)]
      return sameCalls(parting) && said.startsWith(kept) && RECOURSE.test(said.slice(kept.length))
    },
  },
  {
    name: 'the same read fails on both sides: production has already written the step it came after',
    leans: Leans.Same,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.threw === model.threw && isInjected(today.threw) && made(today) && made(model),
  },
  {
    name: 'our output is neither spent nor spendable: a refund the server finished cannot have spent it',
    leans: Leans.Safer,
    isInRegister: true,
    explains: ({ today, model }) =>
      today.row.state === 'refunded' &&
      today.row.refundArkTxid === PENDING_REFUND &&
      (model.row.state === 'refunding' || model.row.failureReason === OUTPUT_GONE) &&
      made(today) &&
      made(model),
  },
  {
    name: 'a read failed on one side only: that side keeps what it wrote before the read',
    leans: Leans.Same,
    isInRegister: false,
    explains: ({ today, model }) => today.threw !== model.threw && (isInjected(today.threw) || isInjected(model.threw)),
  },
  {
    name: 'a row with the preimage put back before its funding by hand: refused as today, then left to a person',
    leans: Leans.Safer,
    isInRegister: true,
    explains: ({ today, model }) =>
      today.loaded.preimage !== null &&
      today.row.state === 'refused' &&
      model.row.state === 'stuck' &&
      model.row.failureReason === REFUSED_HOLDING_PREIMAGE,
  },
  {
    name: 'a claimed row whose preimage a hand took off, on a hold that reads settled: halted in words that name the hold',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      parting.today.loaded.state === 'claimed' &&
      parting.today.loaded.preimage === null &&
      parting.today.loaded.settleAttemptedAt !== null &&
      parting.today.row.state === 'stuck' &&
      parting.model.row.state === 'stuck' &&
      parting.today.row.failureReason === CLAIMED_NO_PREIMAGE &&
      parting.model.row.failureReason === HOLD_COLLECTED_NO_PREIMAGE &&
      quiet(parting) &&
      made(parting.today) &&
      made(parting.model),
  },
  {
    name: 'a row put back before its funding by hand that still names its lockup: the one on record stays the funding',
    leans: Leans.Bolder,
    isInRegister: true,
    explains: ({ today }) =>
      BEFORE_FUNDING.includes(String(today.loaded.state)) && today.loaded.arkadeLockupTxid !== null,
  },
]

export const KNOWN = bounded(CLASSES, BOUNDS)
