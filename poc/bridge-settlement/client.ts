import { ArkAddress, asset, type IWallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { InMemoryAssetSwapRepository } from '@arkade-os/swap'
import { cancelOffer, createOffer } from '@arkade-os/swap/protocol'
import type { BridgeAdapter } from './adapter.js'
import { verifyBinding, type BridgeIdentity } from './identity.js'
import { observeExternalReceipt, evmRpc } from './evm.js'
import { RouteStore } from './persist.js'
import { bridgeHopOf, nisHopOf } from './solver.js'
import type { ComposedQuote, RouteRecord, RouteState, SettlementObservation } from './types.js'

export interface ClientVerifyInput {
  quote: ComposedQuote
  identity: BridgeIdentity
  adapter: BridgeAdapter
  expectedRecipient: string
  expectedAssetId: string
  expectedToken: string
  expectedChain: string
  makerPublicKey: string
  nowMs?: number
  fillMarginSeconds: number
}

/** Independent of the solver: pinned identity, live bridge quote, bound route fields. */
export const verifyComposedQuote = async (input: ClientVerifyInput): Promise<void> => {
  const nis = nisHopOf(input.quote)
  const hop = bridgeHopOf(input.quote)
  const nowMs = input.nowMs ?? Date.now()
  if (input.quote.recipient.toLowerCase() !== input.expectedRecipient.toLowerCase()) {
    throw new Error('composed recipient does not match the approved recipient')
  }
  if (hop.recipient.toLowerCase() !== input.expectedRecipient.toLowerCase()) {
    throw new Error('bridge hop recipient does not match the approved recipient')
  }
  if (hop.wrapped_asset_id !== input.expectedAssetId || input.quote.wrapped_asset_id !== input.expectedAssetId) {
    throw new Error('wrapped asset does not match the approved mapping')
  }
  if (hop.token.toLowerCase() !== input.expectedToken.toLowerCase()) {
    throw new Error('external token does not match the approved mapping')
  }
  if (hop.chain !== input.expectedChain) throw new Error('external chain does not match the approved mapping')
  if (hop.bridge_id !== input.identity.bridgeId) throw new Error('bridge_id does not match the pinned bridge')
  if (nis.receive_address !== hop.deposit_target) {
    throw new Error('NIS receive address is not the bridge deposit target')
  }
  if (nis.maker_public_key !== input.makerPublicKey) {
    throw new Error('NIS cancellation key is not this wallet')
  }
  if (nis.to_amount !== hop.wrapped_amount) throw new Error('NIS payout amount is not the wrapped hop amount')
  if (hop.expiry_ms <= nowMs) throw new Error('bridge quote has expired')
  const nisValidMs = nis.valid_until * 1000
  if (hop.expiry_ms < nisValidMs + input.fillMarginSeconds * 1000) {
    throw new Error('bridge quote does not remain valid through the NIS fill window')
  }

  const live = await input.adapter.progress(hop.quote_id)
  verifyBinding(
    {
      id: hop.quote_id,
      type: 'unwrap',
      chain: hop.chain,
      ticker: live.ticker,
      receiver: hop.recipient,
      treasury: hop.deposit_target,
      min_amount: hop.min_amount,
      service_fee_bps: hop.service_fee_bps,
      network_fee_amount: hop.network_fee_amount,
      expiry: hop.expiry_ms,
      wrapped_asset_id: hop.wrapped_asset_id,
      signature: hop.signature,
      identity_pubkey: hop.identity_pubkey,
    },
    input.identity.pubkey,
  )
  if (live.treasury !== hop.deposit_target) throw new Error('bridge treasury was substituted')
  if (live.receiver.toLowerCase() !== hop.recipient.toLowerCase()) throw new Error('bridge recipient was substituted')
  if (live.wrapped_asset_id !== hop.wrapped_asset_id) throw new Error('bridge wrapped asset was substituted')
  if (live.chain !== hop.chain) throw new Error('bridge chain was substituted')
  if (live.status === 'expired' || live.expiry <= nowMs) throw new Error('bridge quote has expired')
}

export interface AcceptDeps {
  wallet: IWallet
  store: RouteStore
  emulatorPubkey: string
  verify: ClientVerifyInput
}

export const acceptAndFund = async (deps: AcceptDeps): Promise<RouteRecord> => {
  const existing = deps.store.get(deps.verify.quote.route_id)
  if (existing?.fundingTxid || existing?.failureReason === 'funding' || existing?.state === 'funded') {
    throw new Error('route already funded')
  }
  await verifyComposedQuote(deps.verify)

  const nis = nisHopOf(deps.verify.quote)
  const hop = bridgeHopOf(deps.verify.quote)
  const makerAddress = await deps.wallet.getAddress()
  const makerPublicKey = hex.encode(await deps.wallet.identity.xOnlyPublicKey())
  if (makerPublicKey !== nis.maker_public_key) throw new Error('wallet key does not match the quoted cancellation key')

  const offer = await createOffer(deps.wallet, {
    receiveAddress: hop.deposit_target,
    wantAmount: BigInt(nis.to_amount),
    wantAsset: asset.AssetId.fromString(nisHopAsset(nis.pair)),
    emulatorPubkey: deps.emulatorPubkey,
    contractVersion: 'asset-swap-v2',
    maker: {
      pkScript: ArkAddress.decode(makerAddress).pkScript,
      publicKey: hex.decode(makerPublicKey),
    },
  })
  if (offer.address !== nis.offer_address) {
    throw new Error('locally derived NIS address does not match the solver quote')
  }

  const record: RouteRecord = {
    routeId: deps.verify.quote.route_id,
    quote: deps.verify.quote,
    state: 'quoted',
    offerHex: offer.offerHex,
    offerAddress: offer.address,
    failureReason: 'funding',
  }
  deps.store.put(record)

  const fundingTxid = await deps.wallet.send({
    address: offer.address,
    amount: Number(nis.from_amount),
    extensions: [offer.extension],
  })
  record.fundingTxid = fundingTxid
  record.state = 'funded'
  record.failureReason = undefined
  deps.store.put(record)
  return record
}

const nisHopAsset = (pair: string): string => {
  const to = pair.split('->')[1]
  if (!to?.startsWith('arkade:')) throw new Error(`NIS pair ${pair} has no Arkade payout leg`)
  return to.slice('arkade:'.length)
}

export const cancelUnfilled = async (wallet: IWallet, store: RouteStore, routeId: string): Promise<RouteRecord> => {
  const record = store.get(routeId)
  if (!record) throw new Error(`unknown route ${routeId}`)
  if (record.state === 'nis_filled' || record.state === 'settled' || record.state === 'unresolved') {
    throw new Error('a filled NIS cannot be rolled back')
  }
  if (!record.offerHex || !record.fundingTxid || !record.offerAddress) {
    throw new Error('route was never funded')
  }
  await cancelOffer(wallet, record.offerHex, {
    repository: new InMemoryAssetSwapRepository(),
    fundingTxid: record.fundingTxid,
    swapAddress: record.offerAddress,
  })
  record.state = 'cancelled'
  store.put(record)
  return record
}

export interface TrackDeps {
  store: RouteStore
  adapter: BridgeAdapter
  evmRpcUrl: string
  token: string
  minConfirmations: number
  nisFilled: (rfqId: string) => Promise<{ filled: boolean; fillTxid?: string }>
}

export const trackRoute = async (deps: TrackDeps, routeId: string): Promise<RouteRecord> => {
  const record = deps.store.get(routeId)
  if (!record) throw new Error(`unknown route ${routeId}`)
  if (record.state === 'settled' || record.state === 'cancelled') return record

  const nis = nisHopOf(record.quote)
  const hop = bridgeHopOf(record.quote)
  const fill = await deps.nisFilled(nis.rfq_id)
  if (fill.filled) {
    record.fillTxid = fill.fillTxid
    if (record.state === 'funded' || record.state === 'quoted') record.state = 'nis_filled'
  }

  const bridge = await deps.adapter.progress(hop.quote_id)
  if (record.state === 'nis_filled' || record.state === 'unresolved' || record.state === 'unknown') {
    if (bridge.status === 'failed' || bridge.status === 'expired') {
      record.state = 'unresolved'
      record.failureReason = `bridge ${bridge.status} after NIS fill; BTC is not refunded`
      deps.store.put(record)
      return record
    }
    if (bridge.payout_tx_hash) {
      if (record.payoutTxHash && record.payoutTxHash !== bridge.payout_tx_hash) {
        throw new Error('bridge reported a second payout hash')
      }
      record.payoutTxHash = bridge.payout_tx_hash
      const observation = await observeExternalReceipt(evmRpc(deps.evmRpcUrl), bridge.payout_tx_hash, {
        token: deps.token,
        recipient: hop.recipient,
        amount: BigInt(record.quote.to_amount),
        minConfirmations: deps.minConfirmations,
      })
      applyObservation(record, observation)
    } else if (record.state === 'nis_filled') {
      record.state = 'unknown'
      record.failureReason = 'NIS filled; external receipt not yet observed'
    }
  }
  deps.store.put(record)
  return record
}

const applyObservation = (record: RouteRecord, observation: SettlementObservation): void => {
  if (observation.kind === 'settled') {
    record.state = 'settled'
    record.failureReason = undefined
    return
  }
  if (observation.kind === 'unknown') {
    record.state = 'unknown'
    record.failureReason = observation.reason
    return
  }
  record.state = 'unresolved'
  record.failureReason = observation.reason
}

export type { RouteState }
