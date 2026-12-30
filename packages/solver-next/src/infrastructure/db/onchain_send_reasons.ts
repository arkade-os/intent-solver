import { Reason, ReasonCode } from '../../domain/shared/reason.js'
import { MODEL_WORDS, earlierWords, fixedTextReader, type ReasonWords } from './reason_words.js'

export const OnchainSendFailure = {
  KeyRotated: 'provider key rotated since quote; refusing to fund an unclaimable lockup',
  ForeignSpend: 'onchain HTLC spent by something other than a matching claim',
  LockupTaken: 'lockup already assigned to another swap',
  RefundWindowClosing: 'refused to fund: refund window closing',
  LockupEndsTooSoon: 'refused to fund: the lockup ends too soon after the HTLC refund opens',
  ClaimingNoPreimage: 'claiming state with no preimage',
  BoardingExitDelayNotMet: 'refused to fund: Bitcoin HTLC does not meet the current boarding exit delay',
  ClaimedAfterRefund:
    'the onchain HTLC this row refunded now reads as claimed: the lockup is kept, to be claimed with the preimage on the row',
} as const

/** What a reason alone does not say: the planner words some reasons by the row they are about. */
export interface OnchainSendRowContext {
  readonly amountUnits: bigint
  readonly rowState: string
}

const CLAIM_FAILING = 'claim failing past the refund deadline: '

/** What the `send_onchain_swap` planner says. */
export const ONCHAIN_SEND_STEP_WORDS = {
  ...MODEL_WORDS,
  [ReasonCode.KeyRotated]: OnchainSendFailure.KeyRotated,
  [ReasonCode.SpentByAnother]: OnchainSendFailure.ForeignSpend,
  [ReasonCode.SettleWindowTooShort]: OnchainSendFailure.RefundWindowClosing,
  [ReasonCode.RefundOpensTooLate]: OnchainSendFailure.LockupEndsTooSoon,
  [ReasonCode.DepositTakenElsewhere]: OnchainSendFailure.LockupTaken,
  [ReasonCode.ClaimedWithoutPreimage]: OnchainSendFailure.ClaimingNoPreimage,
  [ReasonCode.BoardingExitDelayNotMet]: OnchainSendFailure.BoardingExitDelayNotMet,
  [ReasonCode.ClaimedAfterRefund]: OnchainSendFailure.ClaimedAfterRefund,
  [ReasonCode.LockupArrivedLate]: (_, { amountUnits }) => `lockup timeout with partial ${amountUnits} sats`,
  [ReasonCode.NoFundingOutpoint]: (_, { rowState }) => `${rowState} state with no funding txid/vout`,
  [ReasonCode.DepositNotLocked]: ({ data }) =>
    `lockup holds ${data.heldUnits} of ${data.neededUnits} sats at funding: unrolled, swept or spent`,
  [ReasonCode.LockupExpiresTooSoon]: ({ data }) =>
    `lockup expires at ${data.expiresAt}, before ${data.neededUntil} — the last moment ` +
    'a claim answering this swap could still need it',
  [ReasonCode.ClaimWindowTooShort]: ({ data }) =>
    `refused to fund: ${data.secondsLeft}s to htlc_locktime ${data.refundNotBefore} is inside ` +
    `the ${data.secondsNeeded}s a ${data.confirmationsToClaim}-confirmation claim needs — the client's arkade ` +
    `lockup is untouched and refunds at ${data.depositRefundOpensAt}`,
  [ReasonCode.RefundedOffchain]: ({ data }) =>
    `onchain HTLC refunded through a batch registration: the refund is an offchain VTXO at ${data.pkScript}, ` +
    'which a human must recover before its batch expires',
} satisfies ReasonWords<OnchainSendRowContext>

// TODO(shadow): the row can say what the planner says now that a reason carries its figures.
// Until the differential baselines are redrawn it keeps the four codes it wrote before.
export const ONCHAIN_SEND_ROW_WORDS = {
  ...ONCHAIN_SEND_STEP_WORDS,
  [ReasonCode.DepositNotLocked]: MODEL_WORDS[ReasonCode.DepositNotLocked],
  [ReasonCode.LockupExpiresTooSoon]: MODEL_WORDS[ReasonCode.LockupExpiresTooSoon],
  [ReasonCode.ClaimWindowTooShort]: MODEL_WORDS[ReasonCode.ClaimWindowTooShort],
  [ReasonCode.RefundedOffchain]: MODEL_WORDS[ReasonCode.RefundedOffchain],
  [ReasonCode.SettleFailedRefundOpen]: (reason) => `${CLAIM_FAILING}${earlierWords(reason)}`,
} satisfies ReasonWords<OnchainSendRowContext>

const fixedReason = fixedTextReader(ONCHAIN_SEND_ROW_WORDS, MODEL_WORDS)

/** The reason a `send_onchain_swap` row holds. Text no code words is kept as it is. */
export const onchainSendReasonOf = (text: string): Reason => {
  const fixed = fixedReason(text)
  if (fixed !== null) {
    return fixed
  }
  if (text.startsWith(CLAIM_FAILING)) {
    return Reason.settleFailedRefundOpen(Reason.unexpectedError(text.slice(CLAIM_FAILING.length)))
  }
  return Reason.legacyUnmapped(text)
}
