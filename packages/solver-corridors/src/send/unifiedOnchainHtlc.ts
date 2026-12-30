import { arkade, UnifiedHTLC } from '@arkade-os/sdk'
import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import { isUnifiedHtlc, ONCHAIN_PAYOUT_SCRIPT, RFQ_UNIFIED_HTLC_V2 } from '@arkade-os/solver-core/core/rfqContract.js'
import bitcoinV2 from './unified-htlc-v2.json' with { type: 'json' }
import { scriptHashFromPaymentHash } from '@arkade-os/solver-core/core/preimage.js'
import {
  encodeControlBlock,
  type OnchainHtlc,
  type OnchainNetworkProfile,
} from '@arkade-os/solver-rails/onchain/htlc.js'

export interface UnifiedOnchainHtlcParams {
  contractVersion?: string | null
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
> & {
  refundSequence: number
  /** The leaves through which anyone may refund the coin to `senderScript`, on L1 or in a batch registration. */
  covenantRefundScripts: Uint8Array[]
}

const BIP68_SECONDS_FLAG = 1 << 22
const v2Program = arkade.programFromArtifact(bitcoinV2 as Parameters<typeof arkade.programFromArtifact>[0], {
  singleOperatorKey: true,
})

const inspectPayout = (script: Uint8Array) => {
  if (!ONCHAIN_PAYOUT_SCRIPT.test(hex.encode(script))) throw new Error('invalid Bitcoin payout script')
  if (script[0] === 0x51) return { version: 1, program: script.subarray(2) }
  if (script[0] === 0) return { version: 0, program: script.subarray(2) }
  return { version: -1, program: sha256(script) }
}

const p2trProgram = (pkScript: Uint8Array, field: string): Uint8Array => {
  if (pkScript.length !== 34 || pkScript[0] !== 0x51 || pkScript[1] !== 0x20) {
    throw new Error(`${field} must be a P2TR pkScript`)
  }
  return pkScript.subarray(2)
}

/** The § 7.1.3.1 Bitcoin lockup; its refund is the solver's solo CSV leaf, which needs no co-signer. */
export const buildUnifiedOnchainHtlc = (params: UnifiedOnchainHtlcParams): UnifiedOnchainHtlc => {
  if (params.contractVersion != null && !isUnifiedHtlc(params.contractVersion)) {
    throw new Error('unknown unified Bitcoin lockup version')
  }
  const csvUnits = params.refundDelay / 512
  if (!Number.isInteger(csvUnits) || csvUnits <= 0 || csvUnits > 0xffff) {
    throw new Error(`refund delay ${params.refundDelay} is not a BIP68 count of 512-second units`)
  }
  const refundDelay = { type: 'seconds' as const, value: BigInt(params.refundDelay) }
  const payout = params.contractVersion === RFQ_UNIFIED_HTLC_V2 ? inspectPayout(params.payoutPkScript) : undefined
  const options: UnifiedHTLC.Options = {
    rail: 'bitcoin',
    sender: params.refundPubkey,
    receiver: params.claimPubkey,
    operatorKey: params.operatorPubkey,
    preimageHash: scriptHashFromPaymentHash(params.paymentHash),
    refundLocktime: BigInt(params.refundLocktime),
    jointRefundDelay: refundDelay,
    soloRefundDelay: refundDelay,
    claimDelay: { type: 'seconds', value: BigInt(params.claimDelay) },
    // The pinned SDK validates v1 terms. V2 replaces this key with the inspected destination in bitcoinV2Script.
    receiverScript: payout ? params.claimPubkey : p2trProgram(params.payoutPkScript, 'payout_pk_script'),
    senderScript: p2trProgram(params.refundPkScript, 'htlc_refund_pk_script'),
    minClaimSat: BigInt(params.amountSats - params.maxNetworkFeeSats),
    claimFeeCapSat: BigInt(params.maxNetworkFeeSats),
    // Validation input only, not a script argument.
    minExitDelay: refundDelay,
  }
  const script = payout ? bitcoinV2Script(options, payout) : UnifiedHTLC.script(options)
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
    covenantRefundScripts: ['nonInteractiveRefund', 'nonInteractiveRefundWithoutReceiver'].map(
      (name) => leaf(name).leafScript,
    ),
  }
}

const bitcoinV2Script = (options: UnifiedHTLC.Options, payout: ReturnType<typeof inspectPayout>) => {
  const { receiverScript, ...args } = UnifiedHTLC.args(options)
  return new arkade.ArkadeProgramScript(
    v2Program,
    {
      ...args,
      'receiverScript.version': payout.version,
      'receiverScript.program': payout.program,
    },
    { operatorKey: options.operatorKey },
  )
}
