import { z } from 'zod'
import {
  ONCHAIN_PAYOUT_SCRIPT,
  RFQ_UNIFIED_HTLC_V1,
  RFQ_UNIFIED_HTLC_V2,
} from '@arkade-os/solver-core/core/rfqContract.js'
import { RFQ_CONTRACT_VERSIONS_FIELD, RFQ_ID } from '@arkade-os/solver-core/core/rfqProtocol.js'
import {
  LOCKTIME_THRESHOLD,
  MAX_BIP68_SECONDS,
  SEQUENCE_GRANULARITY_SECONDS,
} from '@arkade-os/solver-core/core/timelocks.js'
import { LightningReceiveRfqRequest, RFQ_PAIR_RECEIVE } from './lightningReceivePayloads.js'
import { OnchainRfqRequest, RFQ_PAIR_ONCHAIN_SEND } from './onchainPayloads.js'
import { RfqRequest, RFQ_PAIR_SEND } from './payloads.js'

const PositiveDecimal = z.string().regex(/^[1-9][0-9]*$/)
const NonnegativeDecimal = z.string().regex(/^(0|[1-9][0-9]*)$/)
const PositiveInteger = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
const AtomicAmount = z.union([PositiveDecimal, PositiveInteger])
const P2trPkScript = z
  .string()
  .length(68)
  .regex(/^5120[0-9a-f]{64}$/)
const Locktime = z.number().int().min(1).max(0xffffffff)
const CsvSeconds = z
  .number()
  .int()
  .min(SEQUENCE_GRANULARITY_SECONDS)
  .max(MAX_BIP68_SECONDS)
  .multipleOf(SEQUENCE_GRANULARITY_SECONDS)
const RefundWithoutReceiverDelay = z.union([z.number().int().min(1).lt(SEQUENCE_GRANULARITY_SECONDS), CsvSeconds])

const SendRequest = RfqRequest.extend({
  pair: z.literal(RFQ_PAIR_SEND),
  amount_side: z.literal('to'),
  amount: AtomicAmount.optional(),
  profile: RfqRequest.shape.profile.omit({ emulator_pubkey: true }),
})

const ReceiveRequest = LightningReceiveRfqRequest.extend({
  pair: z.literal(RFQ_PAIR_RECEIVE),
  amount: AtomicAmount,
  profile: LightningReceiveRfqRequest.shape.profile.omit({ emulator_pubkey: true }),
})

const OnchainSendRequest = OnchainRfqRequest.extend({
  pair: z.literal(RFQ_PAIR_ONCHAIN_SEND),
  amount: AtomicAmount,
  profile: OnchainRfqRequest.shape.profile.omit({ emulator_pubkey: true }).extend({
    payout_pk_script: P2trPkScript,
    max_network_fee: NonnegativeDecimal,
  }),
})

const OnchainSendRequestV2 = OnchainSendRequest.extend({
  profile: OnchainSendRequest.shape.profile.extend({ payout_pk_script: z.string().regex(ONCHAIN_PAYOUT_SCRIPT) }),
})

const Quote = z
  .object({
    v: z.literal(1),
    type: z.literal('rfq_quote'),
    rfq_id: RFQ_ID,
    from_amount: AtomicAmount,
    to_amount: AtomicAmount,
    solver_pubkey: RfqRequest.shape.profile.shape.client_refund_pubkey,
    valid_until: PositiveInteger,
    refund_locktime: Locktime,
  })
  .strict()

const QuoteProfile = z
  .object({
    amount: PositiveDecimal,
    payment_hash: LightningReceiveRfqRequest.shape.profile.shape.payment_hash,
    lockup_address: RfqRequest.shape.profile.shape.refund_address,
  })
  .strict()

const SendQuoteProfile = QuoteProfile.extend({
  refund_without_receiver_delay: RefundWithoutReceiverDelay,
  receiver_pk_script: P2trPkScript,
})

const ReceiveQuoteProfile = QuoteProfile.extend({
  invoice: RfqRequest.shape.profile.shape.invoice,
  refund_without_receiver_delay: RefundWithoutReceiverDelay,
  solver_refund_pk_script: P2trPkScript,
})

const OnchainSendQuoteProfile = SendQuoteProfile.extend({
  htlc_pubkey: OnchainSendRequest.shape.profile.shape.payout_pubkey,
  htlc_locktime: Locktime.min(LOCKTIME_THRESHOLD),
  min_confirmations: PositiveInteger,
  htlc_address: RfqRequest.shape.profile.shape.refund_address,
  htlc_refund_pk_script: P2trPkScript,
  htlc_refund_delay: CsvSeconds,
  htlc_claim_delay: CsvSeconds,
  max_network_fee: NonnegativeDecimal,
})

const wireContract = <
  Version extends string,
  Request extends z.ZodRawShape & { pair: z.ZodLiteral<string> },
  Profile extends z.ZodRawShape,
>(
  version: Version,
  request: z.ZodObject<Request, 'strict'>,
  profile: z.ZodObject<Profile, 'strict'>,
) => ({
  version,
  request: request.extend({
    contract_versions: RFQ_CONTRACT_VERSIONS_FIELD.refine((versions) => versions.includes(version)),
  }),
  quote: Quote.extend({
    pair: request.shape.pair,
    contract_version: z.literal(version),
    profile,
  }),
})

/** Wire shape for each pair and contract version, before negotiation or semantic validation. */
export const RFQ_CONTRACT_SCHEMAS = {
  [`${RFQ_UNIFIED_HTLC_V1}.lightning-send` as const]: wireContract(RFQ_UNIFIED_HTLC_V1, SendRequest, SendQuoteProfile),
  [`${RFQ_UNIFIED_HTLC_V1}.lightning-receive` as const]: wireContract(
    RFQ_UNIFIED_HTLC_V1,
    ReceiveRequest,
    ReceiveQuoteProfile,
  ),
  [`${RFQ_UNIFIED_HTLC_V1}.onchain-send` as const]: wireContract(
    RFQ_UNIFIED_HTLC_V1,
    OnchainSendRequest,
    OnchainSendQuoteProfile,
  ),
  [`${RFQ_UNIFIED_HTLC_V2}.onchain-send` as const]: wireContract(
    RFQ_UNIFIED_HTLC_V2,
    OnchainSendRequestV2,
    OnchainSendQuoteProfile,
  ),
}
