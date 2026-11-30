import { describe, expect, it } from 'vitest'
import type { Intent } from '@arkade-os/solver/domain/intent.js'
import { Solver } from '@arkade-os/solver/application/solver.js'
import { value } from '@arkade-os/solver/domain/value.js'
import { hash160Of, scriptNum } from '@arkade-os/solver/infrastructure/rails/arkade/rail.js'
import { atomic, hashlock } from '@arkade-os/solver/domain/solution/link.js'
import { Solution } from '@arkade-os/solver/domain/solution/solution.js'
import { fee, type Price } from '@arkade-os/solver/application/strategies/quoting.js'
import { atomicTrade, hashlockSwap } from '@arkade-os/solver/application/strategies/swaps.js'
import { HASH, HOUR, MINUTE, SECRET, VHTLC, world } from './world.js'

/** One identity that every rail can read: a key and a program for a VHTLC, an address for EtherSwap. */
const party = (byte: string, key: '02' | '03') => ({
  pubkey: `${key}${byte.repeat(32)}`,
  program: byte.repeat(32),
  address: `0x${byte.repeat(20)}`,
})
// Alice's invoice, for a payout to her over Lightning, is for the hash she chose.
const ALICE = { ...party('a1', '02'), invoice: `lntb1${HASH}` }
const BOB = party('c3', '02')
const US = party('b2', '03')
const OURS = { arkade: US, bitcoin: US, ethereum: US, lightning: US }

const swapper = hashlockSwap({
  name: 'main',
  price: fee(50n),
  lockFor: 2 * HOUR,
  collectWindow: 90 * MINUTE,
  quoteFor: 15 * MINUTE,
  us: OURS,
})

const swap = (from: string, to: string, now: number): Intent => ({
  id: `${from}-to-${to}`,
  kind: 'swap',
  gives: [value(from, 'BTC', 100_000n)],
  wants: [value(to, 'BTC', 99_000n)],
  expiresAt: now + HOUR,
  details: { hash: HASH, from: ALICE, to: ALICE },
})

describe('exact out', () => {
  it('charges the least input that pays exactly what is wanted, and refuses past the cap', async () => {
    const w = world([swapper])
    const exactOut = (cap: bigint): Intent => ({
      ...swap('lightning', 'arkade', w.now()),
      gives: [value('lightning', 'BTC', cap)],
      wants: [value('arkade', 'BTC', 99_500n)],
      details: { hash: HASH, from: ALICE, to: ALICE, exactOut: true },
    })
    const solution = await w.quote(exactOut(200_000n))
    expect(solution.legs.map((leg) => leg.value.units)).toEqual([99_999n, 99_500n])
    expect(w.propose(exactOut(99_998n)).plans).toEqual([])
  })
})

