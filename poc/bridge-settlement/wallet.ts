import { EsploraProvider, MnemonicIdentity, RestArkProvider, RestIndexerProvider, Wallet } from '@arkade-os/sdk'
import {
  SQLiteBatchRegistrationRepository,
  SQLiteContractRepository,
  SQLiteWalletRepository,
} from '@arkade-os/sdk/repositories/sqlite'
import { sqliteExecutor } from '@arkade-os/solver-arkade/arkade/wallet.js'

export interface HdWalletHandle {
  wallet: Awaited<ReturnType<typeof Wallet.create>>
  close(): Promise<void>
}

/** HD wallet so the mock bridge can mint a unique treasury per unwrap quote. */
export const createHdWallet = async (config: {
  mnemonic: string
  operatorUrl: string
  databasePath: string
  esploraUrl?: string
  isMainnet: boolean
}): Promise<HdWalletHandle> => {
  const identity = MnemonicIdentity.fromMnemonic(config.mnemonic, { isMainnet: config.isMainnet })
  const executor = sqliteExecutor(config.databasePath)
  try {
    const wallet = await Wallet.create({
      identity,
      walletMode: 'hd',
      arkProvider: new RestArkProvider(config.operatorUrl),
      indexerProvider: new RestIndexerProvider(config.operatorUrl),
      storage: {
        walletRepository: new SQLiteWalletRepository(executor),
        contractRepository: new SQLiteContractRepository(executor),
        intentRepository: new SQLiteBatchRegistrationRepository(executor),
      },
      onchainProvider: config.esploraUrl === undefined ? undefined : new EsploraProvider(config.esploraUrl),
      settlementConfig: false,
    })
    return {
      wallet,
      close: async () => {
        await wallet.dispose()
        executor.close()
      },
    }
  } catch (error) {
    executor.close()
    throw error
  }
}
