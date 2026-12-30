/**
 * Each corridor's own RFQ handling: validate a request against ITS schema, and
 * issue or refuse terms.
 *
 * Moved out of `ingress/rfq.ts` because this is the corridor's knowledge, not
 * the transport's. The ingress now does one registry lookup and one wire-contract
 * check; everything about what a request MEANS lives here, beside the corridor
 * that means it.
 *
 * These return `CorridorRfqOutcome`, core's shape, rather than the ingress's
 * `RfqOutcome`. That is what removes the last reason for a corridor to import
 * the transport that dispatches to it — and it is why a third-party corridor can
 * be written against core alone.
 *
 * Refusal discipline is unchanged and still not this file's to relax: every
 * reason here comes from the closed RFQ set, and `enforceWireContract` in the
 * ingress checks that again on the way out precisely because a corridor is
 * third-party code from the host's point of view.
 */
import { ArkAddress } from '@arkade-os/sdk'
import {
  isUnifiedHtlc,
  ONCHAIN_PAYOUT_SCRIPT,
  RFQ_UNIFIED_HTLC_V1,
  RFQ_UNIFIED_HTLC_V2,
} from '@arkade-os/solver-core/core/rfqContract.js'
import { RFQ_CONTRACT_VERSION_KEY } from '@arkade-os/swap/rfq-contract'
import { hex } from '@scure/base'
import { lockupDeadlineFor } from '@arkade-os/solver-core/core/send.js'
import {
  amountSatsOf,
  paymentHashOf,
  InvalidInvoice,
  type InvoiceRejection,
} from '@arkade-os/solver-core/invoice/decode.js'
import type { ZodType, ZodTypeDef } from 'zod'
import {
  extractRfqId,
  zodDetail,
  type RfqRefusalError,
  type RfqRefusalErrorCode,
} from '@arkade-os/solver-core/core/rfqProtocol.js'
import type { CorridorRfqOutcome as RfqOutcome, QuoteOptions } from '@arkade-os/solver-core/core/corridor.js'
import type { SendSwapService } from '../send/orchestrator.js'
import type { OnchainSendSwapService } from '../send/onchainOrchestrator.js'
import type { ReceiveSwapService } from '../receive/orchestrator.js'
import {
  LightningReceiveRfqRequest,
  lightningReceiveRfqQuotePayload,
  RFQ_PAIR_RECEIVE,
} from '../wire/lightningReceivePayloads.js'
import type { SwapStore } from '../db/swaps.js'
import type { OnchainSendSwapStore } from '../db/onchainSwaps.js'
import { RFQ_PAIR_SEND, RfqRequest, rfqQuotePayload, rfqRefusalPayload } from '../wire/payloads.js'
import { RFQ_PAIR_ONCHAIN_SEND, OnchainRfqRequest, onchainRfqQuotePayload } from '../wire/onchainPayloads.js'
import { RFQ_CONTRACT_SCHEMAS } from '../wire/rfqContractSchemas.js'

const INVOICE_ERROR_CODES: Record<InvoiceRejection, RfqRefusalErrorCode> = {
  too_long: 'invoice_too_long',
  mixed_case: 'invoice_mixed_case',
  malformed: 'invoice_malformed',
  missing_payment_hash: 'invoice_missing_payment_hash',
  missing_amount: 'invoice_missing_amount',
  sub_satoshi_amount: 'invoice_sub_satoshi_amount',
  missing_network: 'invoice_missing_network',
  missing_timestamp: 'invoice_missing_timestamp',
  cltv_too_large: 'invoice_cltv_too_large',
}

const invoiceRfqError = (error: InvalidInvoice): RfqRefusalError => ({
  error_code: INVOICE_ERROR_CODES[error.reason],
  field: 'profile.invoice',
  ...error.context,
})

