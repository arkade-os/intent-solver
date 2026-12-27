import { join } from 'node:path'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { expect, it } from 'vitest'
import { AdminStore } from '@arkade-os/solver-app/admin/db.js'
import { buildAdminApp } from '@arkade-os/solver-app/admin/server.js'
import { walletDbPath } from '@arkade-os/solver-app/config.js'
import { balanceCheckpointScope } from '@arkade-os/solver-app/ops/balanceCheckpoints.js'
import type { Services } from '@arkade-os/solver-app/ops/services.js'
import { createArkadeContext, type ArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { NETWORKS } from '@arkade-os/solver-core/core/networks.js'
import { poll } from '@arkade-os/solver-core/util/poll.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { requireStack } from './support/preflight.js'
import { e2eNetwork, SETUP_TIMEOUT_MS, tempStoreDir } from './support/stack.js'

it(
  'withdraws an Arkade asset through the admin API and returns change to the solver',
  async () => {
    await requireStack('Arkade asset withdrawal', ['arkd'])
    const network = e2eNetwork()
    if (network !== 'regtest') throw new Error('asset withdrawal test requires regtest')
    const { arkadeHrp, arkdNetwork, isMainnet } = NETWORKS[network]
    const operatorUrl = process.env.ARKADE_OPERATOR_URL!
    const options = {
      operatorUrl,
      arkadeHrp,
      isMainnet,
      expectedArkdNetwork: arkdNetwork,
      esploraUrl: process.env.ARKADE_ESPLORA_URL ?? process.env.ESPLORA_URL,
    }
    const driver = betterSqliteDriver(':memory:')
    const wallets: ArkadeContext[] = []
    const open = async (mnemonic: string, databasePath: string) => {
      const ctx = await createArkadeContext({ ...options, mnemonic, databasePath })
      wallets.push(ctx)
      return ctx
    }
    try {
      const arkade = await open(process.env.WALLET_MNEMONIC!, walletDbPath(process.env))
      const treasury = await open(generateMnemonic(wordlist), join(tempStoreDir(), 'treasury.sqlite'))
      const address = await treasury.wallet.getAddress()
      const held = (await arkade.wallet.getBalance()).availableAssets.find((a) => a.amount > 1n)
      if (!held) throw new Error('mint a regtest asset with at least two base units first')
      const { assetId } = held
      const assetAmount = '1'
      const adminStore = await AdminStore.open(driver)
      const services = {
        arkade,
        adminStore,
        config: { network, arkade: options },
        ln: null,
        onchain: null,
      } as unknown as Services
      const app = buildAdminApp({ services, startedAt: Date.now(), mode: 'relay' })
      const response = await app.request('/api/actions/fund-withdraw', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'arkade', address, confirm: address, assetId, assetAmount }),
      })
      const body = (await response.json()) as { result: { reference: string } }
      expect(response.status, JSON.stringify(body)).toBe(200)
      const carrier = Number(arkade.dustSats > arkade.vtxoMinSats ? arkade.dustSats : arkade.vtxoMinSats)
      const asset = { assetId, amount: assetAmount }
      expect(await adminStore.listOperatorWithdrawals(balanceCheckpointScope(services), 0)).toEqual([
        expect.objectContaining({
          state: 'sent',
          amountSats: carrier,
          feeSats: 0,
          asset,
          reference: body.result.reference,
        }),
      ])
      const check = (ctx: ArkadeContext, expected: bigint) =>
        poll(
          async () => {
            const balance = await ctx.wallet.getBalance()
            return balance.availableAssets.find((a) => a.assetId === assetId)?.amount === expected ? balance : null
          },
          { attempts: 30, intervalMs: 1000, whenExhausted: `expected ${expected} units of ${assetId}` },
        )
      await check(treasury, BigInt(assetAmount))
      expect(await treasury.wallet.getSpendableVtxos()).toContainEqual(
        expect.objectContaining({
          txid: body.result.reference,
          value: carrier,
          assets: [{ assetId, amount: BigInt(assetAmount) }],
        }),
      )
      await check(arkade, held.amount - BigInt(assetAmount))
      const sent = (await arkade.wallet.getTransactionHistory()).find(
        (row) => row.key.arkTxid === body.result.reference,
      )
      expect(sent).toMatchObject({
        type: 'SENT',
        settled: true,
        amount: carrier,
        assets: [{ assetId, amount: -BigInt(assetAmount) }],
      })
    } finally {
      for (const ctx of wallets) await ctx.close()
      await driver.close()
    }
  },
  SETUP_TIMEOUT_MS,
)
