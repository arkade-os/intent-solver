import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { value } from '@arkade-os/solver/domain/value.js'
import {
  ArkadeRail,
  hash160Of,
  scriptNum,
  observationOf,
  type Coin,
  type Executor,
} from '@arkade-os/solver/infrastructure/rails/arkade/rail.js'
import { hashlock } from '@arkade-os/solver/domain/solution/link.js'
import { Solution } from '@arkade-os/solver/domain/solution/solution.js'
import { HASH, HOUR, SECRET, START, VHTLC } from './world.js'

describe('the executor template variables', () => {
  it('encodes ints the way Script pushes them', () => {
    expect([0, 1, 127, 128, 1000, 86_400, START].map(scriptNum)).toEqual([
      '',
      '01',
      '7f',
      '8000',
      'e803',
      '805101',
      '00d2496b',
    ])
  })

  it('locks the VHTLC to the HASH160 of the preimage whose SHA256 the link holds', () => {
    expect(hash160Of(HASH)).toBe(
      // ripemd160(sha256(0xaa * 32)), as OP_HASH160 computes it from the preimage
      'b3256e789b42b4e73b0954beb516ec7dfc032dd3',
    )
  })
})

const US = { pubkey: `03${'b2'.repeat(32)}`, program: 'b2'.repeat(32) }
const ALICE = { pubkey: `02${'a1'.repeat(32)}`, program: 'a1'.repeat(32) }

describe('the Arkade rail settles its VHTLCs through the executor', () => {
  const setup = async () => {
    const calls: [string, Record<string, string>][] = []
    const executor: Executor = {
      delegate: async (template, variables) => {
        calls.push([template, { ...variables }])
        return { id: `${template}-delegation`, address: `tark1${variables.refund_locktime}` }
      },
      seal: async (template, plaintext) => `sealed(${template},${plaintext})`,
    }
    const coins = new Map<string, Coin[]>()
    const payments: string[] = []
    const rail = new ArkadeRail(
      VHTLC,
      executor,
      { coins: async (address) => coins.get(address) ?? [] },
      {
        pay: async (address, paid) => {
          payments.push(`${paid.units} to ${address}`)
          return 'ark-tx'
        },
      },
    )
    const intent = 'i'
    const link = hashlock(HASH)
    const terms = async (id: string, direction: 'in' | 'out', payer: typeof US, payee: typeof US, deadline: number) => {
      const terms = { id: id, value: value('arkade', 'BTC', 50_000n), serves: intent, deadline, payer, payee }
      const leg =
        direction === 'in'
          ? { ...terms, direction: 'in' as const, collectWindow: 0 }
          : { ...terms, direction: 'out' as const }
      return { ...leg, contract: await rail.contract(leg, link) }
    }
    const solution = Solution.commit(
      {
        id: 's',
        strategy: 'test',
        intents: [intent],
        link,
        validUntil: START + HOUR,
        legs: [
          await terms('in', 'in', ALICE, US, START + 3 * HOUR),
          await terms('out', 'out', US, ALICE, START + 2 * HOUR),
          await terms('more', 'out', US, ALICE, START + 2 * HOUR + 1),
        ],
      },
      START,
    )
    return { rail, calls, coins, payments, solution, link }
  }

  it('registers the refund when it writes the contract, so the payer is paid back with nobody online', async () => {
    const { rail, calls, payments, solution } = await setup()
    const out = Solution.leg(solution, 'out')

    expect(calls[1]).toEqual([
      'refund',
      {
        sender: US.pubkey,
        receiver: ALICE.pubkey,
        refund_locktime: scriptNum(START + 2 * HOUR),
        unilateral_claim_delay: scriptNum(VHTLC.delays.claim),
        unilateral_refund_delay: scriptNum(VHTLC.delays.refund),
        unilateral_refund_without_receiver_delay: scriptNum(VHTLC.delays.refundWithoutReceiver),
        receiver_program: ALICE.program,
        sender_program: US.program,
        max_fee: '',
        preimage_hash: hash160Of(HASH),
      },
    ])
    expect(await rail.open(out, solution)).toBe('ark-tx')
    expect(payments).toEqual([`50000 to tark1${scriptNum(START + 2 * HOUR)}`])
    expect(await rail.reclaim(out)).toBe('refund-delegation')
  })

  it('claims what the client locked with the secret, sealed to the executor, and nothing of ours to sign', async () => {
    const { rail, calls, solution } = await setup()
    const known = Solution.record(solution, 'out', { state: 'released', secret: SECRET }, START)

    expect(await rail.collect(Solution.leg(known, 'in'), known)).toBe('claim-delegation')
    expect(calls.at(-1)).toEqual([
      'claim',
      expect.objectContaining({ sender: ALICE.pubkey, preimage: `sealed(claim,${SECRET})` }),
    ])
  })

  it('delivers an owed leg opened late: a later refund, and the payee claimed with the secret we hold', async () => {
    const { rail, calls, payments, solution, link } = await setup()
    const late = START + 5 * HOUR
    const observations = [
      ['in', { state: 'locked', units: 50_000n, deadline: START + 3 * HOUR }],
      ['out', { state: 'released', secret: SECRET }],
      ['in', { state: 'released' }],
    ] as const
    const paid = observations.reduce((s, [leg, seen]) => Solution.record(s, leg, seen, START), solution)
    const owed = Solution.begin(paid, 'more', 'open', late)
    const more = Solution.leg(owed, 'more')
    calls.length = 0
    const bound = Solution.bind(owed, more.id, await rail.contract(more, link))

    await rail.open(Solution.leg(bound, 'more'), bound)
    const locktime = scriptNum(late + 2 * HOUR + 1)
    expect(calls).toEqual([
      ['refund', expect.objectContaining({ refund_locktime: locktime })],
      ['claim', expect.objectContaining({ refund_locktime: locktime, preimage: `sealed(claim,${SECRET})` })],
    ])
    expect(payments).toEqual([`50000 to tark1${scriptNum(late + 2 * HOUR + 1)}`])
  })

  it('writes the parameters vhtlc.ark declares, in its order', async () => {
    const source = readFileSync(
      new URL('../../packages/solver/src/infrastructure/rails/arkade/vhtlc.ark', import.meta.url),
      'utf8',
    )
    const declared = /contract VHTLC\(([^)]*)\)/
      .exec(source)![1]!
      .split(',')
      .map((p) => p.trim().split(/\s+/)[1])
    const { solution } = await setup()
    expect(Object.keys(Solution.leg(solution, 'out').contract!.arguments)).toEqual(declared)
  })

  it('looks at the contract address, with no call to the executor', async () => {
    const { rail, calls, coins, solution } = await setup()
    const before = calls.length
    coins.set(`tark1${scriptNum(START + 3 * HOUR)}`, [{ units: 50_000n, since: START }])
    expect(await rail.observe(Solution.leg(solution, 'in'))).toEqual({
      state: 'locked',
      units: 50_000n,
      deadline: START + 3 * HOUR,
    })
    expect(calls).toHaveLength(before)
  })
})

