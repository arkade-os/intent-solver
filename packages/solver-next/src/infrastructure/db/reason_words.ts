import { Reason, ReasonCode, type PlainCode } from '../../domain/shared/reason.js'
import { unaffordableRefund } from '../legs/to_onchain_htlc.js'

type Worded<C extends ReasonCode, Context> = (reason: Reason<C>, context: Context) => string

/** One wording for every code: a code without words does not compile. Only a plain code can be a fixed text. */
export type ReasonWords<Context = void> = {
  readonly [C in ReasonCode]: (C extends PlainCode ? string : never) | Worded<C, Context>
}

export const wordsOf = <Context>(table: ReasonWords<Context>, reason: Reason, context: Context): string => {
  const words = table[reason.code] as string | Worded<ReasonCode, Context>
  return typeof words === 'string' ? words : words(reason, context)
}

export const earlierWords = ({ after }: Reason): string | null => (after === null ? null : modelWords(after))

export const INSUFFICIENT_INVENTORY = 'insufficient_inventory'

/**
 * What the model said while a reason was still a string. The shadows compare these with production,
 * and a route's own table starts from them.
 */
export const MODEL_WORDS = {
  [ReasonCode.QuoteExpired]: 'quote_expired',
  [ReasonCode.DepositNotLocked]: () => 'deposit_not_locked',
  [ReasonCode.SettleWindowTooShort]: 'settle_window_too_short',
  [ReasonCode.RefundOpensTooLate]: 'refund_opens_too_late',
  [ReasonCode.UnilateralRefundTooLate]: 'refund_alone_opens_too_late',
  [ReasonCode.DepositTakenElsewhere]: 'deposit_taken_elsewhere',
  [ReasonCode.FillNotSent]: 'fill_not_sent',

  [ReasonCode.FillNeverSeen]: 'the fill was started and never seen on its rail',
  [ReasonCode.SettledWithoutPreimage]: 'backend settled the payment but reported no preimage',
  [ReasonCode.RefusedHoldingPreimage]: 'refused, and the preimage of the payment is known; needs review',
  [ReasonCode.ClaimedWithoutPreimage]: 'the payout is claimed and no preimage is known',
  [ReasonCode.SettleFailedRefundOpen]: (reason) =>
    `the settle failed and the deposit can already be taken back: ${earlierWords(reason)}`,
  [ReasonCode.DepositNotReturned]: (reason) => `${earlierWords(reason)}; the deposit was not handed back`,
  [ReasonCode.UnexpectedError]: ({ data }) => data.detail,

  [ReasonCode.RailContradictsLeg]: ({ data }) => `${data.side} leg is ${data.recorded}, the rail says ${data.seen}`,
  [ReasonCode.DepositClaimedWithoutPreimage]: 'the from leg was collected and no preimage is known',
  [ReasonCode.PreimageDoesNotOpenHashlock]: 'the to leg showed a preimage that does not open the hashlock',
  [ReasonCode.LegsContradict]: ({ data }) => `legs ${data.from}/${data.to} contradict each other`,
  [ReasonCode.LegsMakeNoSense]: ({ data }) => `legs ${data.from}/${data.to} make no sense`,
  [ReasonCode.ClientTookBoth]: 'the client claimed our payout and took the deposit back',
  [ReasonCode.DepositReturnedBeforeFill]: 'the deposit went back before anything of ours went out',

  [ReasonCode.LockupOverfunded]: ({ data }) => `overfunded lockup: ${data.claimableSats} > ${data.amountSats} sats`,
  [ReasonCode.LockupInTooManyOutputs]: ({ data }) =>
    `lockup funded in ${data.outputs} outputs, over ${data.maxOutputs}`,
  [ReasonCode.LockupOnAssetOutput]: ({ data }) =>
    `lockup funded on an asset vtxo a claim cannot spend: ${data.heldSats} held, ${data.spendableSats} spendable`,
  [ReasonCode.InvoiceExpiredBeforeFunding]: 'invoice expired before funding completed',
  [ReasonCode.LockupArrivedLate]: 'lockup arrived after the funding deadline',
  [ReasonCode.LockupTimeoutPartial]: ({ data }) => `lockup timeout with partial ${data.claimableSats} sats`,
  [ReasonCode.LockupTimeout]: 'lockup timeout',
  [ReasonCode.KeyRotated]: 'provider key rotated since quote; refusing to pay an unclaimable lockup',
  [ReasonCode.UnilateralRefundTooEarly]: 'refused to proceed: client solo refund opens before the quoted refund',
  [ReasonCode.LockupExpiresTooSoon]: () => 'lockup_expires_too_soon',
  [ReasonCode.LockupInsufficient]: 'refused to pay: lockup_insufficient',
  // Rows halted with these words are put back on the claim path at boot, so they must stay as they are.
  [ReasonCode.ClaimUnproven]: ({ data }) =>
    `lockup holds ${data.heldSats} < amount ${data.amountSats} while claiming; no claim txid recorded; needs review`,
  [ReasonCode.OutputsUncollected]: ({ data }) =>
    `lockup output(s) ${data.outputs.join(', ')} uncollected at the refund deadline`,

  [ReasonCode.LockupUnrolled]: ({ data }) =>
    `lockup output(s) ${data.outputs.join(', ')} unrolled to Bitcoin; a claim within Arkade cannot reach them`,
  [ReasonCode.LockupSwept]: ({ data }) =>
    `lockup output(s) ${data.outputs.join(', ')} swept by the operator; a claim within Arkade cannot reach them`,
  [ReasonCode.NoIdempotencyKey]: 'paying state with no idempotency key',
  [ReasonCode.WrongPreimage]: 'preimage does not match the payment hash',
  [ReasonCode.PaymentFailed]: 'lightning payment failed terminally',
  [ReasonCode.OwnInvoiceUnpaid]: 'self-payment failed terminally; our own node says it was never paid',
  [ReasonCode.OwnInvoiceNotAsked]: 'lightning payment failed terminally; the self-payment probe could not be asked',
  [ReasonCode.OwnInvoiceMayCollect]:
    'lightning payment failed terminally; refund withheld — our own node may still collect against this hash',
  [ReasonCode.InvoiceExpiresTooSoon]: 'refused to pay: invoice_expires_too_soon',
  [ReasonCode.OwnInvoice]: 'refused to pay: own_invoice',
  [ReasonCode.PaymentOnAnotherNode]: ({ data }) =>
    `refused to re-submit: payment attempted on ${data.startedOn}, now on ${data.answeringOn}; ` +
    'a payment there is invisible here — reconcile before retry',
  [ReasonCode.OrphanedRegistration]: ({ data }) =>
    `orphaned registration: ${data.detail}, yet it reports no commitment for this hash — ` +
    'unpayable and unclearable by retrying. Read the wallet transfers before refunding or claiming.',

  [ReasonCode.ClaimWindowTooShort]: () => 'claim_window_too_short',
  [ReasonCode.NoFundingOutpoint]: 'no_funding_outpoint',
  [ReasonCode.SpentByAnother]: 'spent_by_another',
  [ReasonCode.RefundedOffchain]: () => 'refunded_offchain',
  [ReasonCode.RefundUnaffordable]: ({ data }) => unaffordableRefund(data.payoutSats, data.vsize),
  [ReasonCode.NoFundedOutpoint]: ({ data }) =>
    `${data.isRefunding ? 'refunding' : 'funded'} state with no funded outpoint recorded`,
  [ReasonCode.FundedOutputGone]: 'funded output gone during refunding with no matching claim found; needs review',
  [ReasonCode.RefundFailing]: ({ data }) => `refund failing past the refund deadline: ${data.detail}`,
  [ReasonCode.HoldExpiryUnknown]: 'claimed state with no htlcExpiresAt recorded',
  [ReasonCode.BoardingExitDelayNotMet]: 'boarding_exit_delay_not_met',
  [ReasonCode.ClaimedAfterRefund]: 'claimed_after_refund',

  [ReasonCode.InsufficientInventory]: () => INSUFFICIENT_INVENTORY,
  [ReasonCode.DepositShort]: 'deposit_short',

  [ReasonCode.LegacyUnmapped]: ({ data }) => data.text,
} satisfies ReasonWords

export const modelWords = (reason: Reason): string => wordsOf<void>(MODEL_WORDS, reason, undefined)

/** Reads a fixed text back as its code. Where two tables word a text, the earlier one names the code. */
export const fixedTextReader = (...tables: readonly ReasonWords<never>[]): ((text: string) => Reason | null) => {
  const codes = new Map<string, PlainCode>()
  for (const table of tables) {
    for (const [code, words] of Object.entries(table)) {
      if (typeof words === 'string' && !codes.has(words)) {
        codes.set(words, code as PlainCode)
      }
    }
  }
  return (text) => {
    const code = codes.get(text)
    return code === undefined ? null : Reason.of(code)
  }
}

const fixedModelReason = fixedTextReader(MODEL_WORDS)

export const modelReasonOf = (text: string): Reason => fixedModelReason(text) ?? Reason.legacyUnmapped(text)
