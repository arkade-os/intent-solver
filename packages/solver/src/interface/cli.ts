#!/usr/bin/env node
import { betterSqliteDriver } from '@arkade-os/solver-db/driver.js'
import { Solver } from '../application/solver.js'
import { fee } from '../application/strategies/quoting.js'
import { hashlockSwap } from '../application/strategies/swaps.js'
import { SqlSolutionRepository } from '../infrastructure/store/sqlSolutionRepository.js'
import { loadConfig } from './config.js'
import { startSolverNode } from './node.js'
import { buildRails } from './rails.js'

const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }))

const main = async () => {
  const path = process.argv[2] ?? process.env.SOLVER_CONFIG
  if (path === undefined) throw new Error('usage: arkade-solver <config.json> (or SOLVER_CONFIG)')
  const config = loadConfig(path)

  const solutions = await SqlSolutionRepository.open(betterSqliteDriver(config.database))
  const { rails, parties, arkadeAddress, l1Address } = await buildRails(config)
  log('wallet', { arkadeAddress, l1Address })
  const swaps = hashlockSwap({
    name: 'swap',
    price: fee(BigInt(config.pricing.feeBps)),
    quoteFor: config.pricing.quoteForSeconds,
    lockFor: config.pricing.lockForSeconds,
    collectWindow: config.pricing.collectWindowSeconds,
    us: parties,
  })
  const now = () => Math.floor(Date.now() / 1000)
  const solver = new Solver([swaps], rails, solutions, now, (fault) =>
    log('fault', { error: fault instanceof Error ? fault.message : String(fault) }),
  )
  const node = await startSolverNode({
    solver,
    solutions,
    us: { parties, minConfirmations: config.bitcoin.minConfirmations },
    network: config.network,
    http: config.http,
    admin: config.admin,
    everyMs: config.scheduler.everyMs,
    ...(config.relay === undefined
      ? {}
      : { relay: { url: config.relay.url, secretKey: Buffer.from(config.arkade.privateKey, 'hex') } }),
    log,
  })

  let stopping = false
  const stop = async (signal: string) => {
    if (stopping) return
    stopping = true
    log('stopping', { signal })
    await node.stop()
    process.exit(0)
  }
  process.on('SIGINT', () => void stop('SIGINT'))
  process.on('SIGTERM', () => void stop('SIGTERM'))
}

main().catch((error: unknown) => {
  log('fatal', { error: error instanceof Error ? error.message : String(error) })
  process.exit(1)
})
