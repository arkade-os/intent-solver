import { Reason, ReasonCode } from '../../domain/shared/reason.js'
import { MODEL_WORDS, earlierWords, fixedTextReader, modelReasonOf, wordsOf, type ReasonWords } from './reason_words.js'

// The leg refuses a lockup short of the amount with its own message.
const REFUSED_TO_PAY: Partial<Record<ReasonCode, string>> = {
  [ReasonCode.QuoteExpired]: 'invoice_expired',
  [ReasonCode.SettleWindowTooShort]: 'claim_window_too_short',
  [ReasonCode.RefundOpensTooLate]: 'cltv_budget_too_short',
  [ReasonCode.UnilateralRefundTooLate]: 'uncapped_route_deadline_too_short',
}
export const refusedToPay = (code: ReasonCode): string => `refused to pay: ${REFUSED_TO_PAY[code]}`

export const LOCKUP_TAKEN = 'lockup already assigned to another swap'
const REFUND_DID_NOT_LAND = '; the refund did not land'
const CLAIM_FAILING = 'claim failing past the refund deadline: '

/** What the `send_swap` row says, as clients and logs already see it. */
export const LIGHTNING_SEND_WORDS = {
  ...MODEL_WORDS,
  [ReasonCode.QuoteExpired]: refusedToPay(ReasonCode.QuoteExpired),
  [ReasonCode.SettleWindowTooShort]: refusedToPay(ReasonCode.SettleWindowTooShort),
  [ReasonCode.RefundOpensTooLate]: refusedToPay(ReasonCode.RefundOpensTooLate),
  [ReasonCode.UnilateralRefundTooLate]: refusedToPay(ReasonCode.UnilateralRefundTooLate),
  [ReasonCode.DepositTakenElsewhere]: LOCKUP_TAKEN,
  [ReasonCode.FillNotSent]: 'refused before Lightning submission',
  [ReasonCode.ClaimedWithoutPreimage]: 'claiming state with no preimage',
  [ReasonCode.PaymentFailed]: `${MODEL_WORDS[ReasonCode.PaymentFailed]}; client refunded`,
  [ReasonCode.DepositNotReturned]: (reason) => `${earlierWords(reason)}${REFUND_DID_NOT_LAND}`,
  [ReasonCode.SettleFailedRefundOpen]: (reason) => `${CLAIM_FAILING}${earlierWords(reason)}`,
} satisfies ReasonWords

export const lightningSendWords = (reason: Reason): string => wordsOf<void>(LIGHTNING_SEND_WORDS, reason, undefined)

const fixedLightningSendReason = fixedTextReader(LIGHTNING_SEND_WORDS, MODEL_WORDS)

/** The reason a `send_swap` row holds. Text no code words is kept as it is. */
export const lightningSendReasonOf = (text: string): Reason => {
  const fixed = fixedLightningSendReason(text)
  if (fixed !== null) {
    return fixed
  }
  if (text.endsWith(REFUND_DID_NOT_LAND)) {
    return Reason.depositNotReturned(modelReasonOf(text.slice(0, -REFUND_DID_NOT_LAND.length)))
  }
  if (text.startsWith(CLAIM_FAILING)) {
    return Reason.settleFailedRefundOpen(Reason.unexpectedError(text.slice(CLAIM_FAILING.length)))
  }
  return Reason.legacyUnmapped(text)
}
