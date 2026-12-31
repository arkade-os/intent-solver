import {
  CLAIM_SENT_AGAIN_SAME_TICK,
  KEPT_OUT_CLAIMED_AGAIN,
  KEPT_OUT_HALTS_AT_DEADLINE,
  LEFT_OUT_WAITED_FOR,
  Leans,
  bounded,
  type DifferenceClass,
  type Parting,
} from './advanceDifference.support.js'
import { BOUNDS } from './onchainSendAdvanceBounds.support.js'
import type { OnchainTick } from './onchainSendAdvance.support.js'

/** The model's word for a reason, and how production words the same one. */
const WORDS: readonly [model: string, today: RegExp][] = [
  ['lockup arrived after the funding deadline', /^lockup timeout with partial \d+ sats$/],
  ['no_funding_outpoint', /^(awaiting_claim|refunding_onchain) state with no funding txid\/vout$/],
  ['lockup_expires_too_soon', /^lockup expires at \d+, before \d+ /],
  ['claim_window_too_short', /^refused to fund: -?\d+s to htlc_locktime \d+ is inside /],
  ['deposit_not_locked', /^lockup holds \d+ of \d+ sats at funding: unrolled, swept or spent$/],
  ['refunded_offchain', /^onchain HTLC refunded through a batch registration: /],
]
const UNADOPTED = 'refused to pay: lockup_insufficient'
const INJECTED = /^(\w+ failed|indexer down|finalize refused)$/
const REFUSED = 'refused'
const STUCK = 'stuck'
const FUNDING = 'funding_onchain'
const FUNDED_OR_FUNDING = ['funded', FUNDING]
const GATES = ['claim_window_too_short', UNADOPTED, 'deposit_not_locked', 'refused to fund: refund window closing']
const REFUND_RULES = [
  'refused to fund: refund window closing',
  'refused to fund: the lockup ends too soon after the HTLC refund opens',
]
const RECOURSE = /^ — (no )?server-independent recourse/
const NEVER_SEEN = 'was never seen on chain'
const REFUNDING = 'refunding_onchain'
const BEFORE_FUNDING = ['quoted', 'funded']
const NO_SPEND_PROVABLE = /lockup holds \d+ < (amount )?\d+ while claiming but no spend is provable/

type Row = Parting['today']['row']
const differing = ({ today, model }: Parting): string[] =>
  Object.keys(today.row).filter((name) => today.row[name] !== model.row[name])
