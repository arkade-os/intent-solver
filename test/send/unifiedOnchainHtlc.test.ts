import { describe, it, expect } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { SigHash } from '@scure/btc-signer'
import { ONCHAIN_NETWORKS } from '@arkade-os/solver-rails/onchain/htlc.js'
import {
  buildOnchainRefundTx,
  estimateRefundTxVsize,
  signOnchainRefundTx,
} from '@arkade-os/solver-rails/onchain/refund.js'
import { buildUnifiedOnchainHtlc } from '@arkade-os/solver-corridors/send/unifiedOnchainHtlc.js'
import { evaluateOnchainSendAcceptance, htlcRefundOpensAt } from '@arkade-os/solver-core/core/onchainSend.js'
import {
  ONCHAIN_CLAIM_MARGIN_SECONDS,
  ONCHAIN_ORDER_MARGIN_SECONDS,
  ONCHAIN_SECONDS_PER_BLOCK,
} from '@arkade-os/solver-core/core/onchainSend.js'

const secret = (n: number) => new Uint8Array(32).fill(n)
const pub = (n: number) => schnorr.getPublicKey(secret(n))
const p2tr = (n: number) => Uint8Array.from([0x51, 0x20, ...pub(n)])

const terms = {
  network: ONCHAIN_NETWORKS.regtest,
  paymentHash: hex.encode(secret(7)),
  claimPubkey: pub(2),
  refundPubkey: pub(3),
  operatorPubkey: pub(4),
  refundLocktime: 1_800_011_400,
  refundDelay: 17_408,
  claimDelay: 25_088,
  payoutPkScript: p2tr(5),
  refundPkScript: p2tr(6),
  amountSats: 50_000,
  maxNetworkFeeSats: 300,
}
const htlc = buildUnifiedOnchainHtlc(terms)

describe('unified-htlc-v1 Bitcoin lockup', () => {
  // Derived with @arkade-os/swap's covenantOnchainHtlc from the same terms.
  it('derives the address the client derives', () => {
    expect(htlc.address).toBe('bcrt1p0r7wcfsny5y2c9x7zfhpn6f00xj7e9j7g4fh98kdpyhum5ypkxsqd6qt6g')
    expect(hex.encode(htlc.pkScript)).toBe('512078fcec26132508ac14de126e19e92f79a5ec965e4553729ecd092fcdd081b1a0')
  })

  it('refunds through the solo CSV leaf with the solver key alone', async () => {
    const params = {
      htlc,
      fundingTxid: 'f'.repeat(64),
      fundingVout: 1,
      fundingValueSats: 50_000,
      destinationScript: p2tr(6),
      payoutAmountSats: 49_500n,
    }
    const unsigned = buildOnchainRefundTx(params)
    expect(unsigned.getInput(0).sequence).toBe((1 << 22) | (17_408 / 512))
    expect(unsigned.lockTime).toBe(0)
    const signed = await signOnchainRefundTx(unsigned, {
      sign: async (tx, indexes) => {
        const clone = tx.clone()
        for (const index of indexes ?? [0]) clone.signIdx(secret(3), index, [SigHash.DEFAULT])
        return clone
      },
    })
    const witness = signed.getInput(0).finalScriptWitness
    expect(witness?.map((item) => item.length)).toEqual([64, htlc.refundScript.length, htlc.refundControlBlock.length])
    expect(signed.vsize).toBeLessThanOrEqual(estimateRefundTxVsize(params))
  })

  it('refuses a refund delay BIP68 cannot encode', () => {
    for (const refundDelay of [17_409, 0, 512 * 0x10000]) {
      expect(() => buildUnifiedOnchainHtlc({ ...terms, refundDelay, claimDelay: refundDelay + 512 })).toThrow(/BIP68/)
    }
  })

  it("quotes delays the client's window checks accept", () => {
    const now = 1_800_000_000
    const terms = evaluateOnchainSendAcceptance({
      amountSats: 50_000,
      limits: { minSats: 1, maxSats: 100_000 },
      unilateralClaimDelay: 512,
      now,
      unifiedHtlc: true,
      boardingExitDelay: 8192,
    })
    if (!terms.accept || !terms.htlcRefundDelay || !terms.htlcClaimDelay) throw new Error('refused')
    expect(terms.htlcRefundDelay).toBe(17_408)
    expect(terms.htlcClaimDelay).toBeGreaterThan(terms.htlcRefundDelay)
    // verifyCovenantOnchainWindow in @arkade-os/swap, for a client up to 512s behind the solver's clock.
    const clientNow = now - 512
    expect(terms.htlcLocktime + ONCHAIN_CLAIM_MARGIN_SECONDS).toBeLessThan(clientNow + terms.htlcRefundDelay)
    const recourse =
      terms.htlcLocktime -
      clientNow +
      terms.minConfirmations * ONCHAIN_SECONDS_PER_BLOCK +
      terms.htlcRefundDelay +
      ONCHAIN_ORDER_MARGIN_SECONDS
    expect(terms.refundLocktime).toBeGreaterThanOrEqual(clientNow + recourse)
    expect(terms.refundLocktime).toBeGreaterThan(htlcRefundOpensAt(terms))
  })

  it('refuses UnifiedHTLC if boarding or the resulting refund ladder cannot be encoded', () => {
    const params = {
      amountSats: 20_898,
      limits: { minSats: 1, maxSats: 100_000 },
      unilateralClaimDelay: 605_184,
      now: 1_800_000_000,
    }
    const unaligned = 7_776_256 - 1
    const claimOverflow = 512 * 0xffff
    const arkadeRefundOverflow = 512 * (0xffff - 16)
    for (const boardingExitDelay of [undefined, 0, 144, NaN, unaligned, claimOverflow, arkadeRefundOverflow]) {
      expect(evaluateOnchainSendAcceptance({ ...params, unifiedHtlc: true, boardingExitDelay })).toEqual({
        accept: false,
        reason: 'contract_version_unsupported',
      })
      expect(evaluateOnchainSendAcceptance({ ...params, boardingExitDelay }).accept).toBe(true)
    }
  })
})
