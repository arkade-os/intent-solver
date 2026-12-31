import {
  ArkAddress,
  PaymentRouter,
  Transaction,
  arkRail,
  onchainRail,
  isVtxoSpent,
  type NormalizedExtendedVirtualCoin,
  type RouteQuote,
  type VirtualCoin,
} from '@arkade-os/sdk'
import {
  arkadeRefunder,
  createRfqSwapRecord,
  lockupContractParams,
  normalizeRfqSwapRecord,
  rebuildRfqSwap,
  requestLightningSend,
  rfqSecretsProfile,
  rfqSignerOf,
  senderIdentityForSwapRecord,
  RfqSwapManager,
  type RfqSwapRecord,
  type RfqSwapRecordStore,
} from '@arkade-os/swap/protocol'
import type { RfqSwapPageCursor, RfqSwapPageFilter } from '@arkade-os/swap'
import { nostrRfqTransport } from '@arkade-os/swap/nostr'
import { base64, hex } from '@scure/base'
import { Address } from '@scure/btc-signer'
import type { PageRequest, PageResult } from '@arkade-os/sdk'
import { pageResult } from '@arkade-os/sdk'
import type { AdmissionControl } from '@arkade-os/solver-core/core/admission.js'
import type { SqlDriver } from '@arkade-os/solver-core/core/driver.js'
import { NETWORKS } from '@arkade-os/solver-core/core/networks.js'
import { checkRebalanceFees } from '@arkade-os/solver-core/core/rebalancePolicy.js'
import { decodeInvoice } from '@arkade-os/solver-core/invoice/decode.js'
import type { RebalanceDeposit, RebalancePolicy, RebalanceTransfer } from '@arkade-os/solver-core/ports/rebalance.js'
import { outpointKey } from '@arkade-os/solver-arkade/arkade/lockupFunding.js'
import { unclaimedSpendableVtxos } from '@arkade-os/solver-arkade/arkade/reservations.js'
import { OffboardRejectedBeforeForfeits } from '@arkade-os/solver-arkade/arkade/offboardSubmission.js'
import { ONCHAIN_NETWORKS } from '@arkade-os/solver-rails/onchain/htlc.js'
import { arkadeFundingOwed } from './pool.js'
import { RebalanceWalletStopped, type RebalanceSource } from './rebalance.js'
import type { Services } from './services.js'
import * as sql from './rebalanceRoutes.sql.js'

const now = (): number => Math.floor(Date.now() / 1000)
const MAX_PEER_REFUND_SECONDS = 30 * 24 * 60 * 60
const validTxid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)
const sum = (coins: readonly { value: number }[]): number => coins.reduce((total, coin) => total + coin.value, 0)
// Rows written before swap 0.1.0 carry fundingArkTxid/refundArkTxid/lockupSpendArkTxids.
const parseRecord = (json: string): RfqSwapRecord => normalizeRfqSwapRecord(JSON.parse(json) as RfqSwapRecord)
const wholeSats = (value: number): void => {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('invalid source debit')
}

interface StoredRfq {
  record: RfqSwapRecord
  fundAmount: number
  validUntil: number
}

class RebalanceRfqRepository implements RfqSwapRecordStore {
  constructor(private readonly driver: SqlDriver) {}

  async init(): Promise<void> {
    await this.driver.exec(sql.SCHEMA)
  }

  async create(value: StoredRfq): Promise<void> {
    await this.driver.run(sql.insertRfq, [
      value.record.rfqId,
      JSON.stringify(value.record),
      value.fundAmount,
      value.validUntil,
    ])
  }

  async stored(id: string): Promise<StoredRfq | undefined> {
    const row = await this.driver.get<{ record_json: string; fund_amount: number; valid_until: number }>(sql.rfqById, [
      id,
    ])
    return (
      row && {
        record: parseRecord(row.record_json),
        fundAmount: row.fund_amount,
        validUntil: row.valid_until,
      }
    )
  }

  async saveRfqSwap(record: RfqSwapRecord): Promise<void> {
    const result = await this.driver.run(sql.saveRecord, [JSON.stringify(record), record.rfqId])
    if (result.changes !== 1) throw new Error('rebalance recovery origin is missing')
  }

