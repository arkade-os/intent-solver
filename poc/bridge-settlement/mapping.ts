import type { Equivalence } from './types.js'

/** Locally configured equivalence. A ticker never establishes this binding. */
export class EquivalenceMap {
  constructor(private readonly rows: readonly Equivalence[]) {
    if (rows.length === 0) throw new Error('equivalence map is empty')
  }

  byPublicTo(chain: string, token: string): Equivalence {
    const found = this.rows.find((row) => row.chain === chain && row.token.toLowerCase() === token.toLowerCase())
    if (!found) throw new Error(`no equivalence for ${chain}/${token}`)
    return found
  }

  byAssetId(assetId: string): Equivalence {
    const found = this.rows.find((row) => row.arkadeAssetId === assetId)
    if (!found) throw new Error(`no equivalence for asset ${assetId}`)
    return found
  }

  byTicker(bridgeId: string, ticker: string, chain: string): Equivalence {
    const found = this.rows.find(
      (row) => row.bridgeId === bridgeId && row.wrappedTicker === ticker && row.chain === chain,
    )
    if (!found) throw new Error(`no equivalence for ${bridgeId} ${ticker} on ${chain}`)
    return found
  }
}
