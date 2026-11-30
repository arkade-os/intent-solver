import { ArkAddress } from '@arkade-os/sdk'
import { betterSqliteDriver } from '@arkade-os/solver-db/driver.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Solver } from '../src/application/solver.js'
import { fee } from '../src/application/strategies/quoting.js'
import { hashlockSwap } from '../src/application/strategies/swaps.js'
import { Solution } from '../src/domain/solution/solution.js'
import { SqlSolutionRepository } from '../src/infrastructure/store/sqlSolutionRepository.js'
import { startSolverNode, type SolverNode } from '../src/interface/node.js'
import {
  arkadeBalance,
  arkSend,
  chainBalance,
  clientClaim,
  faucet,
  ids,
  keyParty,
  lncli,
  log,
  mine,
  newSecret,
  now,
  openSolver,
  p2tr,
  payInBackground,
  sleep,
  type SolverSide,
} from './support.js'

const ARKD = 'http://localhost:7070'
const HOUR = 3600

let side: SolverSide
let solutions: SqlSolutionRepository
let node: SolverNode
const faults: unknown[] = []

beforeAll(async () => {
  side = await openSolver(1_000_000n)
  solutions = await SqlSolutionRepository.open(betterSqliteDriver(':memory:'))
  const swaps = hashlockSwap({
    name: 'swap',
    price: fee(100n),
    lockFor: 2 * HOUR,
    collectWindow: 600,
    quoteFor: 600,
    us: side.us,
  })
  const solver = new Solver([swaps], side.rails, solutions, now, (fault) => faults.push(fault))
  node = await startSolverNode({
    solver,
    solutions,
    us: { parties: side.us, minConfirmations: 1 },
    network: 'regtest',
    http: { host: '127.0.0.1', port: 0 },
    admin: { host: '127.0.0.1', port: 0, token: 'e2e-operator-token' },
    everyMs: 1_000,
    log: (event, fields) => {
      if (event === 'fault') faults.push(fields)
      log('node', event, JSON.stringify(fields ?? {}))
    },
  })
})
afterAll(async () => {
  await node?.stop()
  await side?.wallet.dispose?.()
})

const arkadeAddress = async (program: string) => {
  const info = (await (await fetch(`${ARKD}/v1/info`)).json()) as { signerPubkey: string }
  return new ArkAddress(Buffer.from(info.signerPubkey.slice(2), 'hex'), Buffer.from(program, 'hex'), 'tark').encode()
}

const rfq = async (rfqId: string, pair: string, side_: 'from' | 'to', amount: string | null, profile: object) => {
  const response = await fetch(`${node.httpUrl}/v1/swap`, {
    method: 'POST',
    body: JSON.stringify({
      v: 1,
      type: 'rfq_request',
      rfq_id: rfqId,
      pair,
      amount_side: side_,
      ...(amount === null ? {} : { amount }),
      contract_versions: ['vhtlc-v1'],
      profile,
    }),
  })
  const quote = (await response.json()) as Record<string, unknown> & { profile: Record<string, string> }
  log('quote', response.status, JSON.stringify(quote))
  expect(response.status).toBe(201)
  expect(quote).toMatchObject({ type: 'rfq_quote', rfq_id: rfqId, contract_version: 'vhtlc-v1' })
  return quote
}

/** Polls the solver's own status endpoint, mining a block between polls when the swap touches L1. */
const until = async (rfqId: string, states: string[], { mining = false, timeout = 240_000 } = {}) => {
  const end = Date.now() + timeout
  let last = ''
  for (;;) {
    const status = (await (await fetch(`${node.httpUrl}/v1/rfq/${rfqId}`)).json()) as {
      state: string
      profile: Record<string, string>
    }
    if (status.state !== last) log('status', rfqId.slice(0, 8), status.state)
    last = status.state
    if (states.includes(status.state)) return status
    if (Date.now() > end) throw new Error(`stuck at ${status.state}, waiting for ${states}`)
    if (mining) mine(1)
    await sleep(2_000)
  }
}

/**
 * The payout, once locked where the client can claim it. A client derives this contract itself; the test reads the
 * solver's store instead.
 */
