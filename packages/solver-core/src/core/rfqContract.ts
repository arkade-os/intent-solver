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
] as const

/**
 * A config-safe version identifier: a name, a content hash, or an
 * `algorithm:digest` spelling. Commas are excluded because the env form is a
 * comma-separated list.
 */
export const RFQ_CONTRACT_VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export type RfqContractVersion = string

/** The first arkd release that signs for a covenant-tweaked operator key (ArkLabsHQ/arkd#127). */
export const MIN_COVENANT_SIGNER_ARKD = '0.9.27'

const COVENANT_SIGNER_VERSIONS: readonly string[] = [RFQ_UNIFIED_HTLC_V1, RFQ_ASSET_SWAP_DIRECTED_NONCE_V2]

const releaseOf = (version: string): { parts: number[]; preRelease: boolean } | null => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(version)
  return match ? { parts: match.slice(1, 4).map(Number), preRelease: match[4] !== undefined } : null
}

/**
 * The versions not to quote against an arkd reporting `reported`: one read as older than the minimum, or
 * as a pre-release of it, since some of its release candidates lack the change. An unreadable string is
 * not judged: operators do not always advertise a version (mutinynet's `/v1/info` leaves it empty).
 */
export const withheldContractVersions = (reported: string): ReadonlySet<string> => {
  const found = releaseOf(reported)
  const minimum = releaseOf(MIN_COVENANT_SIGNER_ARKD)!.parts
  const differs = found?.parts.findIndex((part, i) => part !== minimum[i])
  const enough = found === null || (differs === -1 ? !found.preRelease : found.parts[differs!]! > minimum[differs!]!)
  return new Set(enough ? [] : COVENANT_SIGNER_VERSIONS)
}

/** Whether a version is served: the operator's list when one is set (non-null), else this build's defaults. */
export const rfqContractEnabled = (
  configured: readonly string[] | null,
  version: string,
  withheld?: ReadonlySet<string>,
): boolean => !withheld?.has(version) && (configured ?? (RFQ_CONTRACT_VERSIONS as readonly string[])).includes(version)
