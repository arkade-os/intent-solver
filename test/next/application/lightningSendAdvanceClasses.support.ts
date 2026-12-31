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
import { BOUNDS } from './lightningSendAdvanceBounds.support.js'
import type { LightningTick } from './lightningSendAdvance.support.js'

const PROBE_NOT_ASKED = 'lightning payment failed terminally; the self-payment probe could not be asked'
const REFUNDED_PROBE_NOT_ASKED =
  'lightning payment failed terminally; client refunded, but the self-payment probe could not be asked'
const NOT_LANDED = 'the refund did not land'
const SEE_ATTEMPT = ' — see refund_attempt'
const RETURNED = 'lightning payment returned by the backend'
const NOT_STARTED = 'refused before Lightning submission'
const CLAIM_FAILING = 'claim failing past the refund deadline: '
const REFUSED_TO_PAY = 'refused to pay: '
const NO_SPEND_PROVABLE = /lockup holds \d+ < (amount )?\d+ while claiming but no spend is provable/
const NOT_YET_COLLECTED = /not yet collected$/
const DEPOSIT_TAKEN = 'lockup already assigned to another swap'
const FAILED = 'lightning payment failed terminally'
const LEFT_AT_DEADLINE = /^lockup output\(s\) .* uncollected at the refund deadline$/
const SHORT_UNPROVEN = /^lockup holds \d+ < amount \d+ while claiming; no claim txid recorded; needs review$/
const UNRECORDED_FILL = 'deposit not handed back: the rail shows a fill the swap has no record of'
const PROBE_ANSWERED = [
  `${FAILED}; client refunded`,
  'self-payment failed terminally; our own node says it was never paid',
]
const OWN_INVOICE = 'refused to pay: own_invoice'
const UNROLLED = /^lockup output\(s\) .* unrolled to Bitcoin; /
const INJECTED = /^(ark|ln|coupled)\.\w+ failed$|^approval failed$/
const MAY_COLLECT = `${FAILED}; refund withheld — our own node may still collect against this hash`
const UNREAD_NODE = 'not believing that the payment failed: cannot read which Lightning node is answering'
const OTHER_NODE = /not believing that the payment failed: payment attempted on .+; a payment there is invisible here$/
const FINALIZE_REFUSED = 'finalize refused'
const PAY = 'ln.payInvoice'
const OWN_INVOICE_PROBE = 'ln.getOwnInvoiceState'
const WALLET_READ = 'ln.walletFingerprint'
const DENIES_ITS_PREIMAGE = ['quoted', 'funded', 'paying']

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
const refunds = (calls: readonly string[]): boolean => calls.some((call) => call.startsWith('ark.refund'))
const withoutRefund = (calls: readonly string[]): string =>
  verbs(calls.filter((call) => !call.startsWith('ark.refund')))
const isBy = ({ index }: Parting, event: string, name: string): boolean =>
  event.startsWith(`${name}@`) && Number(event.split('@')[1]) <= index
const hadFailOnce = (parting: Parting, read: string): boolean =>
  parting.events.some((event) => isBy(parting, event, `throwOnce(${read})`))
const keepsExternal = ({ today, model }: Parting): boolean =>
  refunds(model.calls) &&
  today.loaded.refundOutcome === 'external' &&
  today.row.refundOutcome === 'pushed' &&
  model.row.refundOutcome === 'external' &&
  today.row.refundArkTxid !== null &&
  today.row.refundArkTxid === model.row.refundArkTxid
const isHeld = (parting: Parting): boolean =>
  parting.events.filter((event) => isBy(parting, event, 'approve')).length % 2 === 1
const outputsOf = (refund: string): string[] => refund.replace(/^ark\.refund\(|\)$/g, '').split(',')
const deniesItsPreimage = ({ today }: Parting): boolean =>
  today.loaded.preimage !== null && DENIES_ITS_PREIMAGE.includes(String(today.loaded.state))