const lockedPayout = async (rfqId: string, { mining = false } = {}) => {
  for (const end = Date.now() + 240_000; Date.now() < end; await sleep(2_000)) {
    const out = Solution.leg((await solutions.load(rfqId))!.solution, 'out')
    if (out.state === 'locked') return out.contract!
    if (mining) mine(1)
  }
  throw new Error(`the payout of ${rfqId} never locked`)
}

describe('the solver node, over its wire, on regtest', () => {
  it('receives over Lightning onto Arkade', async () => {
    const { secret, hash } = newSecret()
    const client = keyParty()
    const quote = await rfq(hash, 'lightning:BTC->arkade:BTC', 'from', '50000', {
      payment_hash: hash,
      payout_address: await arkadeAddress(client.program!),
      payout_pubkey: client.program,
    })
    expect(quote).toMatchObject({ from_amount: '50000', to_amount: '49500' })
    const paying = payInBackground(quote.profile.invoice!)

    log('client claim', await clientClaim(ids.template_claim!, await lockedPayout(hash), secret))
    const settled = await until(hash, ['settled'])
    expect(settled.profile.preimage).toBe(secret)
    expect(await paying).toMatch(/SUCCEEDED/)
    expect(await arkadeBalance(client.program!)).toBe(49_500n)
  })

  it('sends from Arkade over Lightning', async () => {
    const { secret, hash } = newSecret()
    const client = keyParty()
    const { payment_request: invoice } = JSON.parse(
      lncli('ir-lnd', 'addinvoice', '--amt', '49500', '--preimage', secret),
    ) as { payment_request: string }
    const quote = await rfq(hash, 'arkade:BTC->lightning:BTC', 'to', null, {
      invoice,
      refund_address: await arkadeAddress(client.program!),
      client_refund_pubkey: client.program,
    })
    // Exact out: the least input that pays 49,500 sats.
    expect(quote).toMatchObject({ from_amount: '49999', to_amount: '49500' })
    const before = await arkadeBalance(side.us.arkade!.program!)
    log('client funds', arkSend(quote.profile.lockup_address!, 49_999n))

    expect((await until(hash, ['settled'])).profile.preimage).toBe(secret)
    expect(JSON.parse(lncli('ir-lnd', 'lookupinvoice', hash)).state).toBe('SETTLED')
    expect((await arkadeBalance(side.us.arkade!.program!)) - before).toBe(49_999n)
  })

  it('sends from Arkade to bitcoin L1', async () => {
    const { secret, hash } = newSecret()
    const client = keyParty()
    const quote = await rfq(hash, 'arkade:BTC->onchain:BTC', 'from', '100000', {
      payment_hash: hash,
      payout_pubkey: client.program,
      refund_address: await arkadeAddress(client.program!),
      client_refund_pubkey: client.program,
    })
    log('client funds', arkSend(quote.profile.lockup_address!, 100_000n))

    // The client takes its L1 payout through the executor, revealing the secret in the witness.
    log(
      'client claim',
      await clientClaim(ids.template_claim_onchain!, await lockedPayout(hash, { mining: true }), secret),
    )
    await until(hash, ['settled'], { mining: true })
    const paid = await chainBalance(p2tr(client.program!))
    expect(paid).toBeGreaterThanOrEqual(98_000n)
    expect(paid).toBeLessThanOrEqual(99_000n)
  })

  it('receives on bitcoin L1 onto Arkade', async () => {
    const { secret, hash } = newSecret()
    const [from, to] = [keyParty(), keyParty()]
    const quote = await rfq(hash, 'onchain:BTC->arkade:BTC', 'from', '100000', {
      payment_hash: hash,
      payout_address: await arkadeAddress(to.program!),
      payout_pubkey: to.program,
      client_refund_pubkey: from.program,
    })
    const before = await chainBalance(side.l1)
    faucet(quote.profile.htlc_address!, 100_000n)

    log('client claim', await clientClaim(ids.template_claim!, await lockedPayout(hash, { mining: true }), secret))
    await until(hash, ['settled'], { mining: true })
    expect(await arkadeBalance(to.program!)).toBe(99_000n)
    const gained = (await chainBalance(side.l1)) - before
    expect(gained).toBeGreaterThanOrEqual(99_000n)
    expect(gained).toBeLessThanOrEqual(100_000n)
  })

  it('reported no fault', () => {
    expect(faults).toEqual([])
  })
})
