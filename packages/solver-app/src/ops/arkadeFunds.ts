/**
 * The Arkade float as a fund source — the most-used one in the repo, and the
 * one that proves the seam is not Lightning-shaped.
 *
 * Every corridor pays out of this wallet, and until now the only way to top it
 * up was `scripts/regtest-fund.mjs` (boarding address → faucet → settle) or a
 * transfer someone made by hand. The console showed the balance and offered no
 * way to add to it.
 *
 * WHAT IT DECLARES, and why it is a different set from the rail's:
 *
 *  - `readBalance` — a completely different split. The rail reports two pools of
 *    two figures; this reports what can fund a swap RIGHT NOW versus what is
 *    boarded, waiting or stuck. A seam with fixed fields could not carry both.
 *  - `depositOptions` — an Arkade address (float on arrival) and the boarding
 *    address, an L1 address that boards into
 *    Arkade. `settleRequired` is true and there is deliberately no
 *    `settleDeposits` below; those are two different facts and this source is
 *    the reason they are separate fields.
 *  - NO `settleDeposits`. Boarded sats become a VTXO through `wallet.settle()`,
 *    which `float-lifecycle` already drives — with the CLTV guard that holds
 *    recovery back rather than failing a whole batch, and it is ARMED. A
 *    safe-tier duplicate here would be the dangerous half of a duplicated money
 *    path and a quiet downgrade of an existing gate. Worse, a bare no-arg
 *    `settle()` merges the whole float into ONE coin, flattening the very piece
 *    count `pool-mint` exists to build. The deposit's `note` names the action to
 *    use instead.
 *  - `withdraw` — BTC routed by the destination's form:
 *    an Arkade address is paid offchain, a bitcoin address by collaborative
 *    exit. The SDK's `PaymentRouter` prices, settles and refuses; this file only
 *    hands it a bounded set of unpinned inputs that covers the quote.
 *  - `assetWithdrawal` — an Arkade-only asset payment with its own sats carrier.
 *
 * The absent half of that pair is the point of a capability seam rather than an
 * interface every source must satisfy: absent is a fact the console can render,
 * whereas a method that threw would put a button on the screen that can only
 * ever fail.
 */

import {
  ArkAddress,
  PaymentRouter,
  arkAssetRail,
  arkRail,
  assertRecipientArkadeAddress,
  isBtcAddress,
  networks,
  onchainRail,
  signerSetFromInfo,
  type NormalizedExtendedVirtualCoin,
  type RouteQuote,
} from '@arkade-os/sdk'
import { Address } from '@scure/btc-signer'
import { ONCHAIN_NETWORKS } from '@arkade-os/solver-rails/onchain/htlc.js'
import { outpointKey } from '@arkade-os/solver-arkade/arkade/lockupFunding.js'
import type { SwapNetwork } from '@arkade-os/solver-core/core/networks.js'
import type { Services } from './services.js'
import { balanceCheckpointScope } from './balanceCheckpoints.js'
import {
  parseWholeSats,
  type FundBalance,
  type FundDeposit,
  type FundSource,
  type FundWithdrawal,
} from './fundSources.js'

export const ARKADE_FUND_SOURCE_ID = 'arkade'
// The SDK caps automatic settlement selection at 50; caller-selected inputs bypass that cap.
const MAX_WITHDRAWAL_INPUTS = 50

const inputKey = (coin: NormalizedExtendedVirtualCoin) => outpointKey(coin.txid, coin.vout)

const heldByWithdrawal = () =>
  new Error(
    'An unresolved withdrawal holds coins in this wallet. This request sent nothing. Check Reconciliation before retrying.',
  )

const availableInput =
  (pinned: ReadonlySet<string>, pending: ReadonlySet<string>) => (coin: NormalizedExtendedVirtualCoin) => {
    const key = inputKey(coin)
    return !pinned.has(key) && !pending.has(key)
  }

/**
 * The funding-relevant split, not the whole balance object.
 *
 * `available` is the only figure that answers "can this fund a swap", and the
 * others are here because each is a way that number can be low while the wallet
 * looks full:
 *
 *  - boarding sats have arrived on L1 and are not a VTXO yet;
 *  - `recoverable` is float the server has swept — it reads as balance and funds
 *    NOTHING until recovery runs, and a float in that state fails every corridor
 *    with a reason that names the corridor rather than the float.
 *
 * An operator looking at this panel is deciding whether to send more money. Each
 * of these is a case where the answer is "no — settle or recover what you have".
 */