  async getRfqSwap(id: string): Promise<RfqSwapRecord | undefined> {
    return (await this.stored(id))?.record
  }
  async getAllRfqSwaps(): Promise<RfqSwapRecord[]> {
    return (await this.driver.all<{ record_json: string }>(sql.allRecords)).map((row) => parseRecord(row.record_json))
  }
  async getRfqSwapsPage(
    filter: RfqSwapPageFilter,
    page: PageRequest<RfqSwapPageCursor>,
  ): Promise<PageResult<RfqSwapRecord, RfqSwapPageCursor>> {
    const sorted = (await this.getAllRfqSwaps())
      .filter((record) => filter.state === undefined || record.state === filter.state)
      .filter((record) => filter.since === undefined || record.updatedAt >= filter.since)
      .sort((a, b) => a.updatedAt - b.updatedAt || (a.rfqId < b.rfqId ? -1 : a.rfqId > b.rfqId ? 1 : 0))
    const after = page.after
    const remaining = after
      ? sorted.filter(
          (r) => r.updatedAt > after.updatedAt || (r.updatedAt === after.updatedAt && r.rfqId > after.rfqId),
        )
      : sorted
    return pageResult(remaining, page.limit, (record) => ({ updatedAt: record.updatedAt, rfqId: record.rfqId }))
  }
  async removeRfqSwap(id: string): Promise<void> {
    await this.driver.run(sql.deleteRfq, [id])
  }
}

