import {
  ArkAddress,
  ConditionWitness,
  EsploraProvider,
  getArkPsbtFields,
  isVtxoSpent,
  RestArkProvider,
  RestIndexerProvider,
  Transaction,
  Wallet,
  type Identity,
  type VirtualCoin,
} from '@arkade-os/sdk'
import { SQLiteContractRepository, SQLiteWalletRepository } from '@arkade-os/sdk/repositories/sqlite'
import Database from 'better-sqlite3'
import type { Value } from '../../../domain/value.js'
import type { Party } from '../../../domain/solution/leg.js'
import type { Coin, Wallet as Payer, Watcher } from './rail.js'

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')

/** Under Node the SDK has no default store: IndexedDB does not exist there. */
export const arkadeWallet = async (config: {
  identity: Identity
  arkServerUrl: string
  databasePath: string
  esploraUrl?: string
}): Promise<Wallet> => {
  const db = new Database(config.databasePath)
  db.pragma('journal_mode = WAL')
  const sql = {
    run: async (query: string, params: unknown[] = []) => void db.prepare(query).run(...(params as never[])),
    get: async (query: string, params: unknown[] = []) => db.prepare(query).get(...(params as never[])) as never,
    all: async (query: string, params: unknown[] = []) => db.prepare(query).all(...(params as never[])) as never,
  }
  return Wallet.create({
    identity: config.identity,
    arkProvider: new RestArkProvider(config.arkServerUrl),
    indexerProvider: new RestIndexerProvider(config.arkServerUrl),
    storage: {
      walletRepository: new SQLiteWalletRepository(sql),
      contractRepository: new SQLiteContractRepository(sql),
    },
    ...(config.esploraUrl === undefined ? {} : { onchainProvider: new EsploraProvider(config.esploraUrl) }),
    // Otherwise the SDK polls and renews coins on its own schedule, beside ours.
    settlementConfig: false,
  })
}

/** Us, as a VHTLC names a party: our key, and the program our wallet receives at. */
export const arkadeParty = async (wallet: Wallet): Promise<Party> => ({
  pubkey: hex(await wallet.identity.compressedPublicKey()),
  program: hex(ArkAddress.decode(await wallet.getAddress()).vtxoTaprootKey),
})

/** The witness items of every input: arkd carries a leaf's arguments in the PSBT condition field. */
const witnessOf = (tx: Transaction): string[] =>
  Array.from({ length: tx.inputsLength }, (_, i) => [
    ...getArkPsbtFields(tx, i, ConditionWitness).flat(),
    ...(tx.getInput(i).finalScriptWitness ?? []),
  ])
    .flat()
    .map(hex)

/**
 * The checkpoint (`spentBy`) carries the spend's witness, the Arkade transaction (`arkTxId`) its payout.
 * Offchain spends are final once the server cosigned them.
 */
export const vtxoCoins = (vtxos: readonly VirtualCoin[], txs: readonly Transaction[]): Coin[] => {
  const byId = new Map(txs.map((tx) => [tx.id, tx]))
  return vtxos.map((vtxo) => {
    const coin = { units: BigInt(vtxo.value), since: Math.floor(vtxo.createdAt.getTime() / 1000) }
    if (!isVtxoSpent(vtxo)) return coin
    const [checkpoint, ark] = [vtxo.spentBy, vtxo.arkTxId].map((id) => (id ? byId.get(id) : undefined))
    const outputs =
      ark === undefined ? [] : Array.from({ length: ark.outputsLength }, (_, i) => ark.getOutput(i).script)
    const witness = [checkpoint, ark].flatMap((tx) => (tx === undefined ? [] : witnessOf(tx)))
    return {
      ...coin,
      spend: { witness, outputs: outputs.flatMap((script) => (script ? [hex(script)] : [])), final: true },
    }
  })
}

/** The Arkade side of `ArkadeRail`, over an SDK wallet and its indexer. */
export class ArkadeChain implements Watcher, Payer {
  constructor(private readonly wallet: Wallet) {}

  async pay(address: string, value: Value): Promise<string> {
    return this.wallet.send({ recipients: [{ address, amount: Number(value.units) }] })
  }

  async coins(address: string): Promise<Coin[]> {
    const indexer = this.wallet.indexerProvider
    const scripts = [hex(ArkAddress.decode(address).pkScript)]
    const vtxos: VirtualCoin[] = []
    for (let pageIndex = 0; ;) {
      const { vtxos: page, page: at } = await indexer.getVtxos({ scripts, pageIndex, pageSize: 100 })
      vtxos.push(...page)
      if (page.length === 0 || at === undefined || at.current >= at.total) break
      pageIndex = at.next
    }
    const ids = [...new Set(vtxos.flatMap((vtxo) => [vtxo.spentBy, vtxo.arkTxId]).filter((id): id is string => !!id))]
    // arkd answers at most 100 txids per request.
    const txs: string[] = []
    for (let i = 0; i < ids.length; i += 100) txs.push(...(await indexer.getVirtualTxs(ids.slice(i, i + 100))).txs)
    return vtxoCoins(
      vtxos,
      txs.map((psbt) => Transaction.fromPSBT(Buffer.from(psbt, 'base64'))),
    )
  }
}
