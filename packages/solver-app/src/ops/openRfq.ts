import { offerInventoryFrom } from '@arkade-os/solver-arkade/arkade/offerInventory.js'
import { parseAssetPair, resolveAssetQuote } from '@arkade-os/solver-core/core/assetRfq.js'
import { assetMarketFeedFor } from '@arkade-os/solver-core/core/assetMarketConfig.js'
import { giveSatsFor, payoutSatsFor, isCorridor } from '@arkade-os/solver-core/core/corridorPolicy.js'
import { convertAmount, convertQuoteToBase, type Price } from '@arkade-os/solver-core/core/priceFeed.js'
import type { OpenRfq, OpenRfqPrice } from '@arkade-os/solver-core/core/openRfq.js'
import { shortLegFor } from '@arkade-os/solver-core/core/rfqPairs.js'
import type { SolverCard } from '@arkade-os/solver-core/core/registryCard.js'
import { createMarketPriceFeed } from '@arkade-os/solver-core/price/feed.js'
import {
  assetRfqContractVersionsFor,
  RFQ_EVM_RECEIVE_V1,
  RFQ_EVM_SEND_V1,
  rfqContractEnabled,
} from '@arkade-os/solver-core/core/rfqContract.js'
import { descriptorFor } from '@arkade-os/solver-corridors/corridors/index.js'
import type { Services } from './services.js'

export const openRfqPairs = (card: SolverCard): string[] =>
  card.markets.flatMap((market) => {
    const base = (market.base_asset as { id: string }).id
    const quote = (market.quote_asset as { id: string }).id
    return [
      ...(BigInt(String(market.max_quote_amount ?? 0)) > 0n ? [`${base}->${quote}`] : []),
      ...(BigInt(String(market.max_base_amount ?? 0)) > 0n ? [`${quote}->${base}`] : []),
    ]
  })

