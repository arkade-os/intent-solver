import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getChainBalance } from 'lightning'
import type { Intent } from '../src/domain/intent.js'
import type { LegId } from '../src/domain/solution/leg.js'
import { value } from '../src/domain/value.js'
import type { Party } from '../src/domain/solution/leg.js'
import { Solution } from '../src/domain/solution/solution.js'
import { fee } from '../src/application/strategies/quoting.js'
import { hashlockSwap } from '../src/application/strategies/swaps.js'
import {
  arkadeBalance,
  arkSend,
  chainBalance,
  clientClaim,
  clientRefund,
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
  solverWith,
  type SolverSide,
} from './support.js'

const IN = 'in'
const OUT = 'out'
const HOUR = 3600

let side: SolverSide

beforeAll(async () => {
  side = await openSolver(1_000_000n)
})
afterAll(() => side?.wallet.dispose?.())

// Long enough for a Lightning payout: the client's invoice asks 80 blocks, at the 60 s a regtest block is taken for.
const swapper = (lockFor = 2 * HOUR, collectWindow = 600) =>
  hashlockSwap({ name: 'swap', price: fee(100n), lockFor, collectWindow, quoteFor: 600, us: side.us })

const intent = (from: string, to: string, units: bigint, details: { hash: string; from?: Party; to?: Party }) =>
  ({
    id: `${from}-${to}-${details.hash.slice(0, 8)}`,
    kind: 'swap',
    gives: [value(from, 'BTC', units)],
    wants: [value(to, 'BTC', (units * 98n) / 100n)],
    expiresAt: now() + HOUR,
    details,
  }) satisfies Intent

const quoted = async (solver: ReturnType<typeof solverWith>['solver'], swap: Intent) => {
  const solution = await solver.quote(swap)
  if ('refused' in solution) throw new Error(`refused: ${solution.refused}`)
  return solution
}

const contract = (solution: Solution, leg: LegId) => Solution.leg(solution, leg).contract!

