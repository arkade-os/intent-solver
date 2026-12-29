/**
 * Contract version identifiers for the RFQ swap methods.
 *
 * The RFQ envelope has its own integer protocol version (`v`). This is a
 * different axis: which settlement contract/program an RFQ method compiles to.
 * The identifiers are strings so a method can use a stable name today and a
 * content hash of its contract, program or compiled artifact later without a
 * schema or storage migration.
 */
import {
  ASSET_SWAP_DIRECTED as RFQ_ASSET_SWAP_DIRECTED,
  ASSET_SWAP_DIRECTED_NONCE as RFQ_ASSET_SWAP_DIRECTED_NONCE,
  ASSET_SWAP_DIRECTED_NONCE_V2 as RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
  ASSET_SWAP_V2 as RFQ_ASSET_SWAP_V2,
  UNIFIED_HTLC_V1 as RFQ_UNIFIED_HTLC_V1,
} from '@arkade-os/swap/rfq-contract'
import type { AssetPair } from './assetRfq.js'

export { RFQ_ASSET_SWAP_V2, RFQ_ASSET_SWAP_DIRECTED, RFQ_ASSET_SWAP_DIRECTED_NONCE, RFQ_ASSET_SWAP_DIRECTED_NONCE_V2 }
export const ASSET_RFQ_CONTRACT_VERSIONS = [
  RFQ_ASSET_SWAP_DIRECTED_NONCE,
  RFQ_ASSET_SWAP_DIRECTED,
  RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
] as const
/** The versions whose `fulfill` binds the RFQ nonce: the only ones a two-asset quote may use. */
export const NONCE_RFQ_CONTRACT_VERSIONS: readonly string[] = [
  RFQ_ASSET_SWAP_DIRECTED_NONCE,
  RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
]

export const bindsRfqNonce = (version: string | undefined): boolean =>
  version !== undefined && NONCE_RFQ_CONTRACT_VERSIONS.includes(version)

export const assetRfqContractVersionsFor = (pair: AssetPair): readonly string[] =>
  pair.from !== null && pair.to !== null ? NONCE_RFQ_CONTRACT_VERSIONS : ASSET_RFQ_CONTRACT_VERSIONS

export const RFQ_LIGHTNING_SEND_V2 = 'lightning-send-v2'
export const RFQ_LIGHTNING_RECEIVE_V2 = 'lightning-receive-v2'
export const RFQ_ONCHAIN_SEND_V2 = 'onchain-send-v2'
export { RFQ_UNIFIED_HTLC_V1 }
export const RFQ_UNIFIED_HTLC_V2 = 'unified-htlc-v2'
export const isUnifiedHtlc = (
  version: string | null | undefined,
): version is typeof RFQ_UNIFIED_HTLC_V1 | typeof RFQ_UNIFIED_HTLC_V2 =>
  version === RFQ_UNIFIED_HTLC_V1 || version === RFQ_UNIFIED_HTLC_V2

export const ONCHAIN_PAYOUT_SCRIPT =
  /^(?:(?:5120|0020)[0-9a-f]{64}|0014[0-9a-f]{40}|76a914[0-9a-f]{40}88ac|a914[0-9a-f]{40}87)$/

export const RFQ_EVM_SEND_V1 = 'evm-send-v1'
export const RFQ_EVM_RECEIVE_V1 = 'evm-receive-v1'

/** The versions this build serves when `rfq.contractVersions` is unset. */
export const RFQ_CONTRACT_VERSIONS = [
  RFQ_LIGHTNING_SEND_V2,
  RFQ_LIGHTNING_RECEIVE_V2,
  RFQ_ONCHAIN_SEND_V2,
  RFQ_ASSET_SWAP_DIRECTED_NONCE,
  RFQ_ASSET_SWAP_DIRECTED,
  RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
  RFQ_EVM_SEND_V1,
  RFQ_EVM_RECEIVE_V1,
  RFQ_UNIFIED_HTLC_V1,
  RFQ_UNIFIED_HTLC_V2,
] as const

/**
 * A config-safe version identifier: a name, a content hash, or an
 * `algorithm:digest` spelling. Commas are excluded because the env form is a
 * comma-separated list.
 */
export const RFQ_CONTRACT_VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export type RfqContractVersion = string

/** Whether a version is served: the operator's list when one is set (non-null), else this build's defaults. */
export const rfqContractEnabled = (configured: readonly string[] | null, version: string): boolean =>
  (configured ?? (RFQ_CONTRACT_VERSIONS as readonly string[])).includes(version)