const arkadeBalance = async (services: Services): Promise<FundBalance> => {
  const balance = await services.arkade.wallet.getBalance()
  const figure = (label: string, amount: number, note?: string, quietWhenZero = false) => ({
    label,
    amount: String(amount),
    ...(note === undefined ? {} : { note }),
    ...(quietWhenZero ? { quietWhenZero } : {}),
  })
  return {
    unit: 'sats',
    figures: [
      figure('available', balance.available, 'What can fund a swap now.'),
      figure('boarding confirmed', balance.boarding.confirmed, 'Arrived on L1; not a VTXO until settled.', true),
      figure('boarding unconfirmed', balance.boarding.unconfirmed, undefined, true),
      figure(
        'recoverable',
        balance.recoverable,
        'Swept by the server. Reads as balance and funds nothing until float-lifecycle recovers it.',
        true,
      ),
      figure('total', balance.total),
    ],
  }
}

/**
 * The boarding address: an L1 address whose sats become a VTXO once settled.
 *
 * Checked by BECH32 PREFIX rather than a full decode, unlike the rail's.
 * `createServices` already proves `Address(...).decode()` handles what the rail
 * hands back, and there is no equivalent proof for whatever output type the SDK
 * mints here — so a full decode would risk refusing a perfectly good boarding
 * address for a guard that is cosmetic on this path. The prefix is what actually
 * separates the chains (`bc` / `tb` / `bcrt`), which is the mistake worth
 * catching: an operator faucet-ing a mainnet address on a regtest deployment.
 */
const arkadeDeposit = async (services: Services): Promise<FundDeposit> => {
  const network = services.config.network
  const address = await services.arkade.wallet.getBoardingAddress()
  const hrp = ONCHAIN_NETWORKS[network].bech32
  if (!address.startsWith(`${hrp}1`)) {
    throw new Error(
      `the Arkade wallet handed back ${address}, which is not a ${network} address (expected the ${hrp}1… prefix) — ` +
        'the wallet is pointed at a different chain. Do NOT send to it.',
    )
  }
  return {
    address,
    addressKind: `bitcoin ${network} (Arkade boarding)`,
    // TRUE, while `settleDeposits` below is deliberately absent: sats here are
    // not float until they are settled into a VTXO, and this source is not where
    // that is done.
    settleRequired: true,
    note:
      'Boarding only: sats here are not spendable float until they are settled into a VTXO. Run the ' +
      'float-lifecycle action to do that — it carries the CLTV guard that stops one unripe lockup failing the ' +
      'whole settlement.',
  }
}

/**
 * The Arkade address: a VTXO sent here IS float on arrival.
 *
 * PREFIX-CHECKED like boarding: the SDK's `networks` gives `ark` on bitcoin and `tark` elsewhere, so a
 * wallet on the wrong Arkade server is refused rather than handed out under this network's label.
 */
const arkadeOffchainDeposit = async (services: Services): Promise<FundDeposit> => {
  const network = services.config.network
  const address = await services.arkade.wallet.getAddress()
  const hrp = networks[network].hrp
  if (!address.startsWith(`${hrp}1`)) {
    throw new Error(
      `the Arkade wallet handed back ${address}, which is not a ${network} Arkade address (expected the ${hrp}1… ` +
        'prefix) — the wallet is pointed at a different Arkade server. Do NOT send to it.',
    )
  }
  return {
    address,
    addressKind: `arkade ${network}`,
    // FALSE, and the contrast with boarding is the whole reason both are offered:
    // a VTXO arriving here is already float. Nothing has to be run afterwards.
    settleRequired: false,
    note: 'Spendable float on arrival — no settlement step. Reachable only from a wallet already on Arkade.',
  }
}

/** The SDK's exit decodes a destination on any network, and `isBtcAddress` is format-only — so this check stays here. */
const assertOnchainNetwork = (address: string, network: SwapNetwork): void => {
  if (!isBtcAddress(address)) return
  try {
    Address(ONCHAIN_NETWORKS[network]).decode(address)
  } catch {
    throw new Error(`${address} is a bitcoin address for another network, not ${network} — nothing was sent`)
  }
}

/**
 * Pay `amount` sats out of the float to an address the operator chose. The
 * destination receives EXACTLY `amount` on both routes: the exit's intent fees
 * are paid out of the change, never out of what the operator typed.
 */