export const parseRfq = <T extends { rfq_id: string; pair: string }>(
  schema: ZodType<T, ZodTypeDef, unknown>,
  payload: unknown,
  servedPair: string,
  schemaLabel = 'schema',
  wrongPair = (pair: string): string => `pair '${pair}' reached the wrong profile`,
): { request: T } | { invalid: RfqOutcome } => {
  const parsed = schema.safeParse(payload)
  if (!parsed.success) {
    return {
      invalid: {
        kind: 'invalid',
        payload: rfqRefusalPayload(extractRfqId(payload), 'unsupported_payload'),
        detail: `${schemaLabel}: ${zodDetail(parsed.error)}`,
      },
    }
  }
  if (parsed.data.pair !== servedPair) {
    return {
      invalid: {
        kind: 'invalid',
        payload: rfqRefusalPayload(parsed.data.rfq_id, 'unsupported_pair'),
        detail: wrongPair(parsed.data.pair),
      },
    }
  }
  return { request: parsed.data }
}

type WireValidator = Pick<ZodType, 'safeParse'>

type HtlcWireContract = {
  request: { omit(mask: { contract_versions: true }): WireValidator }
  quote: WireValidator
}

const htlcWire = (contract: HtlcWireContract) => {
  const schema = contract.request.omit({ contract_versions: true })
  return {
    requestError(
      payload: unknown,
      request: { rfq_id: string; profile: { emulator_pubkey?: string } },
      options?: QuoteOptions,
    ): RfqOutcome | undefined {
      if (!isUnifiedHtlc(options?.contractVersion)) return
      // Keep the typed refusal for a legacy key sent with the single-operator version.
      if (request.profile.emulator_pubkey !== undefined) {
        return {
          kind: 'refused',
          payload: rfqRefusalPayload(request.rfq_id, 'unsupported_emulator_pubkey'),
          detail: 'unsupported_emulator_pubkey',
        }
      }
      const parsed = schema.safeParse(payload)
      if (!parsed.success) {
        return {
          kind: 'invalid',
          payload: rfqRefusalPayload(request.rfq_id, 'unsupported_payload'),
          detail: `UnifiedHTLC request schema: ${zodDetail(parsed.error)}`,
        }
      }
    },
    /** `withdraw` retires a quote created for this request; a re-emitted one passes none. */
    async quote(
      payload: Record<string, unknown>,
      options?: QuoteOptions,
      withdraw?: (reason: string) => Promise<void>,
    ): Promise<RfqOutcome> {
      if (isUnifiedHtlc(options?.contractVersion)) {
        const parsed = contract.quote.safeParse({ ...payload, [RFQ_CONTRACT_VERSION_KEY]: options.contractVersion })
        // The transport's pricing_unavailable path reports a solver failure without returning invalid terms.
        if (!parsed.success) {
          const reason = `UnifiedHTLC quote schema: ${zodDetail(parsed.error)}`
          await withdraw?.(reason).catch(() => undefined)
          throw new Error(reason)
        }
      }
      return { kind: 'quote', payload }
    },
  }
}

const lightningSendHtlc = htlcWire(RFQ_CONTRACT_SCHEMAS['unified-htlc-v1.lightning-send'])
const lightningReceiveHtlc = htlcWire(RFQ_CONTRACT_SCHEMAS['unified-htlc-v1.lightning-receive'])
const onchainSendHtlcV1 = htlcWire(RFQ_CONTRACT_SCHEMAS['unified-htlc-v1.onchain-send'])
const onchainSendHtlcV2 = htlcWire(RFQ_CONTRACT_SCHEMAS['unified-htlc-v2.onchain-send'])

