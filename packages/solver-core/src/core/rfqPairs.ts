/** CAIP-19 pairs in directed `v: 1` (docs/rfq-protocol.md § 2.2), mapped to the short-form pairs a `CorridorSet` is keyed by. */

export interface RfqPairScope {
  /** The network this solver settles on, as CAIP-19 spells it: `bitcoin`, `signet`, `mutinynet` or `regtest`. */
  network: string
  /** The EIP-155 chain this solver's ERC-20 swaps settle on. Absent, no `eip155` leg resolves. */
  evmChainId?: number
}

const SHORT_PREFIX = { arkade: 'arkade', bolt11: 'lightning', bitcoin: 'onchain' } as const

const btcCoinType = (network: string): string => (network === 'bitcoin' ? '0' : '1')

/** A canonical CAIP-19 leg as the short-form leg it names on this scope, or undefined when it names nothing served here. */
export const v1LegFor = (id: string, scope: RfqPairScope): string | undefined => {
  const btc = /^(arkade|bolt11|bitcoin):([a-z0-9-]+)\/slip44:([0-9]+)$/.exec(id)
  if (btc) {
    const ok = btc[2] === scope.network && btc[3] === btcCoinType(scope.network)
    return ok ? `${SHORT_PREFIX[btc[1] as keyof typeof SHORT_PREFIX]}:BTC` : undefined
  }
  const asset = /^arkade:([a-z0-9-]+)\/asset:([0-9a-f]{68})$/.exec(id)
  if (asset) return asset[1] === scope.network ? `arkade:${asset[2]}` : undefined
  // Compared as strings: a chain id may run to 32 digits, past what a JS number holds exactly.
  const evm = /^eip155:([1-9][0-9]{0,31})\/erc20:(0x[0-9a-f]{40})$/.exec(id)
  if (evm && scope.evmChainId !== undefined && evm[1] === String(scope.evmChainId)) return `ethereum:${evm[2]}`
  return undefined
}

/** A short-form leg never holds `/`, and every CAIP-19 leg does. */
export const isCaip19Pair = (pair: string): boolean => pair.includes('/')

/**
 * A pair of two canonical CAIP-19 legs as the short-form pair it is served under. Undefined when either leg is
 * malformed, another network's, or in the short form: a pair uses one spelling.
 */
export const resolveRfqPair = (pair: string, scope: RfqPairScope): string | undefined => {
  const legs = pair.split('->')
  if (legs.length !== 2) return undefined
  const [from, to] = legs.map((leg) => v1LegFor(leg, scope))
  return from === undefined || to === undefined ? undefined : `${from}->${to}`
}