describe('what the coins at a VHTLC say', () => {
  const contract = {
    definition: VHTLC.contract,
    arguments: {
      preimageHash: hash160Of(HASH),
      refundLocktime: scriptNum(START + 8 * HOUR),
      // 40 units of 512 seconds: the payer can exit and refund alone 20480 seconds after the coin could be on chain.
      unilateralRefundWithoutReceiverDelay: scriptNum(VHTLC.delays.refundWithoutReceiver),
      senderScript: ALICE.program,
      receiverScript: US.program,
    },
  }
  const spent = (witness: string[], outputs: string[], final = true): Coin => ({
    units: 50_000n,
    since: START,
    spend: { witness, outputs, final },
  })

  it('is absent with no coin, and locked until the earlier of the locktime and the unilateral refund', () => {
    expect(observationOf(contract, [], 'in')).toEqual({ state: 'absent' })
    const coins = [
      { units: 30_000n, since: START },
      { units: 20_000n, since: START + 2 * HOUR },
    ]
    expect(observationOf(contract, coins, 'in')).toEqual({ state: 'locked', units: 50_000n, deadline: START + 20_480 })
    expect(observationOf(contract, coins, 'out')).toEqual({ state: 'locked', units: 50_000n })
  })

  it('is released with the secret a claim shows, as soon as it shows it', () => {
    expect(observationOf(contract, [spent(['ab'.repeat(64), SECRET], [])], 'out')).toEqual({
      state: 'released',
      units: 50_000n,
      secret: SECRET,
    })
    expect(observationOf(contract, [spent([SECRET], [], false)], 'in')).toEqual({
      state: 'locked',
      units: 50_000n,
      deadline: START + 20_480,
      secret: SECRET,
    })
  })

  it('tells a refund from a claim by whom it pays, and guesses neither', () => {
    expect(observationOf(contract, [spent([], [`5120${ALICE.program}`])], 'in')).toEqual({ state: 'returned' })
    expect(observationOf(contract, [spent([], [`5120${US.program}`])], 'in')).toEqual({
      state: 'released',
      units: 50_000n,
    })
    expect(observationOf(contract, [spent([], [])], 'in')).toEqual({ state: 'unknown' })
    expect(observationOf(contract, [spent([], [`5120${ALICE.program}`, `5120${US.program}`])], 'in')).toEqual({
      state: 'unknown',
    })
  })
})