describe('one solver, one decision, every pair of rails', () => {
  it('receives over Lightning onto Arkade', async () => {
    const w = world([swapper])
    const solution = await w.quote(swap('lightning', 'arkade', w.now()))

    expect(await w.advance(solution)).toEqual({ do: 'wait' })
    w.lightning.lock(solution, 'in', w.now() + 6 * HOUR)
    expect(await w.advance(solution)).toEqual({ do: 'open', leg: 'out' })
    expect(Solution.position(w.read(solution))).toBe('exposed')
    expect(Solution.exposure(w.read(solution))).toEqual([value('arkade', 'BTC', 99_500n)])
    expect(await w.advance(solution)).toEqual({ do: 'wait' })

    w.arkade.claim(solution, 'out', SECRET)
    expect(await w.advance(solution)).toEqual({ do: 'collect', leg: 'in' })
    await w.advance(solution)
    expect(Solution.position(w.read(solution))).toBe('settled')
    expect(Solution.exposure(w.read(solution))).toEqual([])
    expect([w.arkade.acts, w.lightning.acts]).toEqual([['open out'], ['collect in']])
  })

  it('sends from Arkade over Lightning, with the same strategy and no code of its own', async () => {
    const w = world([swapper])
    w.lightning.payeeSecret = SECRET
    const solution = await w.quote(swap('arkade', 'lightning', w.now()))

    w.arkade.lock(solution, 'in', w.now() + 6 * HOUR)
    expect(await w.advance(solution)).toEqual({ do: 'open', leg: 'out' })
    expect(await w.advance(solution)).toEqual({ do: 'collect', leg: 'in' })
    await w.advance(solution)
    expect(Solution.position(w.read(solution))).toBe('settled')
    expect([w.arkade.acts, w.lightning.acts]).toEqual([['collect in'], ['open out']])
  })

  it('pays nothing when there is too little time to be paid back, or too little locked', async () => {
    const w = world([swapper])
    const solution = await w.quote(swap('lightning', 'arkade', w.now()))
    w.lightning.lock(solution, 'in', w.now() + 6 * HOUR, 99_999n)
    expect(await w.advance(solution)).toEqual({ do: 'wait' })

    w.lightning.lock(solution, 'in', w.now() + 3 * HOUR)
    expect(await w.advance(solution)).toEqual({ do: 'close', reason: 'too_late' })
    expect(Solution.position(w.read(solution))).toBe('unwound')
    expect(w.arkade.acts).toEqual([])
  })

  it('takes its value back when nobody claims it', async () => {
    const w = world([swapper])
    const solution = await w.quote(swap('lightning', 'arkade', w.now()))
    w.lightning.lock(solution, 'in', w.now() + 6 * HOUR)
    await w.advance(solution)

    w.pass(2 * HOUR)
    expect(await w.advance(solution)).toEqual({ do: 'reclaim', leg: 'out' })
    await w.advance(solution)
    expect(Solution.position(w.read(solution))).toBe('unwound')
  })

  it('never sends an open twice, asks for a person when it never shows up, and only a person unsticks it', async () => {
    const w = world([swapper])
    const solution = await w.quote(swap('lightning', 'arkade', w.now()))
    w.lightning.lock(solution, 'in', w.now() + 6 * HOUR)

    w.arkade.failOpen = 'lost'
    await expect(w.advance(solution)).rejects.toThrow('rail down')
    w.arkade.failOpen = null
    expect(await w.advance(solution)).toEqual({ do: 'wait' })
    expect(w.arkade.acts).toEqual(['open out'])

    w.pass(2 * HOUR)
    const stray = { do: 'halt', reason: 'leg out was opened and never seen' }
    expect(await w.advance(solution)).toEqual(stray)
    expect(await w.advance(solution)).toEqual({ do: 'wait' })

    // Resuming alone changes nothing; the person who knows nothing left our wallet says so.
    await w.solver.change(solution.id, (s) => Solution.resume(s))
    expect(await w.advance(solution)).toEqual(stray)
    await w.solver.change(solution.id, (s) => Solution.resume(Solution.abort(s, 'out', w.now())))
    expect(await w.advance(solution)).toEqual({ do: 'close', reason: 'expired' })
    expect(w.arkade.acts).toEqual(['open out'])
  })

  it('finds an open whose answer was lost', async () => {
    const w = world([swapper])
    const solution = await w.quote(swap('lightning', 'arkade', w.now()))
    w.lightning.lock(solution, 'in', w.now() + 6 * HOUR)

    w.arkade.failOpen = 'landed'
    await expect(w.advance(solution)).rejects.toThrow('answer lost')
    w.arkade.claim(solution, 'out', SECRET)
    expect(await w.advance(solution)).toEqual({ do: 'collect', leg: 'in' })
    expect(w.arkade.acts).toEqual(['open out'])
  })

  it('pays once when two passes race', async () => {
    const w = world([swapper])
    const solution = await w.quote(swap('lightning', 'arkade', w.now()))
    w.lightning.lock(solution, 'in', w.now() + 6 * HOUR)

    const results = await Promise.allSettled([w.advance(solution), w.advance(solution)])
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(w.arkade.acts).toEqual(['open out'])
  })

  it('still collects once a lying rail has halted it, when the true secret shows up', async () => {
    const w = world([swapper])
    const solution = await w.quote(swap('lightning', 'arkade', w.now()))
    w.lightning.lock(solution, 'in', w.now() + 6 * HOUR)
    await w.advance(solution)

    w.arkade.held.set(`${solution.id}/out`, { state: 'released', secret: 'bb'.repeat(32) })
    expect(await w.advance(solution)).toEqual({ do: 'wait' })
    expect(w.read(solution).haltReason).toBe('leg out showed a secret that does not open the hash')
    w.arkade.claim(solution, 'out', SECRET)
    expect(await w.advance(solution)).toEqual({ do: 'collect', leg: 'in' })
    await w.advance(solution)
    expect(Solution.position(w.read(solution))).toBe('settled')
  })

  it('opens nothing on a rail it cannot see, and still takes what is ours on another', async () => {
    const w = world([swapper])
    const solution = await w.quote(swap('lightning', 'arkade', w.now()))
    w.lightning.lock(solution, 'in', w.now() + 6 * HOUR)

    w.arkade.blind = true
    expect(await w.advance(solution)).toEqual({ do: 'wait' })
    expect(w.arkade.acts).toEqual([])
    w.arkade.blind = false
    await w.advance(solution)

    w.arkade.claim(solution, 'out', SECRET)
    w.lightning.blind = true
    expect(await w.advance(solution)).toEqual({ do: 'collect', leg: 'in' })
    expect(w.faults.map(String)).toEqual(['Error: arkade unseen', 'Error: lightning unseen'])
  })

  it('writes nothing while nothing happens', async () => {
    const w = world([swapper])
    const solution = await w.quote(swap('lightning', 'arkade', w.now()))
    for (let i = 0; i < 3; i++) expect(await w.advance(solution)).toEqual({ do: 'wait' })
    expect(w.version(solution)).toBe(0)
  })
})