export const openRfqPreview = (
  source: Services,
  options: {
    fetchPrice?: (url: string, path: string) => Promise<Price>
    now?: () => number
  } = {},
) => {
  const fetchPrice = options.fetchPrice ?? createMarketPriceFeed()
  const now = options.now ?? (() => Math.floor(Date.now() / 1000))
  return async (open: OpenRfq): Promise<OpenRfqPrice | undefined> => {
    const scope = { network: source.config.network, evmChainId: source.config.evmChain?.chainId }
    const [fromId, toId] = open.pair.split('->')
    const from = fromId ? shortLegFor(fromId, scope) : undefined
    const to = toId ? shortLegFor(toId, scope) : undefined
    if (!from || !to) return undefined
    const pair = `${from}->${to}`
    // `createCorridorSet` gates the QUOTE path only, so a disabled corridor is still in the set and would
    // price here — a bid the directed RFQ then refuses. Any one version serves: negotiation picks among them.
    const served = (...versions: readonly string[]): boolean =>
      versions.some((version) => rfqContractEnabled(source.policy.rfqContractVersions, version))
    if (!source.corridors.get(pair)) return undefined
    const amount = BigInt(open.amount)
    let fromAmount: bigint
    let toAmount: bigint
    if (from.startsWith('arkade:') && to.startsWith('arkade:')) {
      const legs = parseAssetPair(pair)
      if (!legs || !served(...assetRfqContractVersionsFor(legs))) return undefined
      const market = source.assetRfqMarkets.find(
        (market) =>
          (market.base === legs.from && market.quote === legs.to) ||
          (market.base === legs.to && market.quote === legs.from),
      )
      if (!market) return undefined
      const bounds = legs.from === market.base ? market.sellBase : market.buyBase
      if (bounds.max === 0n) return undefined
      const marketFeed = assetMarketFeedFor(market, legs.from === market.base ? 'sell_base' : 'buy_base')
      const result = resolveAssetQuote({
        pair: legs,
        amount,
        amountSide: open.amount_side,
        market: { ...market, minPayout: bounds.min, maxPayout: bounds.max },
        feed: await fetchPrice(marketFeed.feedUrl, marketFeed.pricePath),
        carrierSats: market.carrierSats,
        dustSats: source.arkade.dustSats,
      })
      if (!result.ok) return undefined
      if (legs.to === null && result.toAmount < source.arkade.vtxoMinSats) return undefined
      const available = offerInventoryFrom(await source.arkade.wallet.getBalance())
      if ((available.get(legs.to) ?? 0n) < result.toAmount) return undefined
      fromAmount = result.fromAmount
      toAmount = result.toAmount
    } else if (isCorridor(pair)) {
      // The versions `negotiatingContractVersion` can build, so bid and directed quote agree.
      const descriptor = descriptorFor(pair)
      if (!served(...(descriptor.contractVersions ?? [descriptor.contractVersion]))) return undefined
      if (amount > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
      const fee = source.bootPolicy.corridorFees[pair]
      const limits = source.bootPolicy.corridorLimits[pair]
      // The sends re-price at close (routing, network fee), so their services bid the worst case they can charge.
      const sendService =
        pair === 'arkade:BTC->onchain:BTC'
          ? source.onchainService
          : pair === 'arkade:BTC->lightning:BTC'
            ? source.service
            : undefined
      const preview = sendService?.previewAmounts(Number(amount), open.amount_side)
      if (pair !== 'lightning:BTC->arkade:BTC' && !preview) return undefined
      const give =
        preview?.fromAmount ?? (open.amount_side === 'from' ? Number(amount) : giveSatsFor(Number(amount), fee))
      const take = preview?.toAmount ?? (open.amount_side === 'to' ? Number(amount) : payoutSatsFor(give, fee))
      const bounded = pair === 'arkade:BTC->lightning:BTC' ? take : give
      if (
        !Number.isSafeInteger(give) ||
        !Number.isSafeInteger(take) ||
        give <= 0 ||
        take <= 0 ||
        bounded < limits.minSats ||
        bounded > limits.maxSats
      )
        return undefined
      if (sendService && !(await sendService.canBid(give, take, open.amount_side))) return undefined
      fromAmount = BigInt(give)
      toAmount = BigInt(take)
    } else {
      if (open.amount_side !== 'from') return undefined
      const policy = source.bootPolicy.evmCorridors.find((policy) => policy.enabled && policy.corridor === pair)
      if (!policy || !source.policy.evmCorridors.some((live) => live.corridor === pair && live.enabled))
        return undefined
      if (!served(policy.direction === 'send' ? RFQ_EVM_SEND_V1 : RFQ_EVM_RECEIVE_V1)) return undefined
      if (policy.direction === 'receive' && amount >= 1n << 256n) return undefined
      const market = source.config.evmMarkets.find((market) => market.token.address === policy.token.address)
      if (!market) return undefined
      const feed = await fetchPrice(market.priceFeed, market.pricePath)
      if (policy.direction === 'send') {
        if (amount > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
        const sats = Number(amount)
        if (sats < policy.limits.minSats || sats > policy.limits.maxSats) return undefined
        const payout = payoutSatsFor(sats, policy.fee)
        if (payout <= 0) return undefined
        fromAmount = amount
        toAmount = convertAmount({
          baseAmount: BigInt(payout),
          price: feed,
          baseDecimals: 8,
          quoteDecimals: policy.token.decimals,
          rounding: 'down',
        })
      } else {
        if (policy.tokenLimits && (amount < policy.tokenLimits.minUnits || amount > policy.tokenLimits.maxUnits))
          return undefined
        const sats = convertQuoteToBase({
          quoteAmount: amount,
          price: feed,
          baseDecimals: 8,
          quoteDecimals: policy.token.decimals,
          rounding: 'down',
        })
        if (
          sats > BigInt(Number.MAX_SAFE_INTEGER) ||
          sats < BigInt(policy.limits.minSats) ||
          sats > BigInt(policy.limits.maxSats)
        )
          return undefined
        fromAmount = amount
        const payout = payoutSatsFor(Number(sats), policy.fee)
        if (payout < Number(source.arkade.dustSats)) return undefined
        toAmount = BigInt(payout)
      }
      const tokenAmount = policy.direction === 'send' ? toAmount : fromAmount
      if (tokenAmount <= 0n || tokenAmount >= 1n << 256n) return undefined
      if (
        policy.tokenLimits &&
        (tokenAmount < policy.tokenLimits.minUnits || tokenAmount > policy.tokenLimits.maxUnits)
      )
        return undefined
    }
    if (fromAmount <= 0n || toAmount <= 0n || !source.corridors.get(pair)) return undefined
    return {
      from_amount: fromAmount.toString(),
      to_amount: toAmount.toString(),
      valid_until: Math.max(now() + 30, open.bids_until + 30),
    }
  }
}