const arkadeWithdraw = async (
  services: Services,
  params: Parameters<NonNullable<FundSource['withdraw']>>[0],
): Promise<FundWithdrawal> => {
  const { wallet, reservations } = services.arkade
  const { address } = params
  const amountSats = parseWholeSats(params.amount)
  assertOnchainNetwork(address, services.config.network)

  const info = await wallet.arkProvider.getInfo()
  const selected: NormalizedExtendedVirtualCoin[] = []
  const releases: (() => void)[] = []
  const minimumVtxo = Math.max(0, Number(info.vtxoMinAmount ?? 0n))
  const maximumChange = info.vtxoMaxAmount ?? -1n
  try {
    const router = new PaymentRouter({ wallet, prefs: {} })
      .use(arkRail())
      .use(onchainRail({ feeInfo: async () => info.fees }))
    let quote: RouteQuote | undefined
    let refusal: Error | undefined
    for (;;) {
      // A swap can spend an unselected coin while the preceding quote is awaiting fees.
      const candidates = (await wallet.getSpendableVtxos({ withRecoverable: false }))
        .filter((coin) => !coin.assets?.length)
        .sort((a, b) => b.value - a.value || outpointKey(a.txid, a.vout).localeCompare(outpointKey(b.txid, b.vout)))
      const pending = await services.adminStore.pendingWithdrawalInputs(balanceCheckpointScope(services))
      const candidate = candidates.find(availableInput(reservations.reserved(), pending))
      if (!candidate && candidates.some((coin) => pending.has(inputKey(coin)))) throw heldByWithdrawal()
      if (!candidate) break
      if (selected.length === MAX_WITHDRAWAL_INPUTS)
        throw new Error(
          `this withdrawal needs more than ${MAX_WITHDRAWAL_INPUTS} inputs; consolidate the float first — nothing was sent`,
        )
      // Each added input is pinned before the asynchronous quote can let a swap claim it.
      releases.push(reservations.reserve([candidate]))
      selected.push(candidate)
      const offered = await router.route({ raw: address, amount: amountSats, selectedVtxos: [...selected] })
      if (!Number.isSafeInteger(offered.total) || offered.total < amountSats || offered.amount !== amountSats)
        throw new Error('the withdrawal quote has an invalid amount — nothing was sent')
      const total = selected.reduce((sum, coin) => sum + BigInt(coin.value), 0n)
      const change = total - BigInt(offered.total)
      const minimumChange = offered.railId === 'onchain' ? Math.max(Number(info.dust), minimumVtxo) : minimumVtxo
      if (change < 0n) {
        refusal = new Error(
          `selected vtxos net ${total - BigInt(offered.fee)} sats, ${amountSats} needed — nothing was sent`,
        )
        continue
      }
      if (change > 0n && change < BigInt(minimumChange)) {
        refusal = new Error(`change ${change} sats is below dust threshold ${minimumChange} — nothing was sent`)
        continue
      }
      if (offered.railId === 'onchain' && maximumChange > 0n && change > maximumChange)
        throw new Error(
          `change ${change} sats exceeds the server per-output ceiling ${maximumChange} — nothing was sent`,
        )
      quote = offered
      break
    }
    if (!quote)
      throw (
        refusal ??
        new Error(
          "every asset-free coin in the float is pinned by a live swap's funding, or there are none — nothing was sent",
        )
      )
    if (!Number.isSafeInteger(quote.fee) || quote.fee < 0)
      throw new Error('the withdrawal quote has an invalid fee — nothing was sent')
    await params.onSending?.(quote.fee, selected.map(inputKey))
    const { txid } = await (await quote.send()).settled()
    if (!txid) {
      throw new Error(
        `the ${quote.railId} rail settled without a transaction id — the payment may still have gone out; ` +
          'check the wallet and chain before retrying',
      )
    }
    return {
      reference: txid,
      address,
      amount: String(amountSats),
      detail:
        quote.railId === 'onchain'
          ? { route: 'onchain', feeSats: String(quote.fee) }
          : { route: 'arkade', feeSats: String(quote.fee) },
    }
  } finally {
    for (const release of releases) release()
  }
}