describe('a quote', () => {
  it('is the same solution however many times the same intent asks', async () => {
    const w = world([swapper])
    const intent = swap('lightning', 'arkade', w.now())
    const first = await w.quote(intent)
    expect(await w.quote({ ...intent })).toEqual(first)
    expect(await w.solver.quote({ ...intent, wants: [value('arkade', 'BTC', 1n)] })).toEqual({
      refused: 'quote_conflict',
    })
  })

  it('quotes an id fresh once its negotiation expired with nothing locked, and never once funded', async () => {
    const w = world([swapper])
    const intent = swap('lightning', 'arkade', w.now())
    await w.quote(intent)

    w.pass(15 * MINUTE)
    const fresh = await w.quote({ ...intent, expiresAt: w.now() + HOUR })
    expect([fresh.committedAt, Solution.position(w.read(fresh))]).toEqual([w.now(), 'waiting'])
    // Expired, then replaced: the new row keeps counting versions.
    expect(w.version(fresh)).toBe(2)

    // Funded in time but not looked at yet: the pass the quote runs sees it, so the id stays taken.
    w.lightning.lock(fresh, 'in', w.now() + 6 * HOUR)
    w.pass(15 * MINUTE)
    expect(await w.solver.quote({ ...intent, expiresAt: w.now() + HOUR })).toEqual({ refused: 'quote_conflict' })
  })

  it('locks a hash on a rail to one solution, until that one ends with nothing locked', async () => {
    const w = world([swapper])
    const first = await w.quote(swap('lightning', 'arkade', w.now()))
    const again = { ...swap('lightning', 'arkade', w.now()), id: 'again' }
    expect(await w.solver.quote(again)).toEqual({ refused: 'quote_conflict' })

    w.pass(15 * MINUTE)
    expect(await w.advance(first)).toEqual({ do: 'close', reason: 'expired' })
    expect((await w.quote(again)).id).toBe('again')
  })

  it('never outlives the intent it answers', async () => {
    const w = world([swapper])
    const solution = await w.quote({ ...swap('lightning', 'arkade', w.now()), expiresAt: w.now() + MINUTE })
    expect(solution.validUntil).toBe(w.now() + MINUTE)
  })

  it('fails loudly when the store fails, rather than calling it a conflict', async () => {
    const w = world([swapper])
    const rails = new Map([w.lightning, w.arkade].map((rail) => [rail.id, rail]))
    const broken = {
      add: async () => {
        throw new Error('disk full')
      },
      load: async () => null,
      save: async () => 0,
      live: async () => [],
    }
    const solver = new Solver([swapper], rails, broken, w.now, () => {})
    await expect(solver.quote(swap('lightning', 'arkade', w.now()))).rejects.toThrow('disk full')
  })

  it('refuses a payout it cannot bind to the hash, and keeps nothing of it', async () => {
    const w = world([swapper])
    const elsewhere = { ...swap('arkade', 'lightning', w.now()) }
    const intent = { ...elsewhere, details: { hash: HASH, from: ALICE, to: { invoice: `lntb1${'cc'.repeat(32)}` } } }
    expect(await w.solver.quote(intent)).toEqual({ refused: 'unsupported_payload' })
    await expect(w.solver.advance(intent.id)).rejects.toThrow('no solution')
  })
})