export const respondToLightningReceiveRfqRequest = async (
  service: ReceiveSwapService,
  payload: unknown,
  options?: QuoteOptions,
): Promise<RfqOutcome> => {
  const parsed = parseRfq(LightningReceiveRfqRequest, payload, RFQ_PAIR_RECEIVE)
  if ('invalid' in parsed) return parsed.invalid
  const { request } = parsed
  const invalid = lightningReceiveHtlc.requestError(payload, request, options)
  if (invalid) return invalid

  const outcome = await service.quote({
    paymentHash: request.profile.payment_hash,
    amountSats: request.amount,
    amountSide: request.amount_side,
    payoutAddress: request.profile.payout_address,
    payoutPubkey: request.profile.payout_pubkey,
    claimPacket: request.profile.claim_packet ?? null,
    emulatorPubkey: request.profile.emulator_pubkey,
    rfqId: request.rfq_id,
    requesterKey: options?.requesterKey,
    contractVersion: options?.contractVersion,
  })
  if (outcome.accepted) {
    return lightningReceiveHtlc.quote(
      lightningReceiveRfqQuotePayload(outcome.swap, outcome.validUntil, request.rfq_id),
      options,
      (reason) => service.withdrawQuote(outcome.swap, reason),
    )
  }
  return { kind: 'refused', payload: rfqRefusalPayload(request.rfq_id, outcome.reason), detail: outcome.reason }
}

