import type { Timestamp } from '../../domain/shared/time.js'
import type { Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import type { SwapContractDeposits, SwapContracts } from '../../ports/arkade.js'
import { DepositReturnKind, SettlementKind, type FromLeg } from '../../ports/leg.js'
import { FromAssetSwapReader } from './from_asset_swap_reader.js'

/**
 * `FromAssetSwapReader` as the leg of a swap that is advanced. It has nothing to send of its own: the fill takes the
 * deposit in the transaction that pays, and only the client can take a deposit back from an contract.
 */
export class FromAssetSwap implements FromLeg {
  private readonly reader: FromAssetSwapReader

  constructor(contracts: SwapContracts, deposits: SwapContractDeposits) {
    this.reader = new FromAssetSwapReader(contracts, deposits)
  }

  observe(swap: Swap, now: Timestamp): Promise<Observation> {
    return this.reader.observe(swap, now)
  }

  readonly settlement = { kind: SettlementKind.ByFill } as const
  readonly depositReturn = { kind: DepositReturnKind.ByClient } as const

  /** An contract's address cannot be closed: a deposit that comes late is the client's to take back. */
  async closeDeposit(): Promise<void> {}
}
