import { UnifiedHTLC } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { scriptHashFromPaymentHash } from '@arkade-os/solver-core/core/preimage.js'
import {
  encodeControlBlock,
  keyPathPkScript,
  type OnchainHtlc,
  type OnchainNetworkProfile,
} from '@arkade-os/solver-rails/onchain/htlc.js'

export interface UnifiedOnchainHtlcParams {
  network: OnchainNetworkProfile
  paymentHash: string
  /** x-only, the client: `receiver`. */
  claimPubkey: Uint8Array
  /** x-only, the solver: `sender`. */
  refundPubkey: Uint8Array
  operatorPubkey: Uint8Array
  refundLocktime: number
  refundDelay: number
  claimDelay: number
  payoutPkScript: Uint8Array
  refundPkScript: Uint8Array
  amountSats: number
  maxNetworkFeeSats: number
}

export type UnifiedOnchainHtlc = Pick<
  OnchainHtlc,
  'address' | 'pkScript' | 'refundScript' | 'refundControlBlock' | 'refundLocktime'
> & { refundSequence: number }

const BIP68_SECONDS_FLAG = 1 << 22

const p2trProgram = (pkScript: Uint8Array, field: string): Uint8Array => {
  if (pkScript.length !== 34 || pkScript[0] !== 0x51 || pkScript[1] !== 0x20) {
    throw new Error(`${field} must be a P2TR pkScript`)
  }
  return pkScript.subarray(2)
}

/** The § 7.1.3.1 Bitcoin lockup; its refund is the solver's solo CSV leaf, which needs no co-signer. */
export const buildUnifiedOnchainHtlc = (params: UnifiedOnchainHtlcParams): UnifiedOnchainHtlc => {
  const refundDelay = { type: 'seconds' as const, value: BigInt(params.refundDelay) }
  const script = UnifiedHTLC.script({
    rail: 'bitcoin',
    sender: params.refundPubkey,
    receiver: params.claimPubkey,
    operatorKey: params.operatorPubkey,
    preimageHash: scriptHashFromPaymentHash(params.paymentHash),
    refundLocktime: BigInt(params.refundLocktime),
    jointRefundDelay: refundDelay,
    soloRefundDelay: refundDelay,
    claimDelay: { type: 'seconds', value: BigInt(params.claimDelay) },
    receiverScript: p2trProgram(params.payoutPkScript, 'payout_pk_script'),
    senderScript: p2trProgram(params.refundPkScript, 'htlc_refund_pk_script'),
    minClaimSat: BigInt(params.amountSats - params.maxNetworkFeeSats),
    claimFeeCapSat: BigInt(params.maxNetworkFeeSats),
    // Validation input only, not a script argument.
    minExitDelay: refundDelay,
  })
  const refund = script.functionByName('unilateralRefundWithoutReceiver')
  if (!refund) throw new Error('missing UnifiedHTLC leaf unilateralRefundWithoutReceiver')
  return {
    address: script.onchainAddress(params.network),
    pkScript: script.pkScript,
    refundScript: refund.leafScript,
    refundControlBlock: encodeControlBlock(refund.tapLeafScript[0]),
    refundLocktime: 0,
    refundSequence: BIP68_SECONDS_FLAG | (params.refundDelay / 512),
  }
}

/**
 * `paySender`'s destination. The solver refunds through the solo leaf to its wallet, whatever its
 * address type, so a wallet that is not P2TR pins the HTLC key's own output for the covenant path.
 */
export const unifiedHtlcRefundPkScript = (destination: Uint8Array, htlcPubkey: string): string => {
  const wallet = hex.encode(destination)
  return /^5120[0-9a-f]{64}$/.test(wallet) ? wallet : hex.encode(keyPathPkScript(hex.decode(htlcPubkey)))
}
