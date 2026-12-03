/**
 * Which corridor an `rfq_request` reaches, for the RECEIVE pair.
 *
 * Dispatch only — the corridors' own quote logic is tested against their
 * orchestrators. What is easy to get wrong here is routing: before this, both
 * receive pairs fell through to the Lightning-SEND handler and were refused
 * `unsupported_pair`, which looks identical from outside to a solver that
 * simply does not serve them.
 */
import { describe, expect, it, vi } from 'vitest'
import { respondToRfqRequest } from '@arkade-os/solver-transport/ingress/rfq.js'
import { RFQ_UNIFIED_HTLC_V1 } from '@arkade-os/solver-core/core/rfqContract.js'
import { setFrom, type RfqServices } from '../support/corridorSet.js'
import { RFQ_PAIR_RECEIVE } from '@arkade-os/solver-corridors/wire/lightningReceivePayloads.js'

const HEX32 = 'a'.repeat(64)
const XONLY = 'b'.repeat(64)
/** rfq_id is 64 lowercase hex, same shape as every other id on the wire. */
const RFQ_ID = 'd'.repeat(64)

const stores = { store: {} as never, onchainStore: {} as never }

const sendServices = { send: {} as never, onchainSend: {} as never }

const lightningReceivePayload = (over: Record<string, unknown> = {}) => ({
  v: 1,
  type: 'rfq_request',
  rfq_id: RFQ_ID,
  pair: RFQ_PAIR_RECEIVE,
  amount_side: 'to',
  amount: 5000,
  profile: {
    payment_hash: HEX32,
    payout_address: 'tark1qexampleaddress',
    payout_pubkey: XONLY,
    claim_packet: 'sealed-packet',
  },
  ...over,
})

const dispatch = (services: RfqServices, payload: unknown) => respondToRfqRequest(setFrom(services, stores), payload)

const receiveQuote = {
  accepted: true,
  validUntil: 1_800_000_000,
  swap: {
    amountSats: 5000,
    payoutSats: 5000,
    solverPubkey: XONLY,
    refundLocktime: 1_800_003_600,
    refundWithoutReceiverDelay: 7680,
    paymentHash: HEX32,
    invoice: 'lnbcrt50u1p',
    lockupAddress: 'tark1qlockup',
    solverRefundPkScript: '5120' + 'c'.repeat(64),
  },
}

describe('rfq dispatch — receive pairs', () => {
  it('routes lightning:BTC->arkade:BTC to the receive service', async () => {
    const quote = vi.fn().mockResolvedValue({ accepted: false, reason: 'provider_at_capacity' })
    const outcome = await dispatch({ ...sendServices, receive: { quote } as never }, lightningReceivePayload())

    expect(quote).toHaveBeenCalledTimes(1)
    expect(quote.mock.calls[0]?.[0]).toMatchObject({
      paymentHash: HEX32,
      amountSats: 5000,
      amountSide: 'to', // the wire's amount_side reaches the corridor verbatim
      payoutPubkey: XONLY,
      claimPacket: 'sealed-packet',
    })
    expect(outcome.kind).toBe('refused')
  })

  /**
   * The reason the absent case is handled by name rather than left to fall
   * through: a solver that does not serve a corridor should say so, and the
   * send handler would otherwise answer for a pair it knows nothing about.
   */
  it('refuses a receive pair by name when that corridor is not served', async () => {
    const outcome = await dispatch(sendServices, lightningReceivePayload())
    expect(outcome.kind).toBe('invalid')
    expect(outcome.payload).toMatchObject({ reason: 'unsupported_pair' })
  })

  it('never reaches the corridor with a payload its schema rejects', async () => {
    const quote = vi.fn()
    const outcome = await dispatch(
      { ...sendServices, receive: { quote } as never },
      lightningReceivePayload({ profile: { payment_hash: 'not-hex' } }),
    )
    expect(quote).not.toHaveBeenCalled()
    expect(outcome.payload).toMatchObject({ reason: 'unsupported_payload' })
  })

  it('passes an accepted quote back as a quote', async () => {
    const quote = vi.fn().mockResolvedValue(receiveQuote)
    const outcome = await dispatch({ ...sendServices, receive: { quote } as never }, lightningReceivePayload())
    expect(outcome.kind).toBe('quote')
    expect(outcome.payload).toMatchObject({ pair: RFQ_PAIR_RECEIVE, to_amount: 5000 })
  })

  it('validates the negotiated UnifiedHTLC receive quote before returning it', async () => {
    const quote = vi.fn().mockResolvedValue({
      ...receiveQuote,
      swap: { ...receiveQuote.swap, contractVersion: RFQ_UNIFIED_HTLC_V1 },
    })
    const withdrawQuote = vi.fn(async () => {})
    const services = { ...sendServices, receive: { quote, withdrawQuote } as never }
    const request = lightningReceivePayload({ contract_versions: [RFQ_UNIFIED_HTLC_V1] })
    const outcome = await dispatch(services, request)
    expect(outcome.payload).toMatchObject({
      contract_version: RFQ_UNIFIED_HTLC_V1,
      profile: {
        amount: '5000',
        refund_without_receiver_delay: receiveQuote.swap.refundWithoutReceiverDelay,
        solver_refund_pk_script: receiveQuote.swap.solverRefundPkScript,
      },
    })

    // A mistakenly loaded baseline row has no profile.amount under the new version.
    quote.mockResolvedValueOnce(receiveQuote)
    await expect(dispatch(services, request)).rejects.toThrow(/UnifiedHTLC quote schema: .*profile.amount/)
    expect(withdrawQuote).toHaveBeenCalledOnce()
  })
})