const CLAIMED_OR_HALTED = ['claiming', 'claimed', 'stuck']
const HANDED_BACK = ['refundArkTxid', 'refundOutcome']
// Read by its preimage, a row is claimed or left to a person: nothing is paid, and the deposit is not handed back.
const claimsOrHalts = (model: Parting['model']): boolean => {
  const isStoppedByAFault =
    INJECTED.test(model.threw ?? '') && JSON.stringify(model.row) === JSON.stringify(model.loaded)
  return (
    model.calls.every((call) => call.startsWith('ark.claim')) &&
    (CLAIMED_OR_HALTED.includes(String(model.row.state)) || isStoppedByAFault) &&
    model.row.preimage === model.loaded.preimage &&
    HANDED_BACK.every((column) => model.row[column] === model.loaded[column])
  )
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
    name: 'an invoice our own node issued is refused, not paid',
    leans: Leans.Safer,
    isInRegister: true,
    explains: ({ model }) => reasonOf(model.row) === OWN_INVOICE,
  },
  {
    name: 'a deposit is not handed back while our node holds a payment on its hash that the row has no record of',
    leans: Leans.Safer,
    isInRegister: true,
    explains: ({ today, model }) =>
      (model.threw ?? '').endsWith(UNRECORDED_FILL) ||
      (reasonOf(today.row) === `${FAILED}; client refunded` &&
        refunds(today.calls) &&
        model.row.state === 'stuck' &&
        reasonOf(model.row) === `${FAILED}; ${NOT_LANDED}` &&
        !refunds(model.calls)),
  },
  {
    name: 'a payment that failed as it was sent, on a node whose wallet cannot be read: not believed',
    leans: Leans.Safer,
    isInRegister: true,
    explains: ({ today, model }) =>
      (model.threw ?? '').endsWith(UNREAD_NODE) &&
      today.threw === null &&
      today.calls[0] === PAY &&
      withoutRefund(today.calls) === verbs(model.calls) &&
      reasonOf(today.row).startsWith(`${FAILED}; `) &&
      model.row.state === 'paid',
  },
  {
    // The model asks before it pays, so a probe that fails once fails there, and answers when the payment has failed.
    name: 'a probe of our own invoices that fails once: the model met the failure before paying, production after',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) => {
      const { today, model } = parting
      return (
        reasonOf(today.row) === REFUNDED_PROBE_NOT_ASKED &&
        hadFailOnce(parting, OWN_INVOICE_PROBE) &&
        PROBE_ANSWERED.includes(reasonOf(model.row).replace(`; ${NOT_LANDED}`, '')) &&
        (model.row.state === 'refused' ? verbs(today.calls) === verbs(model.calls) : !refunds(model.calls))
      )
    },
  },
  {
    name: 'a probe of our own invoices that fails once, on a lockup of more outputs than one refund takes: the model, refused, hands back the rest in the same tick',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) => {
      const { today, model } = parting
      const [first, rest] = model.calls
      return (
        hadFailOnce(parting, OWN_INVOICE_PROBE) &&
        reasonOf(today.row) === REFUNDED_PROBE_NOT_ASKED &&
        today.row.refundOutcome === null &&
        today.calls.length === 1 &&
        refunds(today.calls) &&
        model.row.state === 'refused' &&
        PROBE_ANSWERED.includes(reasonOf(model.row)) &&
        model.calls.length === 2 &&
        first === today.calls[0] &&
        refunds([rest!]) &&
        outputsOf(rest!).every((output) => outputsOf(first!).includes(output))
      )
    },
  },
  {
    name: 'a probe of our own invoices that fails once, on a hash our node holds an unrecorded payment for: production refunds unasked, the model had its answer and hands nothing back',
    leans: Leans.Safer,
    isInRegister: false,
    explains: (parting) => {
      const { today, model, events } = parting
      return (
        hadFailOnce(parting, OWN_INVOICE_PROBE) &&
        events.some((event) => isBy(parting, event, 'htlc')) &&
        reasonOf(today.row) === REFUNDED_PROBE_NOT_ASKED &&
        refunds(today.calls) &&
        model.row.state === 'stuck' &&
        reasonOf(model.row) === `${FAILED}; ${NOT_LANDED}` &&
        !refunds(model.calls) &&
        withoutRefund(today.calls) === verbs(model.calls)
      )
    },
  },
  {
    name: 'a probe of our own invoices that fails once, where no refund can go out: production halts on the refund, the model on the invoice its probe found',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      hadFailOnce(parting, OWN_INVOICE_PROBE) &&
      differsOnlyIn(parting, 'failureReason') &&
      parting.today.row.state === 'stuck' &&
      reasonOf(parting.today.row) === `${FAILED}; ${NOT_LANDED}${SEE_ATTEMPT}` &&
      reasonOf(parting.model.row) === MAY_COLLECT &&
      parting.today.calls.length + parting.model.calls.length === 0,
  },
  {
    name: 'a wallet read that fails once as a payment already named is sent again: production reads it again with the id, the model only for a new id',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) => {
      const { today, model } = parting
      return (
        hadFailOnce(parting, WALLET_READ) &&
        differsOnlyIn(parting, 'paymentWallet') &&
        actsAlike(parting) &&
        today.calls.includes(PAY) &&
        today.loaded.paymentId !== null &&
        today.row.paymentId === today.loaded.paymentId &&
        model.row.paymentWallet === model.loaded.paymentWallet
      )
    },
  },
  {
    // The fake node gives every payment one id. With an id of its own from the other wallet the two sides agree.
    name: 'a wallet read that fails once as a payment already named is sent again from another wallet: the model holds the failure to the wallet on record',
    leans: Leans.Safer,
    isInRegister: false,
    explains: (parting) => {
      const { today, model } = parting
      return (
        hadFailOnce(parting, WALLET_READ) &&
        OTHER_NODE.test(model.threw ?? '') &&
        today.threw === null &&
        today.calls[0] === PAY &&
        withoutRefund(today.calls) === verbs(model.calls) &&
        reasonOf(today.row).startsWith(`${FAILED}; `) &&
        today.loaded.paymentId !== null &&
        today.row.paymentId === today.loaded.paymentId &&
        today.row.paymentWallet !== today.loaded.paymentWallet &&
        model.row.paymentWallet === model.loaded.paymentWallet &&
        model.row.state === 'paid'
      )
    },
  },
  {
    name: 'a probe of our own invoices that fails once, on an invoice our node may still collect: the model had its answer and withholds the refund',
    leans: Leans.Safer,
    isInRegister: false,
    explains: (parting) => {
      const { today, model, events } = parting
      return (
        hadFailOnce(parting, OWN_INVOICE_PROBE) &&
        events.some((event) => isBy(parting, event, 'ownInvoice')) &&
        reasonOf(today.row) === REFUNDED_PROBE_NOT_ASKED &&
        refunds(today.calls) &&
        model.row.state === 'stuck' &&
        reasonOf(model.row) === MAY_COLLECT &&
        !refunds(model.calls) &&
        withoutRefund(today.calls) === verbs(model.calls)
      )
    },
  },
  {
    name: 'a row handed back, then set to quoted by hand: each side refuses on the lockup its own hand-back left',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      parting.today.loaded.refundOutcome !== null &&
      parting.today.loaded.state === 'quoted' &&
      parting.today.row.state === 'refused' &&
      parting.model.row.state === 'refused' &&
      parting.today.calls.length + parting.model.calls.length === 0 &&
      differsOnlyIn(parting, 'failureReason', 'lockupValue'),
  },
  {
    name: 'a row that denies the preimage it holds is claimed, not paid or refused again',
    leans: Leans.Bolder,
    isInRegister: true,
    explains: (parting) =>
      deniesItsPreimage(parting) && parting.today.loaded.claimArkTxid === null && claimsOrHalts(parting.model),
  },
  {
    name: 'a row set back by hand after its claim is read as claimed, or halts on what is left',
    leans: Leans.Safer,
    isInRegister: true,
    explains: (parting) => deniesItsPreimage(parting) && parting.today.loaded.claimArkTxid !== null,
  },
  {
    name: 'a refused row that holds the preimage: nothing is handed back, and no refund is written down',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.loaded.state === 'refused' &&
      today.loaded.preimage !== null &&
      (refunds(today.calls) || today.row.refundOutcome !== today.loaded.refundOutcome) &&
      model.calls.length === 0,
  },
  {
    name: 'a payment just sent again is given its minute to show on the node before anything more is done',
    leans: Leans.Safer,
    isInRegister: true,
    explains: ({ today, model }) =>
      today.loaded.state === 'paying' &&
      today.loaded.paymentId === null &&
      (today.calls[0] === PAY || reasonOf(today.row).startsWith(REFUSED_TO_PAY) || today.threw === DEPOSIT_TAKEN) &&
      model.calls.length === 0 &&
      model.threw === null &&
      JSON.stringify(model.row) === JSON.stringify(model.loaded) &&
      (model as LightningTick).isJustSentAgain,
  },
  {
    name: 'a payment sent again is put to the approval gate again',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model, events }) =>
      today.loaded.state === 'paying' &&
      today.loaded.paymentId === null &&
      today.calls[0] === 'ln.payInvoice' &&
      model.calls.length === 0 &&
      model.threw === null &&
      JSON.stringify(model.row) === JSON.stringify(model.loaded) &&
      events.some((event) => event.startsWith('approve@')),
  },
  {
    name: 'a payment the node returned, found by its hash, ends as refused',
    leans: Leans.Bolder,
    isInRegister: true,
    explains: (parting) => {
      const { today, model } = parting
      const writtenApart = keepsExternal(parting) ? ['refundOutcome'] : []
      // Refused, the model's tick also hands back what one refund could not take; production, halted, leaves it.
      const [first, ...rest] = model.calls
      const handsBackTheRest =
        rest.length > 0 &&
        rest.every((call) => refunds([call]) && outputsOf(call).every((output) => outputsOf(first!).includes(output)))
      return (
        reasonOf(today.row) === RETURNED &&
        today.row.state === 'stuck' &&
        model.row.state === 'refused' &&
        PROBE_ANSWERED.includes(reasonOf(model.row)) &&
        today.calls.join() === (first ?? '') &&
        differsOnlyIn(parting, 'state', 'failureReason', ...(handsBackTheRest ? ['refundOutcome'] : writtenApart)) &&
        (rest.length === 0 || handsBackTheRest) &&
        today.threw === model.threw
      )
    },
  },
  {
    name: 'a failed payment whose invoice may be our own: no refund until the node can be asked',
    leans: Leans.Safer,
    isInRegister: false,
    explains: (parting) => {
      const { today, model } = parting
      const todayHalts = [REFUNDED_PROBE_NOT_ASKED, `lightning payment failed terminally; ${NOT_LANDED}${SEE_ATTEMPT}`]
      return (
        model.row.state === 'stuck' &&
        today.row.state === 'stuck' &&
        reasonOf(model.row) === PROBE_NOT_ASKED &&
        todayHalts.includes(reasonOf(today.row)) &&
        !refunds(model.calls) &&
        withoutRefund(today.calls) === verbs(model.calls)
      )
    },
  },
  {
    name: 'a payment returned by its hash halts as one that failed by its id does, without a refund of its own',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model }) =>
      reasonOf(today.row) === RETURNED &&
      today.row.state === 'stuck' &&
      model.row.state === 'stuck' &&
      reasonOf(model.row).startsWith(`${FAILED}; `) &&
      !refunds(model.calls),
  },
  {
    name: 'a dead payment whose refund did not go out halts, where production leaves it to the sweep',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.row.state === 'refused' &&
      model.row.state === 'stuck' &&
      reasonOf(model.row) === `${reasonOf(today.row)}; ${NOT_LANDED}` &&
      !refunds(model.calls),
  },
  {
    name: 'a payment about to be sent again whose deposit backs another swap: halts, where production throws each pass',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.threw === DEPOSIT_TAKEN &&
      today.loaded.state === 'paying' &&
      today.row.state === 'paying' &&
      model.row.state === 'stuck' &&
      today.calls.length + model.calls.length === 0,
  },
  {
    name: 'a payment about to be sent again, held at the approval gate, whose deposit backs another swap: waits on the approval, where production throws each pass',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      parting.today.threw === DEPOSIT_TAKEN &&
      parting.model.threw === null &&
      parting.today.loaded.state === 'paying' &&
      parting.today.loaded.paymentId === null &&
      differing(parting).length === 0 &&
      parting.today.calls.length + parting.model.calls.length === 0 &&
      isHeld(parting),
  },
  {
    name: 'a payment that never left, past its window, whose deposit backs another swap: refused and not handed back, where production throws each pass',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.threw === DEPOSIT_TAKEN &&
      today.loaded.state === 'paying' &&
      today.row.state === 'paying' &&
      model.row.state === 'refused' &&
      today.calls.length + model.calls.length === 0,
  },
  KEPT_OUT_CLAIMED_AGAIN,
  KEPT_OUT_HALTS_AT_DEADLINE,
  {
    name: 'a payment sent again though the lockup no longer covers it: the model halts instead',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.loaded.state === 'paying' &&
      today.loaded.paymentId === null &&
      today.calls[0] === 'ln.payInvoice' &&
      model.row.state === 'stuck' &&
      reasonOf(model.row).startsWith(REFUSED_TO_PAY) &&
      model.calls.length === 0,
  },
  {
    name: 'a claim that left less than the amount behind: halts as production does a tick later, or never',
    leans: Leans.Safer,
    isInRegister: false,
    explains: (parting) =>
      parting.today.row.state === 'claimed' &&
      parting.model.row.state === 'stuck' &&
      SHORT_UNPROVEN.test(reasonOf(parting.model.row)) &&
      callsAlike(parting),
  },
  {
    name: 'a payment about to be sent again that the lockup no longer covers: halts, where production refuses',
    leans: Leans.Safer,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.loaded.state === 'paying' &&
      today.loaded.paymentId === null &&
      today.row.state === 'refused' &&
      reasonOf(today.row).startsWith(REFUSED_TO_PAY) &&
      model.row.state === 'stuck' &&
      model.calls.length === 0,
  },
  CLAIM_SENT_AGAIN_SAME_TICK,
  {
    name: 'a row that names its payment: paying on one side, paid on the other',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differsOnlyIn(parting, 'state') &&
      [parting.today.row.state, parting.model.row.state].sort().join() === 'paid,paying' &&
      parting.today.loaded.paymentId !== null &&
      actsAlike(parting),
  },
  {
    name: 'refused before submission: the words of the node are not kept',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differsOnlyIn(parting, 'failureReason') &&
      reasonOf(parting.model.row) === NOT_STARTED &&
      reasonOf(parting.today.row).startsWith(`${NOT_STARTED}: `) &&
      actsAlike(parting),
  },
  {
    name: 'a claim that cannot finish past the deadline: the halt does not name the way out',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differsOnlyIn(parting, 'failureReason') &&
      (reasonOf(parting.model.row).startsWith(CLAIM_FAILING) || LEFT_AT_DEADLINE.test(reasonOf(parting.model.row))) &&
      reasonOf(parting.today.row).startsWith(`${reasonOf(parting.model.row)} — `) &&
      actsAlike(parting),
  },
  {
    name: 'the refund did not land: the halt does not point at refund_attempt',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differsOnlyIn(parting, 'failureReason') &&
      reasonOf(parting.model.row).endsWith(NOT_LANDED) &&
      reasonOf(parting.today.row) === `${reasonOf(parting.model.row)}${SEE_ATTEMPT}` &&
      actsAlike(parting),
  },
  {
    name: 'refused to pay, for another of the reasons that hold',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differsOnlyIn(parting, 'failureReason') &&
      parting.today.row.state === 'refused' &&
      reasonOf(parting.today.row).startsWith(REFUSED_TO_PAY) &&
      reasonOf(parting.model.row).startsWith(REFUSED_TO_PAY) &&
      actsAlike(parting),
  },
  {
    name: 'a refund found finished after a part of it was sent: pushed, where production writes external',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differsOnlyIn(parting, 'refundOutcome') &&
      parting.today.row.refundOutcome === 'external' &&
      parting.model.row.refundOutcome === 'pushed' &&
      parting.today.loaded.refundArkTxid !== null &&
      actsAlike(parting),
  },
  {
    name: 'a refund found finished after a part of it was sent, on a payment refused for another of the reasons that hold',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differsOnlyIn(parting, 'refundOutcome', 'failureReason') &&
      parting.today.row.state === 'refused' &&
      parting.today.row.refundOutcome === 'external' &&
      parting.model.row.refundOutcome === 'pushed' &&
      parting.today.loaded.refundArkTxid !== null &&
      reasonOf(parting.today.row).startsWith(REFUSED_TO_PAY) &&
      reasonOf(parting.model.row).startsWith(REFUSED_TO_PAY) &&
      parting.today.calls.length === 0 &&
      actsAlike(parting),
  },
  {
    name: 'a deposit handed back on a row that already says someone else took one: the first outcome stays',
    leans: Leans.Same,
    isInRegister: true,
    explains: (parting) => keepsExternal(parting) && differsOnlyIn(parting, 'refundOutcome') && actsAlike(parting),
  },
  {
    name: 'a lockup with no adopted set claimed in part, where the server refuses to finish the claim: the model asks and throws, production is done',
    leans: Leans.Safer,
    isInRegister: false,
    explains: (parting) =>
      parting.today.loaded.lockupOutpoints === null &&
      differsOnlyIn(parting, 'state') &&
      parting.today.row.state === 'claimed' &&
      parting.model.row.state === 'claiming' &&
      parting.model.row.claimArkTxid !== null &&
      parting.today.calls.at(-1)?.startsWith('ark.claim') === true &&
      parting.today.calls.join() === parting.model.calls.join() &&
      parting.today.threw === null &&
      parting.model.threw === FINALIZE_REFUSED,
  },
  {
    name: 'a short lockup with no provable spend: the same error in other words',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differing(parting).length === 0 &&
      callsAlike(parting) &&
      NO_SPEND_PROVABLE.test(parting.today.threw ?? '') &&
      NO_SPEND_PROVABLE.test(parting.model.threw ?? ''),
  },
  LEFT_OUT_WAITED_FOR,
  {
    name: 'an error of the refund sweep is thrown, where production reports it and goes on',
    leans: Leans.Same,
    isInRegister: false,
    explains: (parting) =>
      differing(parting).length === 0 &&
      callsAlike(parting) &&
      parting.today.loaded.state === 'refused' &&
      parting.today.threw === null &&
      parting.model.threw !== null,
  },
  {
    name: 'a lockup with no adopted set claimed in two transactions: the row names the later one, production the first',
    leans: Leans.Same,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.loaded.lockupOutpoints === null &&
      today.row.state === 'claimed' &&
      model.row.state === 'claimed' &&
      today.row.claimArkTxid !== model.row.claimArkTxid &&
      today.row.claimArkTxid !== null &&
      model.row.claimArkTxid !== null &&
      JSON.stringify({ ...today.row, claimArkTxid: null }) === JSON.stringify({ ...model.row, claimArkTxid: null }) &&
      today.calls.join() === model.calls.join(),
  },
  {
    name: 'a read made to fail once stops production before a refusal the model makes without that read',
    leans: Leans.Same,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.threw !== null &&
      today.threw === model.threw &&
      INJECTED.test(today.threw) &&
      JSON.stringify(today.row) === JSON.stringify(today.loaded) &&
      today.loaded.state === 'funded' &&
      model.row.state === 'refused',
  },
  {
    name: 'a read made to fail once reached one side only: the tick cannot be compared',
    leans: Leans.Same,
    isInRegister: false,
    explains: ({ today, model }) =>
      today.threw !== model.threw && (INJECTED.test(today.threw ?? '') || INJECTED.test(model.threw ?? '')),
  },
]

export const KNOWN = bounded(CLASSES, BOUNDS)
