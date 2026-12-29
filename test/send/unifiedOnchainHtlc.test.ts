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

describe('unified Bitcoin lockup', () => {
  it.each([
    [
      'wpkh',
      '001462c0a046dacce86ddd0343c6d3c7c79c2208ba0d',
      '5120aa48656effc2c8de616d190efd3ffdd8c67375749f71c863758463d2c168d34e',
    ],
    [
      'wsh',
      '002062c0a046dacce86ddd0343c6d3c7c79c2208ba0d9c9cf24a6d046d21d21f90f7',
      '512099bb338620c560edee40c6f86831cafd6c39d6e8669f9f0b027a7b75153845e5',
    ],
    [
      'tr',
      '512062c0a046dacce86ddd0343c6d3c7c79c2208ba0d9c9cf24a6d046d21d21f90f7',
      '5120c4832cbc0bd4d9008caf8f18cc52efb5e21da2df42dc99bcbb14995696b275a9',
    ],
    [
      'sh',
      'a91462c0a046dacce86ddd0343c6d3c7c79c2208ba0d87',
      '51201dd9249b300990321405d724fc51a5aa8cf23e52ddccb56e4ee811867a2c74f0',
    ],
    [
      'pkh',
      '76a91462c0a046dacce86ddd0343c6d3c7c79c2208ba0d88ac',
      '51205b43dab2780e2536807f48a74bc89a921fea427be83bdbd8854e879ba1d0f3c0',
    ],
  ])('matches the SDK v2 %s lockup', (_, script, expected) => {
    const htlc = buildUnifiedOnchainHtlc({
      ...terms,
      contractVersion: 'unified-htlc-v2',
      payoutPkScript: hex.decode(script),
    })
    expect(hex.encode(htlc.pkScript)).toBe(expected)
  })

  it('never restores an unknown version as a v1 lockup', () => {
    expect(() => buildUnifiedOnchainHtlc({ ...terms, contractVersion: 'unknown' })).toThrow(/version/)
  })

  // Derived with @arkade-os/swap's covenantOnchainHtlc from the same terms.
  it('derives the address the client derives', () => {
    expect(htlc.address).toBe('bcrt1p0r7wcfsny5y2c9x7zfhpn6f00xj7e9j7g4fh98kdpyhum5ypkxsqd6qt6g')
    expect(hex.encode(htlc.pkScript)).toBe('512078fcec26132508ac14de126e19e92f79a5ec965e4553729ecd092fcdd081b1a0')
  })

  it.each([undefined, 'unified-htlc-v2'])(
    'refunds through the solo CSV leaf with the solver key alone (%s)',
    async (contractVersion) => {
      const htlc = buildUnifiedOnchainHtlc({ ...terms, contractVersion })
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
      expect(witness?.map((item) => item.length)).toEqual([
        64,
        htlc.refundScript.length,
        htlc.refundControlBlock.length,
      ])
      expect(signed.vsize).toBeLessThanOrEqual(estimateRefundTxVsize(params))
    },
  )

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
    })
    if (!terms.accept || !terms.htlcRefundDelay || !terms.htlcClaimDelay) throw new Error('refused')
    expect(terms.htlcRefundDelay % 512).toBe(0)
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
})
