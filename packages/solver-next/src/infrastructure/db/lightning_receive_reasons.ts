import { Reason, ReasonCode } from '../../domain/shared/reason.js'
import { MODEL_WORDS, earlierWords, fixedTextReader, wordsOf, type ReasonWords } from './reason_words.js'

/** What a reason alone does not say: an invoice that expired is worded by whether it was ever paid into. */
export interface LightningReceiveRowContext {
  readonly isArmed: boolean
}

const REFUSED_TO_FUND = 'refused to fund: '
const NEVER_ARMED = 'invoice expired before it was ever armed'
const INVOICE_EXPIRED = `${REFUSED_TO_FUND}invoice_expired`
const SETTLE_FAILING = 'settle failing past E: '
const REFUND_FAILING = 'refund failing past the refund deadline: '

/** What the `receive_swap` row says, as clients and logs already see it. */
export const LIGHTNING_RECEIVE_WORDS = {
  ...MODEL_WORDS,
  [ReasonCode.QuoteExpired]: (_, { isArmed }) => (isArmed ? INVOICE_EXPIRED : NEVER_ARMED),
  [ReasonCode.DepositNotLocked]: () => `${REFUSED_TO_FUND}htlc_not_armed`,
  [ReasonCode.SettleWindowTooShort]: `${REFUSED_TO_FUND}settle_window_too_short`,
  [ReasonCode.RefundOpensTooLate]: `${REFUSED_TO_FUND}refund_deadline_too_late`,
  [ReasonCode.UnilateralRefundTooLate]: `${REFUSED_TO_FUND}unilateral_recourse_after_htlc`,
  [ReasonCode.FillNeverSeen]:
    'funding response lost; refund deadline reached with no lockup adopted — review for a stray lockup',
  [ReasonCode.ClaimedWithoutPreimage]: 'claimed state with no preimage',
  [ReasonCode.SettleFailedRefundOpen]: (reason) => `${SETTLE_FAILING}${earlierWords(reason)}`,
} satisfies ReasonWords<LightningReceiveRowContext>

export const lightningReceiveWords = (reason: Reason, context: LightningReceiveRowContext): string =>
  wordsOf(LIGHTNING_RECEIVE_WORDS, reason, context)

const fixedLightningReceiveReason = fixedTextReader(LIGHTNING_RECEIVE_WORDS, MODEL_WORDS)

// Worded by a function, so the reader of fixed texts cannot know them.
const WORDED: Readonly<Record<string, () => Reason>> = {
  [NEVER_ARMED]: () => Reason.of(ReasonCode.QuoteExpired),
  [INVOICE_EXPIRED]: () => Reason.of(ReasonCode.QuoteExpired),
  [`${REFUSED_TO_FUND}htlc_not_armed`]: () => Reason.depositNotLocked(0n, 0n),
  'funded state with no funded outpoint recorded': () => Reason.noFundedOutpoint({ isRefunding: false }),
  'refunding state with no funded outpoint recorded': () => Reason.noFundedOutpoint({ isRefunding: true }),
}

/** The reason a `receive_swap` row holds. Text no code words is kept as it is. */
export const lightningReceiveReasonOf = (text: string): Reason => {
  const known = fixedLightningReceiveReason(text) ?? WORDED[text]?.()
  if (known !== undefined) {
    return known
  }
  if (text.startsWith(SETTLE_FAILING)) {
    return Reason.settleFailedRefundOpen(Reason.unexpectedError(text.slice(SETTLE_FAILING.length)))
  }
  if (text.startsWith(REFUND_FAILING)) {
    return Reason.refundFailing(text.slice(REFUND_FAILING.length))
  }
  return Reason.legacyUnmapped(text)
}