const assetWithdrawal = (services: Services): NonNullable<FundSource['assetWithdrawal']> => {
  const { wallet, reservations, dustSats, vtxoMinSats } = services.arkade
  const carrierSats = Number(dustSats > vtxoMinSats ? dustSats : vtxoMinSats)
  return {
    carrierSats,
    async withdraw({ address, assetId, amount, onSending }) {
      const target = BigInt(amount)
      const destination = ArkAddress.decode(address)
      if (destination.version !== 0) throw new Error('unsupported Arkade address version')
      const info = await wallet.arkProvider.getInfo()
      assertRecipientArkadeAddress(address, destination, {
        hrp: networks[services.config.network].hrp,
        signerSet: signerSetFromInfo(info),
      })
      const minimum = Number(info.vtxoMinAmount ?? 0n)
      if (
        !Number.isSafeInteger(carrierSats) ||
        carrierSats <= 0 ||
        carrierSats !== Math.max(Number(info.dust), minimum)
      )
        throw new Error('Arkade output minimum changed. Restart the solver before withdrawing assets.')

      const coins = await wallet.getSpendableVtxos({ withRecoverable: false, requireSynced: true, maxSyncAgeMs: 0 })
      const pending = await services.adminStore.pendingWithdrawalInputs(balanceCheckpointScope(services))
      // Keep selection and reservation synchronous so a concurrent withdrawal sees the pins.
      const selectSkipping = (held: ReadonlySet<string>) =>
        selectAssetInputs(
          coins.filter(availableInput(reservations.reserved(), held)),
          assetId,
          target,
          carrierSats,
          minimum,
          info.vtxoMaxAmount ?? -1n,
        )
      let selected: NormalizedExtendedVirtualCoin[]
      try {
        selected = selectSkipping(pending)
      } catch (shortfall) {
        let isHeldCoinsShortfall = false
        try {
          isHeldCoinsShortfall = pending.size > 0 && selectSkipping(new Set()).length > 0
        } catch {
          // Short even with every held coin back: the first refusal names the real reason.
        }
        throw isHeldCoinsShortfall ? heldByWithdrawal() : shortfall
      }
      const release = reservations.reserve(selected)
      try {
        const router = new PaymentRouter({ wallet, prefs: {} }).use(arkAssetRail())
        const quote = await router.route({
          raw: address,
          amount: carrierSats,
          assets: [{ assetId, amount: target }],
          selectedVtxos: selected,
        })
        if (
          quote.railId !== 'ark-asset' ||
          quote.amount !== carrierSats ||
          quote.total !== carrierSats ||
          quote.fee !== 0 ||
          quote.assets?.delivered.assetId !== assetId ||
          quote.assets.delivered.amount !== target ||
          quote.assets.spent.assetId !== assetId ||
          quote.assets.spent.amount !== target
        )
          throw new Error('the withdrawal quote does not match the requested asset payment')
        await onSending(quote.fee, selected.map(inputKey))
        const { txid } = await (await quote.send()).settled()
        if (!txid) throw new Error('asset withdrawal returned no transaction ID')
        return {
          reference: txid,
          address,
          assetId,
          amount,
          detail: { route: quote.railId, carrierSats: String(carrierSats), feeSats: String(quote.fee) },
        }
      } finally {
        release()
      }
    },
  }
}

