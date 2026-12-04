import { describe, expect, it } from 'vitest'
import * as rfqContract from '@arkade-os/solver-core/core/rfqContract.js'
import {
  RFQ_ASSET_SWAP_V2,
  RFQ_ASSET_SWAP_DIRECTED,
  RFQ_ASSET_SWAP_DIRECTED_NONCE,
  RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
  RFQ_CONTRACT_VERSIONS,
  RFQ_EVM_RECEIVE_V1,
  RFQ_EVM_SEND_V1,
  RFQ_LIGHTNING_RECEIVE_V2,
  RFQ_LIGHTNING_SEND_V2,
  RFQ_ONCHAIN_SEND_V2,
  RFQ_UNIFIED_HTLC_V1,
  rfqContractEnabled,
  withheldContractVersions,
} from '@arkade-os/solver-core/core/rfqContract.js'

describe('RFQ contract versions', () => {
  it('serves the three directed asset swap contracts and the other built-in methods', () => {
    expect(RFQ_CONTRACT_VERSIONS).toEqual([
      RFQ_LIGHTNING_SEND_V2,
      RFQ_LIGHTNING_RECEIVE_V2,
      RFQ_ONCHAIN_SEND_V2,
      RFQ_ASSET_SWAP_DIRECTED_NONCE,
      RFQ_ASSET_SWAP_DIRECTED,
      RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
      RFQ_EVM_SEND_V1,
      RFQ_EVM_RECEIVE_V1,
      RFQ_UNIFIED_HTLC_V1,
    ])
  })

  it('uses stable string identifiers that can be names or content hashes', () => {
    expect(RFQ_CONTRACT_VERSIONS.every((version) => typeof version === 'string' && version.length > 0)).toBe(true)
    expect(RFQ_CONTRACT_VERSIONS).toEqual([
      'lightning-send-v2',
      'lightning-receive-v2',
      'onchain-send-v2',
      'asset-swap-directed-nonce',
      'asset-swap-directed',
      'asset-swap-directed-nonce-v2',
      'evm-send-v1',
      'evm-receive-v1',
      'unified-htlc-v1',
    ])
  })

  it('still names v2, which offer swaps and old RFQ rows use, and no longer v3', () => {
    expect(RFQ_ASSET_SWAP_V2).toBe('asset-swap-v2')
    expect(Object.keys(rfqContract)).not.toContain('RFQ_ASSET_SWAP_V3')
  })

  it('serves the build defaults while unset, and only the operator list once set', () => {
    expect(rfqContractEnabled(null, RFQ_UNIFIED_HTLC_V1)).toBe(true)
    expect(rfqContractEnabled([RFQ_LIGHTNING_SEND_V2], RFQ_UNIFIED_HTLC_V1)).toBe(false)
    expect(rfqContractEnabled(null, RFQ_ASSET_SWAP_DIRECTED)).toBe(true)
    expect(rfqContractEnabled(null, RFQ_ASSET_SWAP_V2)).toBe(false)
    expect(rfqContractEnabled(null, 'custom-v1')).toBe(false)
    expect(rfqContractEnabled(['custom-v1'], RFQ_ASSET_SWAP_DIRECTED)).toBe(false)
  })
})

describe('withheldContractVersions', () => {
  it.each(['v0.9.27', '0.9.27', 'v0.9.28', 'v0.9.28-dev', 'v0.10.0', 'v1.0.0'])(
    'withholds nothing from %s',
    (version) => {
      expect(withheldContractVersions(version).size).toBe(0)
    },
  )

  it.each(['', 'dev'])('withholds nothing from the unreadable version %j', (version) => {
    // operators do not always advertise one: mutinynet's /v1/info leaves it empty
    expect(withheldContractVersions(version).size).toBe(0)
  })

  it.each(['v0.9.26', 'v0.9.9', 'v0.8.40', 'v0.9.27-rc.7'])(
    'withholds the covenant-signer versions from %j',
    (version) => {
      const withheld = withheldContractVersions(version)
      expect([...withheld]).toEqual([RFQ_UNIFIED_HTLC_V1, RFQ_ASSET_SWAP_DIRECTED_NONCE_V2])
      expect(rfqContractEnabled(null, RFQ_UNIFIED_HTLC_V1, withheld)).toBe(false)
      expect(rfqContractEnabled([RFQ_UNIFIED_HTLC_V1], RFQ_UNIFIED_HTLC_V1, withheld)).toBe(false)
      expect(rfqContractEnabled(null, RFQ_LIGHTNING_SEND_V2, withheld)).toBe(true)
    },
  )
})
