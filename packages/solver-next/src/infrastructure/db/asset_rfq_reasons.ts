import { Reason, ReasonCode } from '../../domain/shared/reason.js'
import { INSUFFICIENT_INVENTORY, MODEL_WORDS, fixedTextReader, wordsOf, type ReasonWords } from './reason_words.js'

/** What a reason alone does not say: a quote that ran out is worded by whether a deposit was ever seen. */
export interface AssetRfqRowContext {
  readonly isDeposited: boolean
}

const NOT_FILLED = 'not filled: '

export const AssetRfqFailure = {
  NeverDeposited: 'quote expired before the deposit was observed',
  QuoteExpired: `${NOT_FILLED}${MODEL_WORDS[ReasonCode.QuoteExpired]}`,
  ShortDeposit: `${NOT_FILLED}${MODEL_WORDS[ReasonCode.DepositShort]}`,
  ShortInventory: `${NOT_FILLED}${INSUFFICIENT_INVENTORY}`,
  DepositSpent: 'the deposit was already spent by another transaction; this fill sent nothing',
  FillOutcomeUnknown: 'fill outcome unknown after restart; check the offer address',
} as const

/** What the `asset_rfq_swap` row says, as clients and logs already see it. */
export const ASSET_RFQ_WORDS = {
  ...MODEL_WORDS,
  [ReasonCode.QuoteExpired]: (_, { isDeposited }) =>
    isDeposited ? AssetRfqFailure.QuoteExpired : AssetRfqFailure.NeverDeposited,
  [ReasonCode.DepositNotLocked]: () => AssetRfqFailure.ShortDeposit,
  [ReasonCode.DepositShort]: AssetRfqFailure.ShortDeposit,
  [ReasonCode.InsufficientInventory]: () => AssetRfqFailure.ShortInventory,
  // On this route a fill is certain to have sent nothing only when the deposit was taken by someone else.
  [ReasonCode.FillNotSent]: AssetRfqFailure.DepositSpent,
  [ReasonCode.FillNeverSeen]: AssetRfqFailure.FillOutcomeUnknown,
} satisfies ReasonWords<AssetRfqRowContext>

export const assetRfqWords = (reason: Reason, context: AssetRfqRowContext): string =>
  wordsOf(ASSET_RFQ_WORDS, reason, context)

const fixedAssetRfqReason = fixedTextReader(ASSET_RFQ_WORDS, MODEL_WORDS)

// Worded by a function, so the reader of fixed texts cannot know them. The row keeps no figures.
const WORDED: Readonly<Record<string, () => Reason>> = {
  [AssetRfqFailure.NeverDeposited]: () => Reason.of(ReasonCode.QuoteExpired),
  [AssetRfqFailure.QuoteExpired]: () => Reason.of(ReasonCode.QuoteExpired),
  [AssetRfqFailure.ShortInventory]: () => Reason.insufficientInventory(0n, 0n),
}

/** The reason an `asset_rfq_swap` row holds. Text no code words is kept as it is. */
export const assetRfqReasonOf = (text: string): Reason =>
  fixedAssetRfqReason(text) ?? WORDED[text]?.() ?? Reason.legacyUnmapped(text)
