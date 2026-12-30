import { UnifiedHTLC } from '@arkade-os/sdk'
import { scriptHashFromPaymentHash } from '@arkade-os/solver-core/core/preimage.js'
import {
  encodeControlBlock,
  type OnchainHtlc,
  type OnchainNetworkProfile,
} from '@arkade-os/solver-rails/onchain/htlc.js'
import { assistedRefundFor } from './assistedOnchainRefund.js'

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
> &
  ReturnType<typeof assistedRefundFor> & {
    refundSequence: number
    /** The leaves through which anyone may refund the coin to `senderScript`, on L1 or in a batch registration. */
    covenantRefundScripts: Uint8Array[]
  }

const BIP68_SECONDS_FLAG = 1 << 22

const p2trProgram = (pkScript: Uint8Array, field: string): Uint8Array => {
  if (pkScript.length !== 34 || pkScript[0] !== 0x51 || pkScript[1] !== 0x20) {
    throw new Error(`${field} must be a P2TR pkScript`)
  }
  return pkScript.subarray(2)
}

/** The § 7.1.3.1 Bitcoin lockup. */
export const buildUnifiedOnchainHtlc = (params: UnifiedOnchainHtlcParams): UnifiedOnchainHtlc => {
  const csvUnits = params.refundDelay / 512
  if (!Number.isInteger(csvUnits) || csvUnits <= 0 || csvUnits > 0xffff) {
    throw new Error(`refund delay ${params.refundDelay} is not a BIP68 count of 512-second units`)
  }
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
  const leaf = (name: string) => {
    const fn = script.functionByName(name)
    if (!fn) throw new Error(`missing UnifiedHTLC leaf ${name}`)
    return fn
  }
  const refund = leaf('unilateralRefundWithoutReceiver')
  return {
    address: script.onchainAddress(params.network),
    pkScript: script.pkScript,
    refundScript: refund.leafScript,
    refundControlBlock: encodeControlBlock(refund.tapLeafScript[0]),
    refundLocktime: 0,
    refundSequence: BIP68_SECONDS_FLAG | csvUnits,
    ...assistedRefundFor(script, leaf('refundWithoutReceiver'), params),
    covenantRefundScripts: ['nonInteractiveRefund', 'nonInteractiveRefundWithoutReceiver'].map(
      (name) => leaf(name).leafScript,
    ),
  }
}