export const createArkadeRebalanceSource = async (
  services: Services,
  driver: SqlDriver,
  admission: AdmissionControl,
  mode: 'active' | 'passive' = 'active',
): Promise<RebalanceSource> => {
  const { wallet, reservations, observeOffboardSubmission, dustSats } = services.arkade
  const repository = new RebalanceRfqRepository(driver)
  await repository.init()
  const held = new Map<string, NormalizedExtendedVirtualCoin[]>()
  const indexer = wallet.indexerProvider
  const owed = (): Promise<number> => arkadeFundingOwed(services.readers)
  const snapshot = async (purpose: 'funding' | 'presence' = 'funding'): Promise<NormalizedExtendedVirtualCoin[]> => {
    const filter = { withRecoverable: false }
    const coins =
      purpose === 'funding'
        ? await unclaimedSpendableVtxos(services.arkade, filter)
        : await wallet.getSpendableVtxos(filter)
    return coins.filter((coin) => !coin.assets?.length)
  }
  const lockupCoins = async (record: RfqSwapRecord) =>
    (await indexer.getVtxos({ scripts: [hex.encode(ArkAddress.decode(record.lockupAddress).pkScript)] })).vtxos
  const managerRepository: RfqSwapRecordStore = {
    saveRfqSwap: (record) => repository.saveRfqSwap(record),
    getRfqSwap: (id) => repository.getRfqSwap(id),
    removeRfqSwap: (id) => repository.removeRfqSwap(id),
    getRfqSwapsPage: async (filter, page) => {
      const result = await repository.getRfqSwapsPage(filter, page)
      return { ...result, items: result.items.filter((record) => validTxid(record.fundingTxid)) }
    },
  }
  let managerStack:
    Promise<{ manager: RfqSwapManager; contracts: Awaited<ReturnType<typeof wallet.getContractManager>> }> | undefined
  const ensureManager = () => {
    managerStack ??= (async () => {
      const contracts = await wallet.getContractManager()
      const manager = new RfqSwapManager({ indexer, contracts, repository: managerRepository })
      manager.setCallbacks({
        refundArkade: arkadeRefunder({ operator: wallet.arkProvider, wallet, contracts, repository }),
      })
      const restored = await manager.restoreFromRepository()
      if (restored.failed.length) throw new Error('rebalance RFQ recovery could not restore a funded contract')
      await manager.start()
      return { manager, contracts }
    })().catch((error) => {
      managerStack = undefined
      throw error
    })
    return managerStack
  }
  // Restoring starts the manager, whose refund callback must not also run in a one-shot beside the daemon's.
  if (mode === 'active' && (await repository.getAllRfqSwaps()).some((record) => validTxid(record.fundingTxid)))
    await ensureManager()

  const routerQuote = (
    destination: string,
    amount: number,
    coins: NormalizedExtendedVirtualCoin[],
    kind: 'onchain' | 'arkade',
  ): Promise<RouteQuote> => {
    const router = new PaymentRouter({ wallet, prefs: {} })
    router.use(
      kind === 'arkade' ? arkRail() : onchainRail({ feeInfo: async () => (await wallet.arkProvider.getInfo()).fees }),
    )
    return router.route({ raw: destination, amount, selectedVtxos: coins })
  }

  const selectQuote = async (
    destination: string,
    amount: number,
    kind: 'onchain' | 'arkade',
    candidates: NormalizedExtendedVirtualCoin[],
  ) => {
    const minimumChange = Math.max(Number(services.arkade.dustSats ?? 330n), Number(services.arkade.vtxoMinSats ?? 0n))
    const maxInputs = 50
    const byValue = (a: NormalizedExtendedVirtualCoin, b: NormalizedExtendedVirtualCoin) =>
      b.value - a.value || outpointKey(a.txid, a.vout).localeCompare(outpointKey(b.txid, b.vout))
    const orderings = [
      [...candidates].sort(byValue),
      [...candidates].sort(
        (a, b) =>
          (a.expiresAt?.getTime() ?? Infinity) - (b.expiresAt?.getTime() ?? Infinity) ||
          (a.expiresAtHeight ?? Infinity) - (b.expiresAtHeight ?? Infinity) ||
          byValue(a, b),
      ),
    ]
    const quotes = new Map<string, Promise<RouteQuote>>()
    let best: { quote: RouteQuote; selected: NormalizedExtendedVirtualCoin[] } | undefined
    let failure: unknown
    for (const sorted of orderings) {
      const selected: NormalizedExtendedVirtualCoin[] = []
      for (const coin of sorted.slice(0, maxInputs)) {
        selected.push(coin)
        if (sum(selected) < amount) continue
        const key = selected
          .map((input) => outpointKey(input.txid, input.vout))
          .sort()
          .join(',')
        let quote: RouteQuote
        try {
          let pending = quotes.get(key)
          if (!pending) {
            pending = routerQuote(destination, amount, [...selected], kind)
            quotes.set(key, pending)
          }
          quote = await pending
          wholeSats(quote.total)
          if (quote.amount !== amount || quote.total < amount)
            throw new Error('source rail quoted a different payment amount')
        } catch (error) {
          failure = error
          break
        }
        const change = sum(selected) - quote.total
        if (change !== 0 && change < minimumChange) continue
        if (
          !best ||
          quote.total < best.quote.total ||
          (quote.total === best.quote.total && selected.length < best.selected.length)
        )
          best = { quote, selected }
        break
      }
    }
    if (best) return best
    if (failure) throw failure
    if (candidates.length > maxInputs)
      throw new Error('source selection cannot cover this transfer within the 50 input limit')
    throw new Error('insufficient unreserved asset-free source inventory')
  }

  const storedRfq = async (row: RebalanceTransfer): Promise<StoredRfq> => {
    const id = row.routeData?.rfqId
    if (typeof id !== 'string') throw new Error('rebalance recovery origin is missing')
    const value = await repository.stored(id)
    if (!value) throw new Error('rebalance recovery origin is missing')
    return value
  }

  const currentQuote = async (row: RebalanceTransfer, coins: NormalizedExtendedVirtualCoin[]): Promise<RouteQuote> => {
    const rfq = row.deposit.kind === 'lightning' ? await storedRfq(row) : undefined
    if (rfq && rfq.validUntil <= now()) throw new Error('external source quote expired')
    const quote = await routerQuote(
      rfq?.record.lockupAddress ?? row.deposit.destination,
      rfq?.fundAmount ?? row.deposit.amountSats,
      coins,
      rfq ? 'arkade' : 'onchain',
    )
    wholeSats(quote.total)
    if (
      quote.amount !== (rfq?.fundAmount ?? row.deposit.amountSats) ||
      quote.total > row.debitSats ||
      quote.total < row.deposit.amountSats ||
      sum(coins) < quote.total
    )
      throw new Error('source debit changed; request another preview')
    return quote
  }

  const exactInputs = (
    row: RebalanceTransfer,
    coins: NormalizedExtendedVirtualCoin[],
  ): NormalizedExtendedVirtualCoin[] => {
    const byKey = new Map(coins.map((coin) => [outpointKey(coin.txid, coin.vout), coin]))
    if (
      !row.inputs.length ||
      new Set(row.inputs.map((input) => outpointKey(input.txid, input.vout))).size !== row.inputs.length
    )
      throw new Error('invalid source input selection')
    return row.inputs.map((input) => {
      const coin = byKey.get(outpointKey(input.txid, input.vout))
      if (!coin || coin.value !== input.value) throw new Error('source input no longer spendable')
      return coin
    })
  }

  const inputEvidence = async (row: RebalanceTransfer) => {
    const { vtxos } = await indexer.getVtxos({ outpoints: row.inputs.map(({ txid, vout }) => ({ txid, vout })) })
    const byKey = new Map(vtxos.map((coin) => [outpointKey(coin.txid, coin.vout), coin]))
    return row.inputs.map((input) => byKey.get(outpointKey(input.txid, input.vout)))
  }

  const liveForfeitInput = async (coins: readonly (VirtualCoin | undefined)[]): Promise<VirtualCoin | undefined> => {
    if (typeof dustSats !== 'bigint' || dustSats <= 0n) return
    const candidates = coins.filter(
      (coin): coin is VirtualCoin =>
        coin !== undefined &&
        coin.isSwept === false &&
        coin.isUnrolled === false &&
        !coin.isPreconfirmed &&
        !isVtxoSpent(coin) &&
        !coin.settledBy &&
        !coin.arkTxId &&
        Number.isSafeInteger(coin.value) &&
        BigInt(coin.value) >= dustSats &&
        (coin.commitmentTxIds?.some(validTxid) ?? false),
    )
    const wallClock = candidates.find((coin) => (coin.expiresAt?.getTime() ?? 0) > Date.now())
    if (wallClock) return wallClock
    if (!candidates.some((coin) => Number.isSafeInteger(coin.expiresAtHeight))) return
    try {
      const { height } = await wallet.onchainProvider.getChainTip()
      return candidates.find((coin) => Number.isSafeInteger(coin.expiresAtHeight) && coin.expiresAtHeight! > height)
    } catch {
      return
    }
  }

  const proveArkadeOutput = async (txid: string, address: string, amount: number): Promise<boolean> => {
    const script = hex.encode(ArkAddress.decode(address).pkScript)
    const { txs } = await indexer.getVirtualTxs([txid])
    for (const raw of txs) {
      const tx = Transaction.fromPSBT(base64.decode(raw))
      if (tx.id !== txid) continue
      for (let i = 0; i < tx.outputsLength; i++) {
        const output = tx.getOutput(i)
        if (output.script && hex.encode(output.script) === script && output.amount === BigInt(amount)) return true
      }
    }
    return false
  }

  const proveRefund = async (record: RfqSwapRecord, amount: number): Promise<boolean> => {
    const address = record.profile.refundAddress
    if (typeof address !== 'string') return false
    for (const txid of [...new Set([record.refundTxid, ...(record.lockupSpendTxids ?? [])].filter(validTxid))]) {
      if (await proveArkadeOutput(txid, address, amount)) return true
    }
    return false
  }

  return {
    async quote(deposit: RebalanceDeposit, policy: RebalancePolicy, origin: RebalanceTransfer['origin'] = 'automatic') {
      let destination = deposit.destination
      let amount = deposit.amountSats
      let kind: 'onchain' | 'arkade' = 'onchain'
      let expiresAt = now() + 60
      let routeData: Record<string, unknown> | undefined
      if (deposit.kind === 'onchain') Address(ONCHAIN_NETWORKS[services.config.network]).decode(destination)
      else {
        const counterparty = policy.counterparty
        if (!counterparty || !/^[0-9a-f]{64}$/i.test(counterparty.solverPubkey) || !counterparty.relays.length)
          throw new Error('configure an external Lightning counterparty')
        if (counterparty.solverPubkey.toLowerCase() === services.providerPubkey.toLowerCase())
          throw new Error('rebalance counterparty must be another solver')
        const invoice = decodeInvoice(destination)
        if (invoice.network !== NETWORKS[services.config.network].invoicePrefix)
          throw new Error('rebalance invoice is for another network')
        if (
          invoice.amountSats !== deposit.amountSats ||
          (deposit.paymentHash && deposit.paymentHash !== invoice.paymentHash)
        )
          throw new Error('rebalance invoice amount or hash does not match deposit')
        if (invoice.expiresAt <= now()) throw new Error('rebalance invoice expired')
        const transport = nostrRfqTransport(counterparty)
        try {
          const request = await requestLightningSend(wallet, transport, {
            invoice: {
              raw: destination,
              paymentHash: invoice.paymentHash,
              amountSats: invoice.amountSats,
              expiresAt: invoice.expiresAt,
            },
          })
          if (
            request.quote.solver_pubkey.toLowerCase().replace(/^(02|03)(?=[0-9a-f]{64}$)/, '') ===
            services.providerPubkey.toLowerCase()
          )
            throw new Error('rebalance counterparty must be another solver')
          wholeSats(request.fundAmount)
          if (
            request.fundAmount < amount ||
            request.quote.profile.payment_hash !== invoice.paymentHash ||
            Number(request.quote.to_amount) !== amount
          )
            throw new Error('external source quote does not match deposit')
          expiresAt = Math.min(expiresAt, request.quote.valid_until, invoice.expiresAt)
          if (
            !Number.isSafeInteger(expiresAt) ||
            expiresAt <= now() ||
            !Number.isSafeInteger(request.quote.refund_locktime)
          )
            throw new Error('external source quote expired or lacks recovery deadline')
          // Unix seconds within 30 days; a block height reads as a deadline already past.
          const horizon = request.quote.refund_locktime! - now()
          if (horizon <= 0 || horizon > MAX_PEER_REFUND_SECONDS)
            throw new Error('external source quote sets its recovery deadline outside the next 30 days')
          const time = now()
          const record = createRfqSwapRecord(
            {
              kind: 'lightning_send',
              lockupAddress: request.address,
              amount: request.fundAmount,
              profile: {
                ...rfqSecretsProfile(request.secrets, invoice.paymentHash),
                refundAddress: request.refundAddress,
              },
            },
            {
              kind: 'lightning_send',
              rfqId: request.rfqId,
              state: 'pending',
              lockupPkScript: request.swapPkScript,
              lockup: { script: request.script, address: request.address },
              paymentHash: invoice.paymentHash,
              refundLocktime: request.quote.refund_locktime!,
              createdAt: time,
              updatedAt: time,
            },
          )
          await repository.create({ record, fundAmount: request.fundAmount, validUntil: expiresAt })
          destination = request.address
          amount = request.fundAmount
          kind = 'arkade'
          routeData = { rfqId: request.rfqId }
        } finally {
          transport.close?.()
        }
      }
      try {
        const coins = await snapshot()
        const pinned = reservations.reserved()
        const candidates = coins.filter((coin) => !pinned.has(outpointKey(coin.txid, coin.vout)))
        const { quote, selected } = await selectQuote(destination, amount, kind, candidates)
        if (
          quote.total +
            (origin === 'manual' ? 0 : policy.reserveSats) +
            (await owed()) +
            admission.outstandingInventorySats('arkade') >
          sum(candidates)
        )
          throw new Error('source reserve or outstanding payouts leave insufficient surplus')
        return {
          debitSats: quote.total,
          feeSats: quote.total - deposit.netSats,
          inputs: selected.map(({ txid, vout, value }) => ({ txid, vout, value })),
          expiresAt,
          routeData,
        }
      } catch (error) {
        // No transfer row references this RFQ yet, so it can never be funded. Not a time-based
        // sweep: a funded lockup whose txid was never recorded also has no fundingTxid.
        if (routeData) await repository.removeRfqSwap(routeData.rfqId as string)
        throw error
      }
    },

    async reserve(row, policy, restoring = false) {
      if (restoring) {
        const releaseInputs = reservations.reserve(row.inputs)
        const balance = admission.restoreInventory('arkade', row.debitSats)
        return () => {
          releaseInputs()
          balance.release()
          held.delete(row.id)
        }
      }
      wholeSats(row.netSats)
      wholeSats(row.debitSats)
      if (row.origin !== 'manual') checkRebalanceFees(policy, row.netSats, row.debitSats)
      if (
        (row.origin !== 'manual' && row.debitSats > policy.maxDebitSats) ||
        row.debitSats < row.netSats ||
        row.feeSats !== row.debitSats - row.netSats
      )
        throw new Error('invalid approved source debit')
      const coins = await snapshot()
      const selected = exactInputs(row, coins)
      const pinned = reservations.reserved()
      if (selected.some((coin) => pinned.has(outpointKey(coin.txid, coin.vout))))
        throw new Error('source inputs are reserved')
      const releaseInputs = reservations.reserve(selected)
      try {
        await currentQuote(row, selected)
        const available =
          sum(coins.filter((coin) => !pinned.has(outpointKey(coin.txid, coin.vout)))) -
          (row.origin === 'manual' ? 0 : policy.reserveSats)
        const balance = await admission.reserveInventory('arkade', row.debitSats, available, owed)
        if (!balance) throw new Error('source reserve or outstanding payouts leave insufficient surplus')
        held.set(row.id, selected)
        return () => {
          releaseInputs()
          balance.release()
          held.delete(row.id)
        }
      } catch (error) {
        releaseInputs()
        throw error
      }
    },

    pinPendingInputs(row) {
      if (
        row.inputs.length === 0 ||
        row.inputs.some((input) => !validTxid(input.txid) || !Number.isSafeInteger(input.vout) || input.vout < 0)
      )
        throw new Error('pending rebalance has no valid source inputs to protect')
      return reservations.reserve(row.inputs)
    },

    async inputsAbsent(rows) {
      const available = new Set((await snapshot('presence')).map((coin) => outpointKey(coin.txid, coin.vout)))
      return new Set(
        rows
          .filter(
            (row) =>
              row.inputs.length > 0 && row.inputs.every((input) => !available.has(outpointKey(input.txid, input.vout))),
          )
          .map((row) => row.id),
      )
    },

    async submit(row) {
      if (!held.has(row.id)) throw new Error('source inputs must be reserved before submission')
      const selected = exactInputs(row, await snapshot())
      const quote = await currentQuote(row, selected)
      if (row.expiresAt <= now()) throw new Error('rebalance quote expired')
      let txid: string | undefined
      if (row.deposit.kind === 'onchain') {
        // The SDK's named offboard route settles the entire selected set.
        const send = async () => {
          if (row.expiresAt <= now()) throw new Error('rebalance quote expired')
          return (await (await quote.send()).settled()).txid
        }
        const forfeitInput = observeOffboardSubmission && (await liveForfeitInput(selected))
        if (observeOffboardSubmission && forfeitInput) {
          try {
            txid = await observeOffboardSubmission(send)
          } catch (error) {
            if (error instanceof OffboardRejectedBeforeForfeits) {
              const { txid, vout } = forfeitInput
              throw new RebalanceWalletStopped(error, { txid, vout })
            }
            throw error
          }
        } else txid = await send()
      } else {
        const { manager, contracts } = await ensureManager()
        const stored = await storedRfq(row)
        const record = stored.record
        if (record.fundingTxid) throw new Error('source funding already recorded')
        if (stored.validUntil <= now() || row.expiresAt <= now()) throw new Error('external source quote expired')
        txid = await wallet.send({
          recipients: [{ address: record.lockupAddress, amount: stored.fundAmount }],
          selectedVtxos: selected,
        })
        if (validTxid(txid)) {
          await repository.saveRfqSwap({ ...record, fundingTxid: txid, state: 'pending', updatedAt: now() })
          await manager.addSwap(
            rebuildRfqSwap(
              { ...record, fundingTxid: txid, state: 'pending' },
              await lockupContractParams(contracts, record.lockupAddress),
            ),
          )
        }
      }
      if (!validTxid(txid))
        throw new Error('source submission returned no valid transaction id; reconciliation required')
      return txid
    },

    async reconcile(row, verifyWalletForfeit = false) {
      if (row.deposit.kind === 'onchain') {
        if (!services.onchain) return { state: 'unknown' }
        const evidence = await inputEvidence(row)
        const outputs = (await services.onchain.findOutputs({ address: row.deposit.destination })).filter(
          (output) =>
            output.valueSats === row.deposit.amountSats &&
            validTxid(output.txid) &&
            (!row.fundingTxid || output.txid === row.fundingTxid),
        )
        const txid = outputs.length === 1 ? outputs[0]!.txid : undefined
        if (txid && evidence.length && evidence.every((coin) => coin?.settledBy === txid))
          return { state: 'submitted', fundingTxid: txid }
        if (row.state !== 'needs_reconciliation') return { state: 'unknown' }
        const found = evidence.filter((coin) => coin !== undefined)
        const walletInput = verifyWalletForfeit ? row.failedSendWalletInput : undefined
        const proofIndex = walletInput
          ? row.inputs.findIndex(({ txid, vout }) => txid === walletInput.txid && vout === walletInput.vout)
          : -1
        const proofCoin = evidence[proofIndex]
        const verified =
          proofCoin && proofCoin.value === row.inputs[proofIndex]?.value && (await liveForfeitInput([proofCoin]))
        return {
          state: 'unknown',
          ...(walletInput ? { walletForfeitInputVerified: Boolean(verified) } : {}),
          fundingCheck: {
            matchingOutputs: outputs.length,
            sourceInputsFound: found.length,
            sourceInputsUnspent: found.filter(
              (coin) => !isVtxoSpent(coin) && !coin.settledBy && !coin.arkTxId && !coin.isSwept && !coin.isUnrolled,
            ).length,
          },
        }
      }
      const stored = await storedRfq(row)
      let record = stored.record
      const lockup = await lockupCoins(record)
      const source = await inputEvidence(row)
      const possible = [
        ...new Set(source.flatMap((coin) => (coin?.arkTxId && validTxid(coin.arkTxId) ? [coin.arkTxId] : []))),
      ]
      const funding = record.fundingTxid ?? row.fundingTxid ?? (possible.length === 1 ? possible[0] : undefined)
      const proven =
        funding &&
        source.length === row.inputs.length &&
        source.every((coin) => coin?.arkTxId === funding) &&
        (await proveArkadeOutput(funding, record.lockupAddress, stored.fundAmount))
      if (proven && (await proveRefund(record, stored.fundAmount))) return { state: 'refunded' }
      if (proven && !record.fundingTxid) {
        record = { ...record, fundingTxid: funding, state: 'pending', updatedAt: now() }
        await repository.saveRfqSwap(record)
      }
      if (proven || lockup.length) {
        const { manager, contracts } = await ensureManager()
        const script = hex.encode(ArkAddress.decode(record.lockupAddress).pkScript)
        const refundable =
          proven &&
          lockup.some(
            (coin) =>
              coin.txid === funding &&
              coin.value === stored.fundAmount &&
              coin.script === script &&
              !isVtxoSpent(coin) &&
              !coin.isSwept &&
              !coin.isUnrolled,
          )
        if ((record.state === 'failed' || record.state === 'refunded') && refundable && !record.refundTxid) {
          const rebuilt = rebuildRfqSwap(record, await lockupContractParams(contracts, record.lockupAddress))
          if (rebuilt.kind !== 'lightning_send' || now() < rebuilt.refundLocktime)
            throw new Error('source refund is not yet eligible')
          await senderIdentityForSwapRecord(wallet, rfqSignerOf(record) ?? {})
          if (await manager.isProcessing(record.rfqId)) throw new Error('source refund recovery is still running')
          await manager.removeSwap(record.rfqId)
          record = { ...record, state: 'pending', updatedAt: now() }
          delete record.failure
          delete record.blockedReason
          await repository.saveRfqSwap(record)
          await contracts.setContractWatchState(script, 'watched')
        }
        if (!(await manager.hasSwap(record.rfqId)))
          await manager.addSwap(rebuildRfqSwap(record, await lockupContractParams(contracts, record.lockupAddress)))
        await manager.poll()
        record = (await repository.getRfqSwap(record.rfqId))!
      }
      if (proven && (await proveRefund(record, stored.fundAmount))) return { state: 'refunded' }
      if (record.state === 'failed')
        throw new Error(`source refund remains unresolved: ${record.failure ?? 'recovery required'}`)
      return proven ? { state: 'submitted', fundingTxid: funding } : { state: 'unknown' }
    },
    close: async () => {
      if (managerStack) await (await managerStack).manager.stop()
    },
  }
}