// 1 ETH is 0.03 BTC to us when we buy it, 0.031 when we sell it.
const WEI = 10n ** 18n
const desk: Price = (gives, asset) => {
  if (gives.asset === 'ETH' && asset === 'BTC') return (gives.units * 3_000_000n) / WEI
  if (gives.asset === 'BTC' && asset === 'ETH') return (gives.units * WEI) / 3_100_000n
  return null
}
const crossChain = hashlockSwap({
  name: 'desk',
  price: desk,
  lockFor: 2 * HOUR,
  collectWindow: HOUR,
  quoteFor: 5 * MINUTE,
  us: OURS,
})
const trade = (gives: [string, string, bigint], wants: [string, string, bigint], now: number): Intent => ({
  id: `${gives[0]}-to-${wants[0]}`,
  kind: 'swap',
  gives: [value(...gives)],
  wants: [value(...wants)],
  expiresAt: now + HOUR,
  details: { hash: HASH, from: ALICE, to: ALICE },
})
// The client locks with the deadline its contract was written with.
const fund = (solution: Solution) => Solution.leg(solution, 'in').plannedDeadline!

describe('one secret across chains: SHA256 on Ethereum, HASH160 in a VHTLC', () => {
  it('swaps ETH for BTC on Arkade, the payout a VHTLC the executor settles', async () => {
    const w = world([crossChain])
    const solution = await w.quote(trade(['ethereum', 'ETH', WEI], ['arkade', 'BTC', 2_990_000n], w.now()))

    expect(Solution.leg(solution, 'in').contract).toEqual({
      definition: `0x${'e7'.repeat(20)}`,
      arguments: {
        preimageHash: `0x${HASH}`,
        amount: WEI.toString(),
        claimAddress: US.address,
        refundAddress: ALICE.address,
        timelock: '900',
      },
    })
    expect(Solution.leg(solution, 'out').contract).toEqual({
      definition: VHTLC.contract,
      arguments: expect.objectContaining({
        sender: US.pubkey,
        receiver: ALICE.pubkey,
        preimageHash: hash160Of(HASH),
        refundLocktime: scriptNum(w.now() + 2 * HOUR),
        receiverScript: ALICE.program,
        senderScript: US.program,
      }),
    })

    w.ethereum.lock(solution, 'in', fund(solution))
    expect(await w.advance(solution)).toEqual({ do: 'open', leg: 'out' })
    // Alice claims the VHTLC with the preimage; the same preimage opens her EtherSwap lock for us.
    w.arkade.claim(solution, 'out', SECRET)
    expect(await w.advance(solution)).toEqual({ do: 'collect', leg: 'in' })
    await w.advance(solution)
    expect(Solution.position(w.read(solution))).toBe('settled')
  })

  it('swaps BTC on Arkade for ETH: the client funds a VHTLC whose refund is hers with nobody online', async () => {
    const w = world([crossChain])
    const solution = await w.quote(trade(['arkade', 'BTC', 3_100_000n], ['ethereum', 'ETH', WEI / 2n], w.now()))
    expect(solution.legs.map((leg) => leg.contract?.arguments.sender ?? leg.contract?.arguments.refundAddress)).toEqual(
      [ALICE.pubkey, US.address],
    )
    expect(Solution.leg(solution, 'out').value.units).toBe(WEI)

    w.arkade.lock(solution, 'in', fund(solution))
    expect(await w.advance(solution)).toEqual({ do: 'open', leg: 'out' })
    w.ethereum.claim(solution, 'out', SECRET)
    expect(await w.advance(solution)).toEqual({ do: 'collect', leg: 'in' })
    await w.advance(solution)
    expect(Solution.position(w.read(solution))).toBe('settled')
  })

  it('swaps ETH for BTC on L1, in the same VHTLC artifact', async () => {
    const w = world([crossChain])
    const solution = await w.quote(trade(['ethereum', 'ETH', WEI], ['bitcoin', 'BTC', 2_990_000n], w.now()))
    expect(Solution.leg(solution, 'out').contract?.definition).toBe(VHTLC.contract)

    w.ethereum.lock(solution, 'in', fund(solution))
    expect(await w.advance(solution)).toEqual({ do: 'open', leg: 'out' })
    w.pass(2 * HOUR)
    // Nobody claimed: the executor's onchain refund template has it back to us.
    expect(await w.advance(solution)).toEqual({ do: 'reclaim', leg: 'out' })
    await w.advance(solution)
    expect(Solution.position(w.read(solution))).toBe('unwound')
  })

  it('quotes nothing for a pair the desk does not price, or a party a rail cannot lock to', async () => {
    const w = world([crossChain])
    const unpriced = trade(['ethereum', 'ETH', WEI], ['arkade', 'USDT', 1n], w.now())
    expect(await w.solver.quote(unpriced)).toEqual({ refused: 'unsupported_pair' })
    const anonymous = { ...trade(['ethereum', 'ETH', WEI], ['arkade', 'BTC', 1n], w.now()), details: { hash: HASH } }
    expect(await w.solver.quote(anonymous)).toEqual({ refused: 'unsupported_payload' })
  })
})