describe('one solver, real rails, local regtest', () => {
  it('receives over Lightning onto Arkade', async () => {
    const { solver, drive, faults } = solverWith(side, [swapper()])
    const { secret, hash } = newSecret()
    const client = keyParty()
    const solution = await quoted(solver, intent('lightning', 'arkade', 50_000n, { hash, to: client }))
    const paying = payInBackground(contract(solution, IN).arguments.invoice!)

    const opened = await drive(solution.id, (s) => Solution.leg(s, OUT).state === 'locked')
    expect(Solution.position(opened)).toBe('exposed')
    // The client takes its payout through the executor, revealing the secret in the virtual transaction.
    log('client claim', await clientClaim(ids.template_claim!, contract(opened, OUT), secret))

    const settled = await drive(solution.id, (s) => Solution.isDone(s))
    expect(Solution.position(settled)).toBe('settled')
    expect(await paying).toMatch(/SUCCEEDED/)
    expect(await arkadeBalance(client.program!)).toBe(49_500n)
    expect(faults).toEqual([])
  })

  it('sends from Arkade over Lightning', async () => {
    const { solver, drive, faults } = solverWith(side, [swapper()])
    const { secret, hash } = newSecret()
    const client = keyParty()
    const { payment_request: invoice } = JSON.parse(
      lncli('ir-lnd', 'addinvoice', '--amt', '49500', '--preimage', secret),
    ) as { payment_request: string }
    const solution = await quoted(
      solver,
      intent('arkade', 'lightning', 50_000n, { hash, from: client, to: { invoice } }),
    )
    const before = await arkadeBalance(side.us.arkade!.program!)
    log('client funds', arkSend(contract(solution, IN).address!, 50_000n))

    const settled = await drive(solution.id, (s) => Solution.isDone(s))
    expect(Solution.position(settled)).toBe('settled')
    expect(JSON.parse(lncli('ir-lnd', 'lookupinvoice', hash)).state).toBe('SETTLED')
    expect((await arkadeBalance(side.us.arkade!.program!)) - before).toBe(50_000n)
    expect(faults).toEqual([])
  })

  it('collects an Arkade in leg whose refunds the client registered before funding', async () => {
    const { solver, drive, faults } = solverWith(side, [swapper()])
    const { secret, hash } = newSecret()
    const client = keyParty()
    const { payment_request: invoice } = JSON.parse(
      lncli('ir-lnd', 'addinvoice', '--amt', '49500', '--preimage', secret),
    ) as { payment_request: string }
    const solution = await quoted(
      solver,
      intent('arkade', 'lightning', 50_000n, { hash, from: client, to: { invoice } }),
    )
    const before = await arkadeBalance(side.us.arkade!.program!)
    // Older than the claim we register once paid, both derive the address our claim does.
    for (const template of [ids.template_refund!, ids.template_refund_batch!]) {
      const refund = await clientRefund(template, contract(solution, IN))
      expect(refund.address).toBe(contract(solution, IN).address)
      log('client refund', refund)
    }
    log('client funds', arkSend(contract(solution, IN).address!, 50_000n))

    const settled = await drive(solution.id, (s) => Solution.isDone(s))
    expect(Solution.position(settled)).toBe('settled')
    expect(JSON.parse(lncli('ir-lnd', 'lookupinvoice', hash)).state).toBe('SETTLED')
    expect((await arkadeBalance(side.us.arkade!.program!)) - before).toBe(50_000n)
    expect(faults).toEqual([])
  })

  it('receives on bitcoin L1 onto Arkade', async () => {
    const { solver, drive, faults } = solverWith(side, [swapper()])
    const { secret, hash } = newSecret()
    const [from, to] = [keyParty(), keyParty()]
    const solution = await quoted(solver, intent('bitcoin', 'arkade', 100_000n, { hash, from, to }))
    const before = await chainBalance(side.l1)
    faucet(contract(solution, IN).address!, 100_000n)

    const opened = await drive(solution.id, (s) => Solution.leg(s, OUT).state === 'locked', { blocks: 1 })
    log('client claim', await clientClaim(ids.template_claim!, contract(opened, OUT), secret))

    const settled = await drive(solution.id, (s) => Solution.isDone(s), { blocks: 1 })
    expect(Solution.position(settled)).toBe('settled')
    expect(await arkadeBalance(to.program!)).toBe(99_000n)
    const gained = (await chainBalance(side.l1)) - before
    expect(gained).toBeGreaterThanOrEqual(99_000n)
    expect(gained).toBeLessThanOrEqual(100_000n)
    expect(faults).toEqual([])
  })

  it('sends from Arkade to bitcoin L1', async () => {
    const { solver, drive, faults } = solverWith(side, [swapper()])
    const { secret, hash } = newSecret()
    const [from, to] = [keyParty(), keyParty()]
    const solution = await quoted(solver, intent('arkade', 'bitcoin', 100_000n, { hash, from, to }))
    const before = await arkadeBalance(side.us.arkade!.program!)
    log('client funds', arkSend(contract(solution, IN).address!, 100_000n))

    const opened = await drive(solution.id, (s) => Solution.leg(s, OUT).state === 'locked', { blocks: 1 })
    log('client claim', await clientClaim(ids.template_claim_onchain!, contract(opened, OUT), secret))

    const settled = await drive(solution.id, (s) => Solution.isDone(s), { blocks: 1 })
    expect(Solution.position(settled)).toBe('settled')
    const paid = await chainBalance(p2tr(to.program!))
    expect(paid).toBeGreaterThanOrEqual(98_000n)
    expect(paid).toBeLessThanOrEqual(99_000n)
    expect((await arkadeBalance(side.us.arkade!.program!)) - before).toBe(100_000n)
    expect(faults).toEqual([])
  })

  it('unwinds Arkade to bitcoin L1 when nobody claims: both refunds by the executor', async () => {
    const { solver, drive, faults } = solverWith(side, [swapper(120, 60)])
    const { hash } = newSecret()
    const [from, to] = [keyParty(), keyParty()]
    const solution = await quoted(solver, intent('arkade', 'bitcoin', 100_000n, { hash, from, to }))
    const lndBefore = (await getChainBalance({ lnd: side.lnd })).chain_balance
    log('client funds', arkSend(contract(solution, IN).address!, 100_000n))

    const opened = await drive(solution.id, (s) => Solution.leg(s, OUT).state === 'locked', { blocks: 1 })
    const due = Solution.leg(opened, IN).deadline!
    log(`waiting until past the client's refund locktime ${due}`)
    while (now() <= due) await sleep(2_000)
    // Absolute locktimes are checked against median time past, which trails an idle regtest clock.
    mine(11)

    const unwound = await drive(solution.id, (s) => Solution.isDone(s), { blocks: 1, timeout: 300_000, every: 5_000 })
    expect(Solution.position(unwound)).toBe('unwound')
    expect(await arkadeBalance(from.program!)).toBe(100_000n)
    log('lnd chain balance', lndBefore, '->', (await getChainBalance({ lnd: side.lnd })).chain_balance)
    expect(faults).toEqual([])
  })
})
