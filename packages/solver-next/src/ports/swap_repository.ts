import type { SwapId } from '../domain/shared/ids.js'
import type { Swap } from '../domain/swap/swap.js'

export interface SwapRepository {
  /** Throws `SwapNotFound`. */
  load(id: SwapId): Promise<Swap>
  /** Writes only over the version the swap was loaded with, and answers it under its new one. Throws `StaleSwap`. */
  save(swap: Swap): Promise<Swap>
}