const selectAssetInputs = (
  free: NormalizedExtendedVirtualCoin[],
  assetId: string,
  target: bigint,
  carrier: number,
  minimum: number,
  maximum: bigint,
) => {
  const candidates = free.flatMap((coin) => {
    const asset = coin.assets?.find((a) => a.assetId === assetId)
    return asset ? [{ coin, amount: asset.amount }] : []
  })
  candidates.sort((a, b) => {
    if (a.amount === b.amount) return b.coin.value - a.coin.value
    if (a.amount === target || b.amount === target) return a.amount === target ? -1 : 1
    return a.amount > b.amount ? -1 : 1
  })
  const limitError = () => new Error(`no asset input set found within the Arkade output limit of ${maximum} sats`)
  if (maximum > 0n && BigInt(carrier) > maximum) throw limitError()
  const fits = (total: number) => {
    if (!Number.isSafeInteger(total)) throw new Error('invalid withdrawal input value')
    return maximum <= 0n || BigInt(total - carrier) <= maximum
  }
  const covered = (total: number, assetChange: boolean) =>
    (!assetChange && total === carrier) || total >= carrier + (assetChange ? carrier : minimum)
  const plain = free.filter((coin) => !coin.assets?.length).sort((a, b) => a.value - b.value)
  // Both orderings contribute to the final error if the subset search also fails.
  let inputLimit = false
  let outputLimit = false
  const select = () => {
    const selected: NormalizedExtendedVirtualCoin[] = []
    let units = 0n
    let sats = 0
    const add = (coin: NormalizedExtendedVirtualCoin) => {
      const total = sats + coin.value
      if (!fits(total)) {
        outputLimit = true
        return false
      }
      if (selected.length >= MAX_WITHDRAWAL_INPUTS) {
        inputLimit = true
        return false
      }
      selected.push(coin)
      sats = total
      return true
    }
    let next = 0
    while (units < target && next < candidates.length) {
      const { coin, amount } = candidates[next++]!
      if (add(coin)) units += amount
    }
    if (units < target) {
      if (outputLimit || inputLimit) return null
      throw new Error(`insufficient spendable asset balance. Available ${units} base units, need ${target}.`)
    }
    // The SDK returns all surplus and every co-held asset on a single change output.
    let assetChange = units > target || selected.some((coin) => coin.assets!.length > 1)
    if (covered(sats, assetChange)) return selected
    const topUp = plain.find((coin) => covered(sats + coin.value, assetChange))
    if (topUp && add(topUp)) return selected
    for (const { coin } of candidates.slice(next)) {
      if (!add(coin)) continue
      // A top-up with more units makes an asset change carrier mandatory for every later coverage check.
      assetChange = true
      if (covered(sats, assetChange)) return selected
    }
    for (let i = plain.length - 1; i >= 0; i--) {
      if (add(plain[i]!) && covered(sats, assetChange)) return selected
    }
    return null
  }
  const preferred = select()
  if (preferred) return preferred
  // Favor more asset units per sat when the biggest coins crowd out change.
  candidates.sort((a, b) => {
    const diff = a.amount * BigInt(b.coin.value) - b.amount * BigInt(a.coin.value)
    return diff === 0n ? 0 : diff > 0n ? -1 : 1
  })
  const alternative = select()
  if (alternative) return alternative

  const single = candidates.find(
    ({ coin, amount }) =>
      amount >= target && fits(coin.value) && covered(coin.value, amount > target || coin.assets!.length > 1),
  )
  if (single) return [single.coin]
  // Bound backtracking independently of wallet size. Neither greedy order can skip an early coin that fits.
  const options = [...candidates, ...plain.map((coin) => ({ coin, amount: 0n }))]
  const subset: NormalizedExtendedVirtualCoin[] = []
  let remaining = 10_000
  const search = (start: number, units: bigint, sats: number, shared: boolean): boolean => {
    for (let i = start; i < options.length && remaining > 0; i++) {
      if (i >= candidates.length && units < target) break
      remaining--
      const { coin, amount } = options[i]!
      const total = sats + coin.value
      if (!fits(total)) continue
      const next = units + amount
      const change = shared || next > target || (coin.assets?.length ?? 0) > 1
      subset.push(coin)
      if (next >= target && covered(total, change)) return true
      if (subset.length < MAX_WITHDRAWAL_INPUTS && search(i + 1, next, total, change)) return true
      subset.pop()
    }
    return false
  }
  if (search(0, 0n, 0, false)) return subset
  if (!remaining) throw new Error('asset input search limit reached. Consolidate the float or try a different amount.')
  if (inputLimit)
    throw new Error(`no withdrawal found within ${MAX_WITHDRAWAL_INPUTS} inputs. Consolidate the float first.`)
  if (outputLimit) throw limitError()
  throw new Error('not enough unreserved BTC for the asset payment and its change. Add BTC to the Arkade float.')
}

/**
 * Always present — unlike the rail's, which is null without `LN_BACKEND`.
 *
 * Every deployment has an Arkade wallet: `createServices` builds one
 * unconditionally, because there is no solver without a float.
 */
export const arkadeFundSource = (services: Services): FundSource => ({
  id: ARKADE_FUND_SOURCE_ID,
  label: 'arkade float',
  unit: 'sats',
  readBalance: () => arkadeBalance(services),
  withdraw: (params) => arkadeWithdraw(services, params),
  assetWithdrawal: assetWithdrawal(services),
  // Arkade FIRST: it is the one that needs no settlement, so an operator who
  // takes the top option gets spendable float rather than a second chore.
  //
  // `Promise.all` because neither read depends on the other — same shape as
  // `railBalance`'s three concurrent reads. The ORDER of the array is the policy
  // above and is unaffected: `Promise.all` preserves it regardless of which
  // settles first.
  depositOptions: async () => Promise.all([arkadeOffchainDeposit(services), arkadeDeposit(services)]),
})
