import { buildOfferFillPlan, OFFER_FILL_TEMPLATE } from '@arkade-os/swap'
import {
  carrierCoins,
  createTaxiCarrier,
  createTaxiCarrierObserver,
  type CarrierPinLedger,
  type TaxiFillRow,
  type TaxiAttemptStore,
  type TaxiUrlPolicy,
} from '@arkade-taxi/client/fills'
import type { ArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { boundedFillIndexer } from '@arkade-os/solver-arkade/arkade/indexerPaging.js'
import { unclaimedSpendableVtxos } from '@arkade-os/solver-arkade/arkade/reservations.js'
import type { ReceiveCarrierQuotes } from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import { CARRIER_FILL_MARGIN_SECONDS } from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'

interface CarrierContext {
  ctx: ArkadeContext
  store: Required<TaxiAttemptStore>
  pins: CarrierPinLedger
}

export const carrierWallet = ({ ctx, store, pins }: CarrierContext) => ({
  store,
  pins,
  chain: boundedFillIndexer(ctx.wallet.indexerProvider),
  coins: () => carrierCoins({ getSpendableVtxos: (filter) => unclaimedSpendableVtxos(ctx, filter) }),
  ark: () => ctx.wallet.arkProvider,
  serverUnrollScript: () => ctx.wallet.serverUnrollScript,
  identity: ctx.identity,
  serverKey: () => ctx.wallet.arkServerPublicKey,
})

export const taxiReceiveCarrierObserverFor = (args: CarrierContext) => createTaxiCarrierObserver(carrierWallet(args))

export const taxiReceiveCarrierFor = async (
  args: CarrierContext & {
    taxiUrl: string
    policy: TaxiUrlPolicy
    quoteValiditySeconds: number
    tipHeight?: () => Promise<number>
    offerHex: (row: TaxiFillRow) => string
    unanswered?: Iterable<string>
  },
): Promise<ReceiveCarrierQuotes> => {
  const { ctx } = args
  return createTaxiCarrier({
    ...carrierWallet(args),
    taxiUrl: args.taxiUrl,
    policy: args.policy,
    quoteValiditySeconds: args.quoteValiditySeconds,
    tipHeight: args.tipHeight,
    trust: {
      dustSats: ctx.dustSats,
      vtxoMinAmount: ctx.vtxoMinSats,
      hrp: ctx.hrp,
      locktimeDomain: ctx.timelockUnit === 'blocks' ? 'height' : 'time',
      inputExpiryMargin: BigInt(ctx.advertisedExitDelay),
    },
    maxServiceFareSats: ctx.dustSats,
    reserved: () => ctx.reservations.reserved(),
    reserve: (outpoints) => ctx.reservations.reserve(outpoints),
    offerHex: args.offerHex,
    proceedsAddress: await ctx.wallet.getAddress(),
    buildFill: (offerHex, plan) => buildOfferFillPlan(ctx.wallet, ctx.operatorUrl, offerHex, plan),
    fillTemplate: OFFER_FILL_TEMPLATE,
    fillMarginSeconds: CARRIER_FILL_MARGIN_SECONDS,
    unanswered: args.unanswered,
  })
}