describe('what a swap of two legs cannot say', () => {
  it('trades two assets on one rail in one transaction', async () => {
    const trader = atomicTrade({ name: 'desk', quoteFor: 5 * MINUTE, price: (gives) => gives.units * 600n })
    const w = world([trader])
    const solution = await w.quote({
      id: 'sell-btc',
      kind: 'trade',
      gives: [value('arkade', 'BTC', 100_000n)],
      wants: [value('arkade', 'USDT', 59_000_000n)],
      expiresAt: w.now() + HOUR,
      details: null,
    })

    w.arkade.lock(solution, 'in')
    expect(await w.advance(solution)).toEqual({ do: 'open', leg: 'out' })
    expect(Solution.refusal(w.read(solution), 'in', 'collect', w.now())).toBe('one_transaction')
    await w.advance(solution)
    expect(Solution.position(w.read(solution))).toBe('settled')
    expect(w.arkade.acts).toEqual(['open out'])
  })

  it('solves two intents with one solution: a payment between two of our clients never touches Lightning', async () => {
    const w = world()
    const [pay, receive] = ['alice-pays-invoice', 'bob-receives']
    const solution = await w.commit({
      id: 'coupled',
      strategy: 'matcher',
      intents: [pay, receive],
      link: hashlock(HASH),
      validUntil: w.now() + 15 * MINUTE,
      legs: [
        {
          id: 'from-alice',
          direction: 'in',
          value: value('arkade', 'BTC', 100_000n),
          serves: pay,
          deadline: w.now() + 6 * HOUR,
          collectWindow: 10 * MINUTE,
          payer: ALICE,
          payee: US,
        },
        {
          id: 'to-bob',
          direction: 'out',
          value: value('arkade', 'BTC', 99_500n),
          serves: receive,
          deadline: w.now() + 2 * HOUR,
          payer: US,
          payee: BOB,
        },
      ],
    })

    // Both intents are this solution's: no other plan may serve Bob's while it runs.
    const bobAlone = {
      id: 'bob-alone',
      strategy: 'matcher',
      intents: [receive],
      link: atomic,
      validUntil: w.now() + 15 * MINUTE,
      legs: [
        {
          id: 'in',
          direction: 'in',
          value: value('arkade', 'BTC', 1n),
          serves: receive,
          deadline: null,
          collectWindow: 0,
        },
        { id: 'out', direction: 'out', value: value('arkade', 'BTC', 1n), serves: receive, deadline: null },
      ],
    } as const
    await expect(w.commit(bobAlone)).rejects.toThrow('is taken')

    w.arkade.lock(solution, 'from-alice', w.now() + 6 * HOUR)
    expect(await w.advance(solution)).toEqual({ do: 'open', leg: 'to-bob' })
    w.arkade.claim(solution, 'to-bob', SECRET)
    expect(await w.advance(solution)).toEqual({ do: 'collect', leg: 'from-alice' })
    await w.advance(solution)
    expect(Solution.position(w.read(solution))).toBe('settled')
    expect(w.lightning.acts).toEqual([])
  })

  it('pays out on two rails for one deposit, the second leg too once the first is claimed, however late', async () => {
    const w = world()
    const intent = 'split'
    const out = (id: string, rail: string) => ({
      id: id,
      direction: 'out' as const,
      value: value(rail, 'BTC', 49_000n),
      serves: intent,
      deadline: w.now() + 2 * HOUR,
      payer: US,
      payee: ALICE,
    })
    const solution = await w.commit({
      id: 'split',
      strategy: 'splitter',
      intents: [intent],
      link: hashlock(HASH),
      validUntil: w.now() + 15 * MINUTE,
      legs: [
        {
          id: 'in',
          direction: 'in',
          value: value('arkade', 'BTC', 100_000n),
          serves: intent,
          deadline: w.now() + 6 * HOUR,
          collectWindow: HOUR,
          payer: ALICE,
          payee: US,
        },
        out('to-invoice', 'lightning'),
        out('to-vault', 'arkade'),
      ],
    })

    w.lightning.payeeSecret = SECRET
    w.arkade.lock(solution, 'in', w.now() + 6 * HOUR)
    expect(await w.advance(solution)).toEqual({ do: 'open', leg: 'to-invoice' })
    expect(await w.advance(solution)).toEqual({ do: 'collect', leg: 'in' })
    // Past the quote and past its own deadline; we are paid, so it is owed, refundable two hours from now.
    w.pass(3 * HOUR)
    expect(await w.advance(solution)).toEqual({ do: 'open', leg: 'to-vault' })
    const vault = Solution.leg(w.read(solution), 'to-vault')
    expect(vault.contract?.arguments.refundLocktime).toBe(scriptNum(w.now() + 2 * HOUR))
    w.arkade.claim(solution, 'to-vault', SECRET)
    await w.advance(solution)
    expect(Solution.position(w.read(solution))).toBe('settled')
  })

  it('lets several strategies answer one intent, the first in line quoting', async () => {
    const dear = hashlockSwap({
      name: 'dear',
      price: fee(90n),
      lockFor: 2 * HOUR,
      collectWindow: HOUR,
      quoteFor: 15 * MINUTE,
      us: OURS,
    })
    const greedy = hashlockSwap({ name: 'greedy', price: fee(500n), lockFor: HOUR, collectWindow: HOUR, quoteFor: 60 })
    const trader = atomicTrade({ name: 'desk', quoteFor: 60, price: () => 1n })
    const broken = {
      name: 'broken',
      propose: () => {
        throw new Error('a bug in one strategy')
      },
    }
    const w = world([broken, swapper, dear, greedy, trader])
    const intent = swap('lightning', 'arkade', w.now())

    const { plans, faults } = w.propose(intent)
    expect(plans.map((plan) => [plan.strategy, plan.legs[1]!.value.units])).toEqual([
      ['main', 99_500n],
      ['dear', 99_100n],
    ])
    expect(faults.map(String)).toEqual(['Error: a bug in one strategy'])
    expect(Solution.leg(w.read(await w.quote(intent)), 'out').value.units).toBe(99_500n)
  })
})
