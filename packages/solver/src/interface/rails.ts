import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { SingleKey } from '@arkade-os/sdk'
import { bech32m } from '@scure/base'
import { authenticatedLndGrpc, createChainAddress } from 'lightning'
import type { Party } from '../domain/solution/leg.js'
import type { RailId } from '../domain/value.js'
import { HttpExecutor } from '../infrastructure/rails/arkade/executor.js'
import { ArkadeRail, type ArkadeSettings } from '../infrastructure/rails/arkade/rail.js'
import { ArkadeChain, arkadeParty, arkadeWallet } from '../infrastructure/rails/arkade/sdk.js'
import { EsploraWatcher, LndChainWallet } from '../infrastructure/rails/bitcoin.js'
import { LightningRail } from '../infrastructure/rails/lightning.js'
import type { Rail } from '../ports/rail.js'
import type { Config } from './config.js'

const programOf = (address: string): string => {
  const { words } = bech32m.decode(address as `${string}1${string}`)
  return Buffer.from(bech32m.fromWords(words.slice(1))).toString('hex')
}

export const buildRails = async (config: Config) => {
  mkdirSync(dirname(config.arkade.walletDatabase), { recursive: true })
  const wallet = await arkadeWallet({
    identity: SingleKey.fromHex(config.arkade.privateKey),
    arkServerUrl: config.arkade.serverUrl,
    databasePath: config.arkade.walletDatabase,
    esploraUrl: config.bitcoin.esploraUrl,
  })
  const { lnd } = authenticatedLndGrpc(config.lightning)
  const executor = new HttpExecutor(config.executor.url)
  const arkade: ArkadeSettings = {
    id: 'arkade',
    contract: config.executor.contract,
    delays: config.executor.delays,
    maxFee: config.executor.maxFee.arkade,
    templates: { claim: config.executor.templates.claim, refund: config.executor.templates.refund },
  }
  const bitcoin: ArkadeSettings = {
    ...arkade,
    id: 'bitcoin',
    maxFee: config.executor.maxFee.bitcoin,
    templates: { claim: config.executor.templates.claimOnchain, refund: config.executor.templates.refundOnchain },
  }
  const chain = new ArkadeChain(wallet)
  const esplora = new EsploraWatcher(config.bitcoin.esploraUrl, config.bitcoin.minConfirmations)
  const rails = new Map<RailId, Rail>([
    ['arkade', new ArkadeRail(arkade, executor, chain, chain)],
    ['bitcoin', new ArkadeRail(bitcoin, executor, esplora, new LndChainWallet(lnd))],
    ['lightning', new LightningRail({ id: 'lightning', ...config.lightning }, lnd)],
  ])
  const ark = await arkadeParty(wallet)
  // On L1 we are paid at an LND taproot address: our Arkade program is no key LND can spend from.
  const { address } = await createChainAddress({ lnd, format: 'p2tr' })
  const parties: Record<RailId, Party> = {
    arkade: ark,
    bitcoin: { pubkey: ark.pubkey!, program: programOf(address) },
    lightning: {},
  }
  return { rails, parties, arkadeAddress: await wallet.getAddress(), l1Address: address }
}
