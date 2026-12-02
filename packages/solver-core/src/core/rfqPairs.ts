/** Directed `v: 2` pairs (docs/rfq-protocol.md § 2.2): CAIP-19 legs, mapped to the `v: 1` pairs a `CorridorSet` is keyed by. */

export interface RfqPairScope {
  /** The network this solver settles on, as CAIP-19 spells it: `bitcoin`, `signet`, `mutinynet` or `regtest`. */
  network: string
  /** The EIP-155 chain this solver's ERC-20 swaps settle on. Absent, no `eip155` leg resolves. */
  evmChainId?: number
}

const V1_PREFIX = { arkade: 'arkade', bolt11: 'lightning', bitcoin: 'onchain' } as const
const CAIP_NAMESPACE = { arkade: 'arkade', lightning: 'bolt11', onchain: 'bitcoin' } as const

const btcCoinType = (network: string): string => (network === 'bitcoin' ? '0' : '1')

/** A canonical CAIP-19 leg as the `v: 1` leg it names on this scope, or undefined when it names nothing served here. */
export const v1LegFor = (id: string, scope: RfqPairScope): string | undefined => {
  const btc = /^(arkade|bolt11|bitcoin):([a-z0-9-]+)\/slip44:([0-9]+)$/.exec(id)
  if (btc) {
    const ok = btc[2] === scope.network && btc[3] === btcCoinType(scope.network)
    return ok ? `${V1_PREFIX[btc[1] as keyof typeof V1_PREFIX]}:BTC` : undefined
  }
  const asset = /^arkade:([a-z0-9-]+)\/asset:([0-9a-f]{68})$/.exec(id)
  if (asset) return asset[1] === scope.network ? `arkade:${asset[2]}` : undefined
  // Compared as strings: a chain id may run to 32 digits, past what a JS number holds exactly.
  const evm = /^eip155:([1-9][0-9]{0,31})\/erc20:(0x[0-9a-f]{40})$/.exec(id)
  if (evm && scope.evmChainId !== undefined && evm[1] === String(scope.evmChainId)) return `ethereum:${evm[2]}`
  return undefined
}

/** A `v: 2` request leg with § 2.2's aliases spelled out. Anything else passes through for `v1LegFor` to judge. */
const canonicalLeg = (leg: string, scope: RfqPairScope): string => {
  const btc = /^(arkade|lightning|onchain):BTC$/.exec(leg)
  if (btc) {
    const namespace = CAIP_NAMESPACE[btc[1] as keyof typeof CAIP_NAMESPACE]
    return `${namespace}:${scope.network}/slip44:${btcCoinType(scope.network)}`
  }
  const asset = /^arkade:([0-9a-f]{68})$/.exec(leg)
  return asset ? `arkade:${scope.network}/asset:${asset[1]}` : leg
}

/**
 * A `v: 2` pair as the canonical pair every answer carries, and the `v: 1` pair it is served under.
 * Undefined when either leg is malformed, another network's, or a spelling § 2.2 does not alias.
 */
export const resolveRfqPair = (pair: string, scope: RfqPairScope): { canonical: string; v1: string } | undefined => {
  const legs = pair.split('->')
  if (legs.length !== 2) return undefined
  const [from, to] = legs.map((leg) => canonicalLeg(leg, scope)) as [string, string]
  const [v1From, v1To] = [v1LegFor(from, scope), v1LegFor(to, scope)]
  if (v1From === undefined || v1To === undefined) return undefined
  return { canonical: `${from}->${to}`, v1: `${v1From}->${v1To}` }
}
