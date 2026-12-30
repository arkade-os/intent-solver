import { Reason, ReasonCode } from '../../domain/shared/reason.js'
import type { Timestamp } from '../../domain/shared/time.js'
import { LegState, Reference, Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import type { SwapContractDeposit, SwapContractDeposits, SwapContracts } from '../../ports/arkade.js'
import type { LegReader } from '../../ports/leg.js'

const heldOf = (deposit: SwapContractDeposit, assetId: string | null): bigint =>
  assetId === null
    ? deposit.sats
    : deposit.assets.reduce((sum, held) => (held.assetId === assetId ? sum + held.amount : sum), 0n)

const hasOnly = (deposit: SwapContractDeposit, assetId: string | null, amount: bigint): boolean =>
  heldOf(deposit, assetId) === amount && deposit.assets.every((held) => held.assetId === assetId || held.amount === 0n)

/** The `from` leg of an asset swap: the client deposits at the contract's script, and our fill takes it from there. */
export class FromAssetSwapReader implements LegReader {
  constructor(
    private readonly contracts: SwapContracts,
    private readonly deposits: SwapContractDeposits,
  ) {}

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    const hasNoDeposit = swap.isDepositPending
    if (!hasNoDeposit && swap.from.state !== LegState.Locked) {
      return Observation.unknown()
    }
    const isQuoteExpired = hasNoDeposit && swap.quote.expiredAt(now)
    if (isQuoteExpired) {
      return Observation.pending()
    }
    const contract = await this.contracts.of(swap.id)
    const { depositAssetId: assetId, depositAmount: amount, deposit: recorded } = contract
    const isAssetToAsset = assetId !== null && contract.payoutAssetId !== null
    const isRecorded = (seen: SwapContractDeposit): boolean =>
      seen.txid === recorded?.txid && seen.vout === recorded.vout
    const accept = (seen: SwapContractDeposit): boolean =>
      !isAssetToAsset || ((hasNoDeposit || isRecorded(seen)) && hasOnly(seen, assetId, amount))
    const deposit = await this.deposits.at(contract, accept)
    const held = deposit === null ? 0n : heldOf(deposit, assetId)
    if (deposit === null || held <= 0n) {
      return Observation.pending()
    }
    const reference = Reference.of(`${deposit.txid}:${deposit.vout}`)
    // Left to the swap, a short deposit would wait for more. Today it is refused, so it is refused here.
    if (hasNoDeposit && held < amount) {
      return Observation.unusableHolding(Reason.of(ReasonCode.DepositShort), { units: held, reference })
    }
    // The client can refund a deposit at an contract at any moment.
    return Observation.locked({ units: held, refundOpensAt: now, reference })
  }
}