const differsOnlyIn = (parting: Parting, ...names: string[]): boolean => {
  const found = differing(parting)
  return found.length > 0 && found.every((name) => names.includes(name))
}
const verbs = (calls: readonly string[]): string => calls.map((call) => call.replace(/\(.*/, '')).join(' ')
const callsAlike = ({ today, model }: Parting): boolean => verbs(today.calls) === verbs(model.calls)
const actsAlike = (parting: Parting): boolean => callsAlike(parting) && parting.today.threw === parting.model.threw
const reasonOf = (row: Row): string => String(row.failureReason ?? '')
const makes = (calls: readonly string[], verb: string): boolean => calls.some((call) => call.startsWith(verb))
const isSameInOtherWords = ({ today, model }: Parting): boolean =>
  WORDS.some(([ours, theirs]) => reasonOf(model.row) === ours && theirs.test(reasonOf(today.row)))
const namesFunding = (row: Row): boolean => row.fundingTxid !== null || row.fundingTx !== null
const UNRECORDED_FILL = /deposit not handed back: the rail shows a fill the swap has no record of$/
const LEASE_HELD = /another pass is signing its funding$/
const isQuiet = (tick: Parting['today']): boolean => tick.calls.length === 0 && tick.threw === null
const isUntouched = (tick: Parting['today']): boolean =>
  tick.calls.length === 0 && tick.threw === null && JSON.stringify(tick.row) === JSON.stringify(tick.loaded)
// The approval starts given, and each `approve` event turns it over.
const isHeld = ({ events, index }: Parting): boolean =>
  events.filter((event) => event.startsWith('approve@') && Number(event.split('@')[1]) <= index).length % 2 === 1
const hasBatchExpiry = (row: Row): boolean => String(row.lockupOutpoints ?? '').includes('"expiresAt"')
const wasLockupFundedAgain = ({ events, index }: Parting): boolean =>
  events.some((event) => event.startsWith('fundLockup@') && Number(event.split('@')[1]) <= index)
// Production funds from a row the model refuses over the lockup, sending nothing. A fault may stop it as it starts.
const isRefusedAtFunding = ({ today, model }: Parting): boolean =>
  today.loaded.state === 'funded' &&
  today.loaded.onchainLockupValue !== null &&
  (makes(today.calls, 'chain.signFunding') ||
    makes(today.calls, 'chain.broadcastFunding') ||
    (today.row.state === FUNDING && INJECTED.test(today.threw ?? ''))) &&
  model.row.state === REFUSED &&
  REFUND_RULES.includes(reasonOf(model.row)) &&
  !makes(model.calls, 'chain.')
const isReasonAlike = (parting: Parting): boolean =>
  reasonOf(parting.today.row) === reasonOf(parting.model.row) ||
  isSameInOtherWords(parting) ||
  (GATES.includes(reasonOf(parting.model.row)) && !makes(parting.today.calls, 'chain.'))
const BOARDING_DELAY_NOT_MET = 'refused to fund: Bitcoin HTLC does not meet the current boarding exit delay'
const LOCKUP_TAKEN = 'lockup already assigned to another swap'
const wasRefundedByAnyone = ({ events, index }: Parting): boolean =>
  events.some((event) => event.startsWith('refundByAnyone@') && Number(event.split('@')[1]) <= index)
const CLAIMED_AFTER_REFUND =
  'the onchain HTLC this row refunded now reads as claimed: the lockup is kept, to be claimed with the preimage on the row'
const REFUNDED = 'refunded'
const AWAITING_CLAIM = 'awaiting_claim'
// The last: a node made to call every transaction known is not sent the funding it was just asked about.
const FUNDING_GOES_ON = ['chain.broadcastFunding', 'chain.signFunding chain.broadcastFunding', 'chain.signFunding']
const LOCKUP_UNREADABLE = 'indexer down'
const CLOCK_REFUSAL = /^refused to fund: (refund window closing$|-?\d+s to htlc_locktime \d+ is inside )/
// A run names a long value by when it first met it. Named by where the tick first shows it, both sides use one name.
const inOwnNames = <T extends Parting['today']>(tick: T): T => {
  const names = new Map<string, string>()
  const { loaded, calls, row } = tick
  const renamed = JSON.stringify({ loaded, calls, row }).replace(/\bH\d+\b/g, (name) => {
    names.set(name, names.get(name) ?? `H${names.size}`)
    return names.get(name)!
  })
  return { ...tick, ...JSON.parse(renamed) }
}
const named = (parting: Parting): Parting => ({
  ...parting,
  today: inOwnNames(parting.today),
  model: inOwnNames(parting.model),
})
const LOCKUP_RETURN = ['refundArkTxid', 'refundOutcome']
// What the row and the calls of a tick do not show: read by the harness when the tick began.
const factsOf = (tick: Parting['today']): OnchainTick => tick as OnchainTick
// Neither side writes a second return under the transaction id the row already has: then only the call tells them apart.
const differsInLockupReturn = (parting: Parting, returning: Parting['today']): boolean =>
  differing(parting).every((column) => LOCKUP_RETURN.includes(column)) &&
  (differing(parting).length > 0 || verbs(returning.calls) === 'ark.refund')
const refundsBefore = (row: Row): string[] => String(row.onchainRefundPriorTxids).split(' ').filter(Boolean)
// Production's list ends with the refund anyone sent, and is the model's otherwise.
const keepsOneMoreRefund = ({ today, model }: Parting): boolean => {
  const kept = refundsBefore(today.row)
  const known = [today.loaded.onchainRefundTxid, ...refundsBefore(today.loaded)]
  return kept.slice(0, -1).join() === refundsBefore(model.row).join() && !known.includes(kept.at(-1) ?? null)
}
const namesRefund = (row: Row): boolean => row.onchainRefundTxid !== null || row.onchainRefundPriorTxids !== ''
const SHORT_UNPROVEN = /^lockup holds \d+ < amount \d+ while claiming; no claim txid recorded; needs review$/
const UNROLLED = /^lockup output\(s\) .* unrolled to Bitcoin; /
const isInjected = (threw: string | null): boolean => threw !== null && INJECTED.test(threw)
const onlyMakes = (calls: readonly string[], verb: string): boolean => calls.every((call) => call.startsWith(verb))
const keeps = (tick: Parting['today'], ...columns: string[]): boolean =>
  columns.every((column) => tick.row[column] === tick.loaded[column])
const isUnchanged = (tick: Parting['today']): boolean => JSON.stringify(tick.row) === JSON.stringify(tick.loaded)
const verbOf = (call: string | undefined): string => (call ?? '').replace(/\(.*/, '')
const WAYS = [
  ['quoted', 'funded', FUNDING, AWAITING_CLAIM, REFUNDING, REFUNDED],
  ['quoted', 'funded', REFUSED],
  [AWAITING_CLAIM, 'claiming', STUCK],
]
const isOnTheWay = (stopped: Row, loaded: Row, other: Row): boolean =>
  WAYS.some((way) => {
    const [from, at, to] = [loaded, stopped, other].map((row) => way.indexOf(String(row.state)))
    return from! >= 0 && from! <= at! && at! <= to!
  })
// The side a fault stopped made the first of the other side's calls and wrote nothing the other did not.
const stoppedShort = (parting: Parting, stopped: Parting['today'], other: Parting['today']): boolean =>
  isInjected(stopped.threw) &&
  stopped.calls.every((call, at) => verbOf(call) === verbOf(other.calls[at])) &&
  Object.keys(stopped.row).every(
    (column) =>
      [stopped.loaded[column], other.row[column]].includes(stopped.row[column]!) ||
      (column === 'state' && isOnTheWay(stopped.row, stopped.loaded, other.row)) ||
      (column === 'failureReason' && isSameInOtherWords(parting)),
  )
const SENT_UNWITNESSED = ['ark.refund', 'chain.broadcastRefund']
const NOT_OF_A_FUNDED_ROW = ['chain.signFunding', 'chain.broadcastFunding', 'ark.refund']
const FUNDING_AND_LOCKUP_RETURN = ['fundingTx', 'fundStartedAt', ...LOCKUP_RETURN]
// To production a refused row is over: its sweep hands the lockup back, or does nothing.
const isOverToday = ({ today }: Parting): boolean =>
  today.loaded.state === REFUSED && today.row.state === REFUSED && onlyMakes(today.calls, 'ark.refund')
const REFUND_SENT = ['onchainRefundTxid', 'onchainRefundPriorTxids', 'onchainRefundFeeRate', 'onchainRefundBroadcastAt']
const HALTS_OF_A_FUNDED_ROW = [
  'onchain HTLC spent by something other than a matching claim',
  'refused state with no funding txid/vout',
  'refunded_offchain',
]
// What a running swap does about its HTLC, and nothing else: no funding signed or sent, no lockup handed back.
const isReadAsRunning = (model: Parting['model']): boolean => {
  const state = String(model.row.state)
  // The payout leg saves a refund before it sends it: a send that fails leaves that on the row, and the state as it was.
  const isStoppedAsItSent =
    state === REFUSED &&
    isInjected(model.threw) &&
    namesRefund(model.loaded) &&
    keeps(model, ...Object.keys(model.row).filter((column) => !REFUND_SENT.includes(column)))
  const sendsAtMostOurRefund =
    model.calls.length === 0 ||
    (onlyMakes(model.calls, 'chain.broadcastRefund') && (state === REFUNDING || isStoppedAsItSent))
  const waits = state === REFUSED && (isUnchanged(model) || isStoppedAsItSent)
  const takesTheFundingAsOut = state === AWAITING_CLAIM && model.row.fundingTxid !== null
  const refunds = state === REFUNDING || (state === REFUNDED && factsOf(model).isRefundConfirmedToNode)
  const answersTheClaim = state === 'claiming' && model.row.preimage !== null
  const halts = state === STUCK && HALTS_OF_A_FUNDED_ROW.includes(reasonOf(model.row))
  return (
    sendsAtMostOurRefund &&
    keeps(model, ...FUNDING_AND_LOCKUP_RETURN) &&
    (waits || takesTheFundingAsOut || refunds || answersTheClaim || halts)
  )
}
const KEY_ROTATED = 'provider key rotated since quote; refusing to fund an unclaimable lockup'
const RESEND_GATES = [...GATES, ...REFUND_RULES, KEY_ROTATED, BOARDING_DELAY_NOT_MET, LOCKUP_TAKEN]
const isSentAgainOrHalted = ({ today, model }: Parting): boolean => {
  const isSentAgain = model.calls.join() === `chain.broadcastFunding(${today.loaded.fundingTx})`
  const isHalted = model.row.state === STUCK && model.calls.length === 0 && RESEND_GATES.includes(reasonOf(model.row))
  return keeps(model, 'fundingTx', ...LOCKUP_RETURN) && (isSentAgain || isHalted)
}

/** Narrow on purpose: one cause each. A tick none of these explains is counted as unexplained, not guessed at. */
const CLASSES: readonly DifferenceClass[] = [
  {
    name: 'a lockup unrolled to Bitcoin is left to a person at once, in words of its own',
    leans: Leans.Safer,
    isInRegister: true,
    explains: ({ model }) => model.row.state === 'stuck' && UNROLLED.test(reasonOf(model.row)),
  },
  {
    name: 'a refused row that names a funding is still running: its HTLC is refunded, or its claim answered',
    leans: Leans.Bolder,
    isInRegister: true,
    explains: (parting) => isOverToday(parting) && namesFunding(parting.today.loaded) && isReadAsRunning(parting.model),
  },
  {
    name: 'a refused row with a signed funding no node has: sent again while every gate holds, else left to a person',
    leans: Leans.Bolder,
    isInRegister: true,
    explains: (parting) =>
      isOverToday(parting) &&
      parting.today.loaded.fundingTxid === null &&
      parting.today.loaded.fundingTx !== null &&
      isSentAgainOrHalted(parting),
  },
  {
    name: 'a read failed on one side only: that side keeps what it wrote before the read',
    leans: Leans.Same,
    isInRegister: false,
    explains: (asRun) => {
      const parting = named(asRun)
      const { today, model } = parting
      return (
        today.threw !== model.threw &&
        (stoppedShort(parting, model, today) ||
          (stoppedShort(parting, today, model) && model.calls.length === today.calls.length))
      )
    },
  },
  {
    name: 'a read failed in production before it sent anything, and the model sent: the tick cannot be compared',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      parting.today.threw !== parting.model.threw &&
      stoppedShort(parting, parting.today, parting.model) &&
      parting.today.calls.length === 0 &&
      parting.model.calls.every((call) => SENT_UNWITNESSED.includes(verbOf(call))),
  },
  {
    name: "the same end in other words: the row keeps the model's word for the reason",
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differsOnlyIn(parting, 'failureReason') &&
      parting.today.calls.join() === parting.model.calls.join() &&
      parting.today.threw === parting.model.threw &&
      isSameInOtherWords(parting),
  },
  {
    name: 'a row put by hand at or past funded with no lockup adopted: refused or left to a person, where production goes on',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.loaded.onchainLockupValue === null &&
      FUNDED_OR_FUNDING.includes(String(today.loaded.state)) &&
      reasonOf(model.row) === UNADOPTED &&
      !makes(model.calls, 'chain.'),
  },
  {
    name: 'a row refused over a short lockup we handed back, put by hand at or past funded: refused again or left to a person, where production funds against what came after',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.loaded.refundOutcome !== null &&
      FUNDED_OR_FUNDING.includes(String(today.loaded.state)) &&
      reasonOf(model.row) === UNADOPTED &&
      !makes(model.calls, 'chain.'),
  },
  {
    name: 'a claim that left less than the amount behind: halts, where production calls it claimed',
    leans: Leans.Safer,
    isInRegister: false,
    explains: (parting) =>
      parting.today.row.state === 'claimed' &&
      parting.model.row.state === STUCK &&
      SHORT_UNPROVEN.test(reasonOf(parting.model.row)) &&
      callsAlike(parting),
  },
  {
    name: 'a funding found again with a gate closed is left to a person: production renews the lease first, and may name another gate',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      parting.today.loaded.state === FUNDING &&
      parting.today.row.state === STUCK &&
      parting.model.row.state === STUCK &&
      actsAlike(parting) &&
      parting.today.calls.length === 0 &&
      differsOnlyIn(parting, 'fundStartedAt', 'failureReason'),
  },
  {
    name: 'refused on both sides with nothing sent: another gate is named first',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      parting.today.row.state === REFUSED &&
      differsOnlyIn(parting, 'failureReason') &&
      actsAlike(parting) &&
      !makes(parting.today.calls, 'chain.') &&
      GATES.includes(reasonOf(parting.model.row)),
  },
  {
    name: 'a funding sent again is weighed by every rule of a first send: left to a person where production sends it',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.loaded.state === FUNDING &&
      model.row.state === STUCK &&
      model.calls.length === 0 &&
      REFUND_RULES.includes(reasonOf(model.row)) &&
      FUNDING_GOES_ON.includes(verbs(today.calls)),
  },
  {
    name: 'a held swap is not sent again either',
    leans: Leans.Safer,
    isInRegister: true,
    explains: (parting) =>
      isHeld(parting) &&
      parting.today.loaded.state === FUNDING &&
      (makes(parting.today.calls, 'chain.signFunding') || makes(parting.today.calls, 'chain.broadcastFunding')) &&
      isUntouched(parting.model),
  },
  {
    name: 'a held swap past a window: refused without waiting for the approval',
    leans: Leans.Safer,
    isInRegister: false,
    explains: (parting) =>
      isHeld(parting) &&
      parting.today.loaded.state === 'funded' &&
      isUntouched(parting.today) &&
      parting.model.row.state === REFUSED &&
      GATES.includes(reasonOf(parting.model.row)) &&
      !makes(parting.model.calls, 'chain.'),
  },
  {
    name: 'a signed funding never seen, parked once a gate closed: production also writes the outpoint it would have had',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      reasonOf(parting.today.row).endsWith(NEVER_SEEN) &&
      parting.model.row.state === STUCK &&
      actsAlike(parting) &&
      differsOnlyIn(parting, 'fundingTxid', 'fundingVout', 'failureReason', 'fundStartedAt'),
  },
  {
    name: 'a lockup we handed back in part that then left by itself: called pushed, where production calls it external',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differsOnlyIn(parting, 'refundOutcome', 'failureReason') &&
      actsAlike(parting) &&
      isReasonAlike(parting) &&
      parting.today.loaded.refundArkTxid !== null &&
      parting.today.row.refundOutcome === 'external' &&
      parting.model.row.refundOutcome === 'pushed',
  },
  {
    name: 'a refused row with a payout at its HTLC address and no funding on record: nothing is handed back',
    leans: Leans.Safer,
    isInRegister: true,
    explains: ({ model }) => UNRECORDED_FILL.test(model.threw ?? '') && model.calls.length === 0,
  },
  {
    name: 'a row that names a refund of ours and no funding: its lockup is not handed back, where production hands it back',
    leans: Leans.Safer,
    isInRegister: false,
    explains: (parting) =>
      parting.today.loaded.onchainRefundTxid !== null &&
      parting.today.loaded.fundingTxid === null &&
      parting.today.row.state === REFUSED &&
      parting.model.row.state === REFUSED &&
      isQuiet(parting.model) &&
      differsOnlyIn(parting, 'refundArkTxid', 'refundOutcome', 'failureReason'),
  },
  {
    name: 'a row not yet funding that carries a fresh lease: the lease is waited out, where production takes it with the entry',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model }) =>
      BEFORE_FUNDING.includes(String(today.loaded.state)) &&
      today.loaded.fundStartedAt !== null &&
      LEASE_HELD.test(model.threw ?? '') &&
      model.calls.length === 0,
  },
  {
    name: 'the batch of the lockup expires too soon: weighed at funding too, not only at adoption',
    leans: Leans.Safer,
    isInRegister: true,
    explains: (parting) => isRefusedAtFunding(parting) && hasBatchExpiry(parting.today.loaded),
  },
  {
    name: 'the lockup is no longer the outputs adopted: nothing is funded against it',
    leans: Leans.Safer,
    isInRegister: true,
    explains: (parting) =>
      isRefusedAtFunding(parting) && !hasBatchExpiry(parting.today.loaded) && wasLockupFundedAgain(parting),
  },
  KEPT_OUT_CLAIMED_AGAIN,
  KEPT_OUT_HALTS_AT_DEADLINE,
  {
    name: 'short lockup on a held swap: refused without waiting for the approval',
    leans: Leans.Safer,
    isInRegister: true,
    explains: ({ today, model }) =>
      today.loaded.state === 'funded' &&
      today.row.state === 'funded' &&
      today.calls.length === 0 &&
      model.row.state === REFUSED &&
      reasonOf(model.row) === 'deposit_not_locked' &&
      !makes(model.calls, 'chain.'),
  },
  {
    name: 'a claim recognised as ours keeps the claim txid the row already had, where production clears it',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differsOnlyIn(parting, 'claimArkTxid') &&
      actsAlike(parting) &&
      parting.today.row.state === 'claimed' &&
      parting.today.row.claimArkTxid === null &&
      parting.model.row.claimArkTxid === parting.today.loaded.claimArkTxid,
  },
  {
    name: 'a claim failing past the deadline is left to a person without the words on the recourse',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differsOnlyIn(parting, 'failureReason') &&
      actsAlike(parting) &&
      RECOURSE.test(reasonOf(parting.today.row).slice(reasonOf(parting.model.row).length)) &&
      reasonOf(parting.today.row).startsWith(reasonOf(parting.model.row)),
  },
  CLAIM_SENT_AGAIN_SAME_TICK,
  LEFT_OUT_WAITED_FOR,
  {
    name: 'a row set back to before its funding that keeps a signed funding: that one is sent, a tick sooner',
    leans: Leans.Bolder,
    isInRegister: true,
    explains: ({ today, model }) =>
      BEFORE_FUNDING.includes(String(today.loaded.state)) &&
      today.loaded.fundingTx !== null &&
      today.row.state === FUNDING &&
      today.row.fundingTx === today.loaded.fundingTx &&
      (verbs(today.calls) === 'chain.signFunding' || (today.calls.length === 0 && isInjected(today.threw))) &&
      model.row.fundingTx === today.loaded.fundingTx &&
      model.calls[0] === `chain.broadcastFunding(${today.loaded.fundingTx})` &&
      // The client may have spent it already: the same tick then goes on to the claim, with the preimage in hand.
      onlyMakes(model.calls.slice(1), 'ark.claim') &&
      (model.calls.length === 1 || model.row.preimage !== null),
  },
  {
    name: 'a payout already at the HTLC address of a row not yet funding: taken as the funding',
    leans: Leans.Safer,
    isInRegister: true,
    explains: ({ today, model }) =>
      BEFORE_FUNDING.includes(String(today.loaded.state)) &&
      !namesFunding(today.loaded) &&
      model.row.fundingTxid !== null &&
      model.row.fundingTx === null &&
      !makes(model.calls, 'chain.signFunding') &&
      !makes(model.calls, 'chain.broadcastFunding'),
  },
  {
    name: 'a row set back by hand to before its funding with the funding on it: read by that funding, where production starts over',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model }) =>
      BEFORE_FUNDING.includes(String(today.loaded.state)) &&
      namesFunding(today.loaded) &&
      NOT_OF_A_FUNDED_ROW.every((verb) => !makes(model.calls, verb)),
  },
  {
    name: 'a refused row production set aside for an hour after a lockup it could not read: read again on each pass',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      factsOf(parting.today).isSetAside &&
      !factsOf(parting.today).isFundingOut &&
      !namesFunding(parting.today.loaded) &&
      parting.today.row.state === REFUSED &&
      parting.today.row.refundOutcome === null &&
      !makes(parting.today.calls, 'ark.refund') &&
      parting.today.threw === parting.model.threw &&
      (makes(parting.model.calls, 'ark.refund') || parting.model.row.refundOutcome !== null) &&
      differing(parting).every((column) => [...LOCKUP_RETURN, 'failureReason'].includes(column)) &&
      isReasonAlike(parting) &&
      verbs(parting.model.calls.filter((call) => !call.startsWith('ark.refund'))) === verbs(parting.today.calls),
  },
  {
    name: 'a refund not open yet is not sent: it is not final',
    leans: Leans.Safer,
    isInRegister: true,
    explains: ({ today, model }) =>
      today.loaded.state === REFUNDING &&
      today.loaded.onchainRefundTxid === null &&
      verbs(today.calls) === 'chain.broadcastRefund' &&
      model.calls.length === 0 &&
      model.threw === null,
  },
  {
    name: 'a refund the node does not show right after it was sent: sent again a pass later, where production waits a tick',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differing(named(parting)).length === 0 &&
      verbs(parting.today.calls) === 'chain.broadcastRefund' &&
      verbs(parting.model.calls) === 'chain.broadcastRefund chain.broadcastRefund',
  },
  {
    name: 'a refund shown confirmed right after it was sent: recorded a pass later, where production waits a tick',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differsOnlyIn(parting, 'state') &&
      actsAlike(parting) &&
      parting.today.row.state === REFUNDING &&
      parting.model.row.state === 'refunded',
  },
  {
    name: 'a claim that proves no spend throws in other words, and the row stays as it is',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differing(parting).length === 0 &&
      callsAlike(parting) &&
      NO_SPEND_PROVABLE.test(String(parting.today.threw)) &&
      NO_SPEND_PROVABLE.test(String(parting.model.threw)),
  },
  {
    name: 'refused on both sides with nothing sent: named by the boarding exit delay, weighed with the HTLC before the lockup',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      parting.today.row.state === REFUSED &&
      differsOnlyIn(parting, 'failureReason') &&
      actsAlike(parting) &&
      !makes(parting.today.calls, 'chain.') &&
      reasonOf(parting.model.row) === BOARDING_DELAY_NOT_MET,
  },
  {
    name: 'a held swap under the boarding exit delay: refused without waiting for the approval',
    leans: Leans.Safer,
    isInRegister: true,
    explains: (parting) =>
      isHeld(parting) &&
      BEFORE_FUNDING.includes(String(parting.today.loaded.state)) &&
      parting.today.row.state === 'funded' &&
      isQuiet(parting.today) &&
      parting.model.row.state === REFUSED &&
      reasonOf(parting.model.row) === BOARDING_DELAY_NOT_MET &&
      !makes(parting.model.calls, 'chain.'),
  },
  {
    name: 'a lockup another swap took, with a refund rule broken too: named by the rule, weighed before the lockup is taken',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      parting.today.row.state === REFUSED &&
      differsOnlyIn(parting, 'failureReason') &&
      actsAlike(parting) &&
      !makes(parting.today.calls, 'chain.') &&
      reasonOf(parting.today.row) === LOCKUP_TAKEN &&
      REFUND_RULES.includes(reasonOf(parting.model.row)),
  },
  {
    name: 'an unconfirmed refund that anyone may send, before ours is due: waits as today does one pass later',
    leans: Leans.Same,
    isInRegister: true,
    explains: (parting) =>
      wasRefundedByAnyone(parting) &&
      parting.today.row.state === REFUNDING &&
      parting.model.row.state === 'awaiting_claim' &&
      differsOnlyIn(parting, 'state') &&
      isQuiet(parting.today) &&
      isQuiet(parting.model),
  },
  {
    name: 'a refund anyone sent that ours outbids is not kept on the row: the chain names it once it confirms',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      wasRefundedByAnyone(parting) &&
      differsOnlyIn(named(parting), 'onchainRefundPriorTxids') &&
      actsAlike(parting) &&
      makes(parting.today.calls, 'chain.broadcastRefund') &&
      keepsOneMoreRefund(named(parting)),
  },
  {
    name: 'a refund anyone sent that ours outbids, and the node does not show ours right after: both differences at once',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      wasRefundedByAnyone(parting) &&
      differsOnlyIn(named(parting), 'onchainRefundPriorTxids') &&
      verbs(parting.today.calls) === 'chain.broadcastRefund' &&
      verbs(parting.model.calls) === 'chain.broadcastRefund chain.broadcastRefund' &&
      keepsOneMoreRefund(named(parting)),
  },
  {
    name: 'a refund anyone sent that ours outbids, and ours is shown confirmed right after: both differences at once',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      wasRefundedByAnyone(parting) &&
      differsOnlyIn(named(parting), 'onchainRefundPriorTxids', 'state') &&
      actsAlike(parting) &&
      verbs(parting.today.calls) === 'chain.broadcastRefund' &&
      parting.today.row.state === REFUNDING &&
      parting.model.row.state === REFUNDED &&
      keepsOneMoreRefund(named(parting)),
  },
  {
    name: 'our refund and one anyone sent both shown confirmed, as no chain shows: named by the spend, where production names ours',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      wasRefundedByAnyone(parting) &&
      differsOnlyIn(parting, 'onchainRefundTxid') &&
      actsAlike(parting) &&
      parting.today.row.state === 'refunded' &&
      parting.today.row.onchainRefundTxid === parting.today.loaded.onchainRefundTxid,
  },
  {
    name: 'a row not yet funding with a stale lease, refused under the boarding exit delay: the lease is left as it was',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differsOnlyIn(parting, 'fundStartedAt') &&
      actsAlike(parting) &&
      BEFORE_FUNDING.includes(String(parting.today.loaded.state)) &&
      reasonOf(parting.model.row) === BOARDING_DELAY_NOT_MET &&
      parting.today.row.fundStartedAt === null &&
      parting.model.row.fundStartedAt === parting.model.loaded.fundStartedAt,
  },
  {
    name: 'a refund on record whose HTLC now shows the preimage: left to a person once, where production fails each sweep',
    leans: Leans.Same,
    isInRegister: true,
    explains: (parting) =>
      parting.today.loaded.state === REFUNDED &&
      isUntouched(parting.today) &&
      parting.model.calls.length === 0 &&
      parting.model.row.state === STUCK &&
      parting.model.row.preimage !== null &&
      reasonOf(parting.model.row) === CLAIMED_AFTER_REFUND &&
      differsOnlyIn(parting, 'state', 'preimage', 'failureReason'),
  },
  {
    name: 'a refunded row production set aside for an hour after a lockup it could not read: read again on each pass',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      parting.today.loaded.state === REFUNDED &&
      factsOf(parting.today).isSetAside &&
      isUntouched(parting.today) &&
      parting.model.row.state === REFUNDED &&
      parting.model.threw === null &&
      differsInLockupReturn(parting, parting.model) &&
      ['ark.refund', ''].includes(verbs(parting.model.calls)),
  },
  {
    name: 'the lockup goes back after our refund only while a confirmed refund spends the HTLC',
    leans: Leans.Safer,
    isInRegister: true,
    explains: (parting) =>
      parting.today.loaded.state === REFUNDED &&
      namesRefund(parting.today.loaded) &&
      !factsOf(parting.today).isRefundConfirmedToNode &&
      differsInLockupReturn(parting, parting.today) &&
      isUntouched(parting.model),
  },
  {
    name: 'a refunded row a hand took the refund off: the lockup is kept',
    leans: Leans.Safer,
    isInRegister: true,
    explains: (parting) =>
      parting.today.loaded.state === REFUNDED &&
      !namesRefund(parting.today.loaded) &&
      !factsOf(parting.today).isRefundConfirmedToNode &&
      differsInLockupReturn(parting, parting.today) &&
      isUntouched(parting.model),
  },
  {
    name: 'a lockup handed back in part twice under one transaction id, as no wallet answers: not a write to the model, which tries again within the hour',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      parting.today.loaded.state === REFUNDED &&
      parting.today.loaded.refundArkTxid !== null &&
      parting.today.loaded.refundOutcome === null &&
      factsOf(parting.today).isFreshlyWritten &&
      !factsOf(parting.model).isFreshlyWritten &&
      isUntouched(parting.today) &&
      ['ark.refund', ''].includes(verbs(parting.model.calls)) &&
      parting.model.threw === null &&
      parting.model.row.refundArkTxid === parting.model.loaded.refundArkTxid &&
      differing(parting).every((column) => column === 'refundOutcome'),
  },
  {
    name: 'a refunded row set back by hand to funded, its refund shown confirmed while another spend holds the HTLC, as no chain shows: read by the spend',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      [FUNDING, AWAITING_CLAIM].includes(String(parting.today.loaded.state)) &&
      namesRefund(parting.today.loaded) &&
      factsOf(parting.today).isSpentByUnnamed &&
      parting.today.row.state === REFUNDED &&
      parting.model.row.state === 'awaiting_claim' &&
      parting.today.calls.length + parting.model.calls.length === 0 &&
      differsOnlyIn(parting, 'state', 'fundingConfirmedAt'),
  },
  {
    name: 'a refunded row the model wrote over an hour ago and production within the hour: the lockup goes back, where production waits out its own hour',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      parting.today.loaded.state === REFUNDED &&
      parting.today.loaded.refundArkTxid === null &&
      factsOf(parting.today).isFreshlyWritten &&
      !factsOf(parting.model).isFreshlyWritten &&
      isUntouched(parting.today) &&
      parting.model.threw === null &&
      differsOnlyIn(parting, ...LOCKUP_RETURN) &&
      ['ark.refund', ''].includes(verbs(parting.model.calls)),
  },
  {
    name: 'a lockup that could not be read past a window: production had refused on the clock before its sweep failed, the model refuses a pass later',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      parting.today.loaded.state === 'funded' &&
      parting.today.threw === LOCKUP_UNREADABLE &&
      parting.model.threw === LOCKUP_UNREADABLE &&
      parting.today.row.state === REFUSED &&
      CLOCK_REFUSAL.test(reasonOf(parting.today.row)) &&
      parting.today.calls.length + parting.model.calls.length === 0 &&
      JSON.stringify(parting.model.row) === JSON.stringify(parting.model.loaded) &&
      differsOnlyIn(parting, 'state', 'failureReason'),
  },
  {
    name: 'the same value under two names: one side had met one more transaction before it',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) => {
      const columns = differing(parting)
      const isOnlyNames =
        columns.length > 0 && columns.every((column) => ['onchainRefundTxid', 'preimage'].includes(column))
      const { today, model } = named(parting)
      return (
        isOnlyNames &&
        actsAlike(parting) &&
        today.calls.join() === model.calls.join() &&
        differing({ ...parting, today, model }).length === 0
      )
    },
  },
  {
    name: 'a row refused over a short lockup we began to hand back, put by hand at or past funded: refused again or left to a person, where production funds against it',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.loaded.refundArkTxid !== null &&
      today.loaded.refundOutcome === null &&
      FUNDED_OR_FUNDING.includes(String(today.loaded.state)) &&
      reasonOf(model.row) === UNADOPTED &&
      [REFUSED, STUCK].includes(String(model.row.state)) &&
      !makes(model.calls, 'chain.'),
  },
  {
    name: 'a held swap that began to fund a lockup another swap took: waits for the approval, where production leaves it to a person at once',
    leans: Leans.Same,
    isInRegister: true,
    explains: (parting) =>
      isHeld(parting) &&
      parting.today.loaded.state === FUNDING &&
      parting.today.row.state === STUCK &&
      reasonOf(parting.today.row).startsWith(LOCKUP_TAKEN) &&
      parting.today.calls.length === 0 &&
      isUntouched(parting.model),
  },
  {
    name: 'a funding begun and not signed, stopped by a failed read: production gives its lease back, the model took none and keeps the stale one',
    leans: Leans.Same,
    isInRegister: false,
    explains: ({ today, model }) => {
      const isStoppedToo = model.threw === today.threw && isUnchanged(model)
      const isHalted = model.threw === null && model.row.state === STUCK && RESEND_GATES.includes(reasonOf(model.row))
      return (
        today.loaded.state === FUNDING &&
        today.loaded.fundingTx === null &&
        isInjected(today.threw) &&
        today.calls.length + model.calls.length === 0 &&
        today.row.fundStartedAt === null &&
        model.row.fundStartedAt !== null &&
        keeps(today, ...Object.keys(today.row).filter((column) => column !== 'fundStartedAt')) &&
        keeps(model, 'fundStartedAt') &&
        (isStoppedToo || isHalted)
      )
    },
  },
]

export const KNOWN = bounded(CLASSES, BOUNDS)
