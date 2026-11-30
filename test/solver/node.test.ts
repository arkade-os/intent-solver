import { ArkAddress } from '@arkade-os/sdk'
import { betterSqliteDriver } from '@arkade-os/solver-db/driver.js'
import { afterEach, describe, expect, it } from 'vitest'
import { Solver } from '@arkade-os/solver/application/solver.js'
import { fee } from '@arkade-os/solver/application/strategies/quoting.js'
import { hashlockSwap } from '@arkade-os/solver/application/strategies/swaps.js'
import { SqlSolutionRepository } from '@arkade-os/solver/infrastructure/store/sqlSolutionRepository.js'
import { startSolverNode, type SolverNode } from '@arkade-os/solver/interface/node.js'
import { HASH, HOUR, MINUTE, SECRET, world } from './world.js'

const US = { pubkey: `03${'b2'.repeat(32)}`, program: 'b2'.repeat(32) }
const CLIENT_KEY = 'c3'.repeat(32)
const PAYOUT = new ArkAddress(Buffer.alloc(32, 0xaa), Buffer.from(CLIENT_KEY, 'hex'), 'tark').encode()
const TOKEN = 'operator-token-123456'
const RFQ_ID = 'f1'.repeat(32)

const request = (changes: Record<string, unknown> = {}) => ({
  v: 1,
  type: 'rfq_request',
  rfq_id: RFQ_ID,
  pair: 'lightning:BTC->arkade:BTC',
  amount_side: 'from',
  amount: '100000',
  contract_versions: ['vhtlc-v1'],
  profile: { payment_hash: HASH, payout_address: PAYOUT, payout_pubkey: CLIENT_KEY },
  ...changes,
})

const nodes: SolverNode[] = []
afterEach(async () => {
  await Promise.all(nodes.splice(0).map((node) => node.stop()))
})

const start = async () => {
  const w = world()
  const rails = new Map([w.lightning, w.arkade, w.bitcoin].map((rail) => [rail.id, rail]))
  const solutions = await SqlSolutionRepository.open(betterSqliteDriver(':memory:'))
  const swaps = hashlockSwap({
    name: 'swap',
    price: fee(50n),
    lockFor: 2 * HOUR,
    collectWindow: 90 * MINUTE,
    quoteFor: 15 * MINUTE,
    us: { arkade: US, bitcoin: US, lightning: {} },
  })
  const solver = new Solver([swaps], rails, solutions, w.now, () => {})
  const node = await startSolverNode({
    solver,
    solutions,
    us: { parties: { arkade: US, bitcoin: US, lightning: {} }, minConfirmations: 1 },
    network: 'regtest',
    http: { host: '127.0.0.1', port: 0 },
    admin: { host: '127.0.0.1', port: 0, token: TOKEN },
    // The test drives every pass itself.
    everyMs: 3_600_000,
    log: () => {},
  })
  nodes.push(node)
  const post = (body: unknown) =>
    fetch(`${node.httpUrl}/v1/swap`, { method: 'POST', body: JSON.stringify(body) }).then(async (response) => ({
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    }))
  const status = () => fetch(`${node.httpUrl}/v1/rfq/${RFQ_ID}`).then((response) => response.json())
  const admin = (path: string, init: RequestInit = {}, token = TOKEN) =>
    fetch(`${node.adminUrl}${path}`, { ...init, headers: { authorization: `Bearer ${token}` } })
  return { w, node, post, status, admin }
}

describe('the solver over its wire', () => {
  it('quotes a Lightning receive only on the contract it settles on, and re-emits it on a retry', async () => {
    const { post } = await start()
    const { contract_versions: _, ...legacy } = request()
    expect(await post(legacy)).toMatchObject({ status: 422, body: { reason: 'unsupported_pair' } })
    expect(await post(request({ contract_versions: ['lightning-receive-v2'] }))).toMatchObject({
      status: 422,
      body: { reason: 'unsupported_payload', error_code: 'contract_version_unsupported' },
    })

    const quote = await post(request())
    expect(quote).toMatchObject({
      status: 201,
      body: {
        type: 'rfq_quote',
        rfq_id: RFQ_ID,
        from_amount: '100000',
        to_amount: '99500',
        solver_pubkey: US.program,
        contract_version: 'vhtlc-v1',
        profile: { payment_hash: HASH, invoice: `ours:${HASH}`, solver_refund_pk_script: `5120${US.program}` },
      },
    })
    // The executor gives the address when it registers the contract; the fake rails register nothing.
    expect(quote.body.profile).toHaveProperty('lockup_address')
    expect(await post(request())).toEqual(quote)
    expect(await post(request({ amount: '200000' }))).toMatchObject({ status: 422, body: { reason: 'quote_conflict' } })
  })

  it('settles a funded swap pass by pass, and gives the preimage only once settled', async () => {
    const { w, node, post, status } = await start()
    await post(request())
    const solution = { id: RFQ_ID } as never
    expect(await status()).toMatchObject({ state: 'quoted' })

    w.lightning.lock(solution, 'in', w.now() + 6 * HOUR, 100_000n)
    await node.scheduler.pass()
    expect(await status()).toMatchObject({ state: 'filling' })
    expect(w.arkade.acts).toEqual(['open out'])

    w.arkade.claim(solution, 'out', SECRET)
    await node.scheduler.pass()
    expect(await status()).toMatchObject({ state: 'filled', profile: { payment_hash: HASH } })
    expect(((await status()) as { profile: object }).profile).not.toHaveProperty('preimage')
    await node.scheduler.pass()
    expect(await status()).toMatchObject({ state: 'settled', profile: { preimage: SECRET } })
  })

  it('answers unknown or malformed requests in the closed vocabulary', async () => {
    const { post } = await start()
    expect(await post(request({ pair: 'lightning:BTC->ethereum:USDC' }))).toMatchObject({
      status: 400,
      body: { reason: 'unsupported_pair' },
    })
    expect(await post(request({ profile: { payment_hash: HASH } }))).toMatchObject({
      status: 400,
      body: { reason: 'unsupported_payload' },
    })
  })

  it('lets an operator halt and resume a solution, and no one else', async () => {
    const { admin, post } = await start()
    await post(request())
    expect((await admin('/v1/solutions', {}, 'wrong-token-0000000')).status).toBe(401)
    const halted = await admin(`/v1/solutions/${RFQ_ID}/halt`, { method: 'POST' })
    expect(await halted.json()).toMatchObject({ haltReason: 'halted by an operator', state: 'stuck' })
    expect(await (await admin('/v1/solutions?halted')).json()).toMatchObject([{ id: RFQ_ID }])
    const resumed = await admin(`/v1/solutions/${RFQ_ID}/resume`, { method: 'POST' })
    expect(await resumed.json()).toMatchObject({ haltReason: null, state: 'quoted' })
  })
})