export const respondToLightningRfqRequest = async (
  service: SendSwapService,
  store: SwapStore,
  payload: unknown,
  /** The transport's requester identity, for quote admission control. */
  options?: QuoteOptions,
): Promise<RfqOutcome> => {
  const parsed = parseRfq(RfqRequest, payload, RFQ_PAIR_SEND, 'rfq_request schema')
  if ('invalid' in parsed) return parsed.invalid
  const { request } = parsed
  // A client-supplied BOLT11 forces exact-out (spec § 4.1).
  if (request.amount_side !== 'to') {
    return {
      kind: 'invalid',
      payload: rfqRefusalPayload(request.rfq_id, 'unsupported_payload', {
        error_code: 'amount_side_unsupported',
        field: 'amount_side',
      }),
      detail: `amount_side is '${request.amount_side}', must be 'to' — a client bolt11 forces exact-out`,
    }
  }
  const invalid = lightningSendHtlc.requestError(payload, request, options)
  if (invalid) return invalid

  // Decode locally for the natural key and the amount cross-check. Decode
  // failures are payload failures — the closed enum never leaks onto the RFQ
  // wire.
  //
  // With the SERVICE's hint denylist, not a raw decode. This runs before
  // `service.quote` and refuses on what it throws, so a raw reading here would
  // refuse at the ingress exactly the invoice the denylist makes payable one
  // call later — the best-hint floor fires on the very hint we are declining to
  // price.
  let paymentHash: string
  let invoiceAmountSats: number
  try {
    paymentHash = paymentHashOf(request.profile.invoice)
    invoiceAmountSats = amountSatsOf(request.profile.invoice)
  } catch (error) {
    if (error instanceof InvalidInvoice) {
      return {
        kind: 'invalid',
        payload: rfqRefusalPayload(request.rfq_id, 'unsupported_payload', invoiceRfqError(error)),
        detail: `profile.invoice did not decode: ${error.message}`,
      }
    }
    throw error
  }
  if (request.amount !== undefined && request.amount !== invoiceAmountSats) {
    return {
      kind: 'invalid',
      payload: rfqRefusalPayload(request.rfq_id, 'unsupported_payload', {
        error_code: 'invoice_amount_mismatch',
        field: 'amount',
        actual: request.amount,
        expected: invoiceAmountSats,
        unit: 'sats',
      }),
      detail: `amount ${request.amount} does not match the invoice's ${invoiceAmountSats} sats`,
    }
  }

  // An rfq_id reused with DIFFERENT content is a conflict, whatever state the
  // prior negotiation is in (spec § 4.5). Same content falls through to the
  // natural-key path below, which re-emits or conflicts as the row dictates.
  const prior = await store.findByRfqId(request.rfq_id)
  if (prior && prior.paymentHash !== paymentHash) {
    return {
      kind: 'refused',
      payload: rfqRefusalPayload(request.rfq_id, 'quote_conflict'),
      detail: 'rfq_id reused with different content',
    }
  }

  let outcome
  try {
    outcome = await service.quote(request.profile.invoice, request.profile.refund_address, {
      rfqId: request.rfq_id,
      requesterKey: options?.requesterKey,
      contractVersion: options?.contractVersion,
      clientRefundPubkey: request.profile.client_refund_pubkey,
      emulatorPubkey: request.profile.emulator_pubkey,
    })
  } catch (error) {
    if (error instanceof InvalidInvoice) {
      return {
        kind: 'invalid',
        payload: rfqRefusalPayload(request.rfq_id, 'unsupported_payload', invoiceRfqError(error)),
        detail: `quote rejected the invoice: ${error.message}`,
      }
    }
    throw error
  }
  if (outcome.accepted) {
    return lightningSendHtlc.quote(
      rfqQuotePayload(outcome.swap, outcome.lockupDeadline, request.rfq_id),
      options,
      (reason) => service.withdrawQuote(outcome.swap, reason),
    )
  }

  if (outcome.reason === 'duplicate_swap') {
    // Duplicate request → re-emit the EXISTING quote, but only while it is
    // still a live, fundable quote (a funded/terminal swap must never hand the
    // client a fundable-looking payload) AND only when this request's content
    // matches what was actually quoted.
    // `client_refund_pubkey` is generated FRESH per attempt by the reference
    // trader library (examples/lib/swap-client.mjs) — a second attempt on the
    // same invoice ordinarily carries a DIFFERENT key, and re-emitting the
    // first attempt's quote regardless would hand back a lockup_address the
    // client's own (correctly, newly-derived) script can never match: spec
    // § 4.5 requires "same content" for a re-emit, "different content" is
    // `quote_conflict` — falling through to the refusal below. A row quoted
    // WITHOUT a client key (the CLI's self-test commands) is NEVER
    // compatible with an RFQ-family retry either, even though this request's
    // own key can't be compared against "no key": `rfqQuotePayload` omits
    // `receiver_pk_script` for such a row (src/wire/payloads.ts), and the
    // reference client's `deriveLockup` decodes that field unconditionally,
    // before it ever reaches address verification — re-emitting it here
    // would hand the client a payload its own code cannot parse, not a clean
    // refusal. Only an RFQ-family row's OWN key is ever binding.
    const existing = await store.findLiveByPaymentHash(paymentHash)
    if (
      existing?.state === 'quoted' &&
      existing.clientRefundPubkey === request.profile.client_refund_pubkey &&
      existing.refundPkScript === hex.encode(ArkAddress.decode(request.profile.refund_address).pkScript) &&
      (options?.contractVersion === RFQ_UNIFIED_HTLC_V1
        ? existing.contractVersion === RFQ_UNIFIED_HTLC_V1 && request.profile.emulator_pubkey === undefined
        : existing.contractVersion == null &&
          existing.emulatorPubkey !== null &&
          existing.emulatorPubkey === (await service.cosignerKey(request.profile.emulator_pubkey)))
    ) {
      return lightningSendHtlc.quote(
        rfqQuotePayload(
          existing,
          lockupDeadlineFor(existing.createdAt, existing.invoiceExpiresAt, service.lockupTimeout),
          request.rfq_id,
        ),
        options,
      )
    }
  }
  return {
    kind: 'refused',
    payload: rfqRefusalPayload(request.rfq_id, outcome.reason),
    // The reason alone no longer says which gate refused: `cltv_too_large` has
    // two, and they mean different things to an operator. Log-only, as ever.
    detail: outcome.detail ? `${outcome.reason}: ${outcome.detail}` : outcome.reason,
  }
}

