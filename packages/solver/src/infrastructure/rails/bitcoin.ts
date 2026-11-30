import { sendToChainAddress, type AuthenticatedLnd } from 'lightning'
import type { Value } from '../../domain/value.js'
import type { Coin, Wallet, Watcher } from './arkade/rail.js'

/** An Esplora transaction, as `/address/:address/txs` returns it. */
export interface EsploraTx {
  readonly txid: string
  readonly status: { readonly confirmed: boolean; readonly block_height?: number; readonly block_time?: number }
  readonly vin: readonly { readonly txid: string; readonly vout: number; readonly witness?: readonly string[] }[]
  readonly vout: readonly {
    readonly scriptpubkey: string
    readonly scriptpubkey_address?: string
    readonly value: number
  }[]
}

/** A coin counts once `depth` blocks bury it, and so does a spend. Spends are found among the address's own history. */
export const esploraCoins = (address: string, txs: readonly EsploraTx[], tip: number, depth: number): Coin[] => {
  const buried = ({ status }: EsploraTx) => status.confirmed && tip - status.block_height! + 1 >= depth
  return txs.flatMap((tx) =>
    tx.vout.flatMap((out, vout) => {
      if (out.scriptpubkey_address !== address || !buried(tx)) return []
      const spender = txs.find((other) => other.vin.some((input) => input.txid === tx.txid && input.vout === vout))
      const coin = { units: BigInt(out.value), since: tx.status.block_time! }
      if (spender === undefined) return [coin]
      const witness = spender.vin.flatMap((input) => input.witness ?? [])
      const outputs = spender.vout.map((output) => output.scriptpubkey)
      return [{ ...coin, spend: { witness, outputs, final: buried(spender) } }]
    }),
  )
}

const CHAIN_PAGE = 25

export class EsploraWatcher implements Watcher {
  /** `url` is the API root, such as `http://localhost:3000/api` on a local regtest stack. */
  constructor(
    private readonly url: string,
    private readonly depth = 1,
  ) {}

  async coins(address: string): Promise<Coin[]> {
    const [txs, tip] = await Promise.all([this.history(address), this.get('/blocks/tip/height')])
    return esploraCoins(address, txs, Number(tip), this.depth)
  }

  /** Every mempool transaction and every confirmed one: Esplora pages confirmed history 25 at a time. */
  private async history(address: string): Promise<EsploraTx[]> {
    const txs = JSON.parse(await this.get(`/address/${address}/txs`)) as EsploraTx[]
    let page = txs.filter((tx) => tx.status.confirmed)
    while (page.length === CHAIN_PAGE) {
      page = JSON.parse(await this.get(`/address/${address}/txs/chain/${page.at(-1)!.txid}`)) as EsploraTx[]
      txs.push(...page)
    }
    return txs
  }

  private async get(path: string): Promise<string> {
    const response = await fetch(`${this.url}${path}`)
    if (!response.ok) throw new Error(`esplora ${path}: ${response.status}`)
    return response.text()
  }
}

/**
 * LND's on-chain wallet pays our L1 legs. Bitcoin L1 is an `ArkadeRail` over this wallet and an `EsploraWatcher`,
 * with the executor's `claim_onchain` and `refund_onchain` templates and a `maxFee` an L1 claim can pay.
 */
export class LndChainWallet implements Wallet {
  constructor(private readonly lnd: AuthenticatedLnd) {}

  async pay(address: string, value: Value): Promise<string> {
    return (await sendToChainAddress({ lnd: this.lnd, address, tokens: Number(value.units) })).id
  }
}