export const respondToOnchainRfqRequest = async (
  service: OnchainSendSwapService,
  store: OnchainSendSwapStore,
  payload: unknown,
  options?: QuoteOptions,
): Promise<RfqOutcome> => {
  const parsed = parseRfq(OnchainRfqRequest, payload, RFQ_PAIR_ONCHAIN_SEND)
  if ('invalid' in parsed) return parsed.invalid
  const { request } = parsed
  const version = options?.contractVersion
  const unified = isUnifiedHtlc(version)
  const onchainSendHtlc = version === RFQ_UNIFIED_HTLC_V2 ? onchainSendHtlcV2 : onchainSendHtlcV1
  const { payout_pk_script: payoutPkScript, max_network_fee: maxNetworkFee } = request.profile
  if (!unified && (payoutPkScript !== undefined || maxNetworkFee !== undefined)) {
    return {
      kind: 'invalid',
      payload: rfqRefusalPayload(request.rfq_id, 'unsupported_payload'),
      detail: 'payout_pk_script and max_network_fee belong to UnifiedHTLC',
    }
  }
  if (
    version === RFQ_UNIFIED_HTLC_V1 &&
    payoutPkScript &&
    !payoutPkScript.startsWith('5120') &&
    ONCHAIN_PAYOUT_SCRIPT.test(payoutPkScript)
  ) {
    return {
      kind: 'invalid',
      payload: rfqRefusalPayload(request.rfq_id, 'unsupported_payload', {
        error_code: 'payout_not_taproot',
        field: 'profile.payout_pk_script',
      }),
      detail: 'unified-htlc-v1 requires a Taproot payout',
    }
  }
  const invalid = onchainSendHtlc.requestError(payload, request, options)
  if (invalid) return invalid
  // Unlike the BOLT11 profile, nothing implies the amount here: `amount` is
  // required by the zod schema, and `amount_side` decides what it names — the
  // corridor resolves exact-out into the give against its own fee.

  const prior = await store.findByRfqId(request.rfq_id)
  if (
    prior &&
    (prior.paymentHash !== request.profile.payment_hash ||
      (prior.contractVersion ?? null) !== (unified ? version : null) ||
      prior.unifiedHtlc?.payoutPkScript !== payoutPkScript ||
      prior.unifiedHtlc?.maxNetworkFeeSats?.toString() !== maxNetworkFee)
  ) {
    return {
      kind: 'refused',
      payload: rfqRefusalPayload(request.rfq_id, 'quote_conflict'),
      detail: 'rfq_id reused with different content',
    }
  }

  if (prior && unified) {
    const quote = prior.unifiedHtlc?.quote
    if (
      quote?.amountSide === request.amount_side &&
      request.amount === (request.amount_side === 'to' ? prior.payoutSats : prior.amountSats) &&
      prior.clientRefundPubkey === request.profile.client_refund_pubkey &&
      prior.payoutPubkey === request.profile.payout_pubkey &&
      service.canReissueQuote(prior, request.profile.refund_address)
    ) {
      return onchainSendHtlc.quote(onchainRfqQuotePayload(prior, quote.validUntil, request.rfq_id), options)
    }
    return {
      kind: 'refused',
      payload: rfqRefusalPayload(request.rfq_id, 'quote_conflict'),
      detail: 'no matching live Bitcoin quote',
    }
  }

  const outcome = await service.quote({
    paymentHash: request.profile.payment_hash,
    amountSats: request.amount,
    amountSide: request.amount_side,
    payoutPubkey: request.profile.payout_pubkey,
    refundAddress: request.profile.refund_address,
    clientRefundPubkey: request.profile.client_refund_pubkey,
    emulatorPubkey: request.profile.emulator_pubkey,
    rfqId: request.rfq_id,
    requesterKey: options?.requesterKey,
    contractVersion: options?.contractVersion,
    ...(unified && payoutPkScript !== undefined && maxNetworkFee !== undefined
      ? { unifiedHtlc: { payoutPkScript, maxNetworkFeeSats: Number(maxNetworkFee) } }
      : {}),
  })
  if (outcome.accepted) {
    return onchainSendHtlc.quote(onchainRfqQuotePayload(outcome.swap, outcome.lockupDeadline, request.rfq_id), options)
  }
  return { kind: 'refused', payload: rfqRefusalPayload(request.rfq_id, outcome.reason), detail: outcome.reason }
}
