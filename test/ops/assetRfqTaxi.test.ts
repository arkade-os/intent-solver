/**
 * The Taxi quote reader behind the receive-carrier port, with the Taxi's own
 * covenant verification stubbed: what is under test is what the reader checks
 * around it, and which coins it offers.
 */
import { describe, expect, it, vi } from 'vitest'
import { MultisigTapscript, VtxoScript } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { verifyReceiveQuote } from '@arkade-taxi/client'
import {
  carrierCoins,
  createTaxiReceiveCarrierReader,
  taxiClientCache,
} from '@arkade-os/solver-app/ops/assetRfqTaxi.js'
import { carrierTaxiFor } from '@arkade-os/solver-app/ops/assetRfqTaxiAdapter.js'

vi.mock('@arkade-taxi/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arkade-taxi/client')>()),
  verifyReceiveQuote: vi.fn((args: { quote: Record<string, unknown> }) => ({
    quote: args.quote,
    script: { pkScript: hex.decode(MAKER_SCRIPT) },
    descriptor: {
      quoteId: args.quote.quoteId,
      senderKey: MAKER_KEY,
      assetId: ASSET,
      physicalSats: 330n,
      loanSats: 329n,
      receiptSats: 1n,
      serviceFareSats: 0n,
      expiresAt: 1_600,
    },
  })),
}))

const MAKER_SCRIPT = `5120${'cc'.repeat(32)}`
const MAKER_KEY = 'ab'.repeat(32)
const ASSET = `${'aa'.repeat(32)}0000`
const OPERATOR = 'dd'.repeat(32)
const solverKey = hex.decode('11'.repeat(32))
const serverKey = hex.decode('22'.repeat(32))
const tree = new VtxoScript([MultisigTapscript.encode({ pubkeys: [solverKey, serverKey] }).script])

const coin = (seed: number, over: Record<string, unknown> = {}) => ({
  txid: seed.toString(16).padStart(64, '0'),
  vout: 0,
  value: 5_000,
  expiresAtHeight: 2_000,
  tapTree: tree.encode(),
  forfeitTapLeafScript: tree.leaves[0]!,
  script: hex.encode(tree.pkScript),
  ...over,
})

const reader = (
  coins: ReturnType<typeof coin>[] | (() => Promise<ReturnType<typeof coin>[]>),
  reserved: string[] = [],
  live: () => Uint8Array = () => serverKey,
  assetRules: unknown[] = [],
  budgets: (string | undefined)[] = [],
  tipAt: (quoteServed: boolean) => number = () => 1_000,
  read = { served: false },
) =>
  createTaxiReceiveCarrierReader({
    clientFor: (_url, budget) => {
      budgets.push(budget)
      return {
        info: async () => ({ operatorKey: OPERATOR, assetRules }) as never,
        getReceiveQuote: async (quoteId: string) => {
          read.served = true
          return {
            quoteId,
            state: 'quoted',
            inputExpiryFloor: { kind: 'height', value: '1500' },
            receiverFare: { currency: 'sats', units: '100' },
          } as never
        },
        submitFill: vi.fn(),
      }
    },
    trust: {
      dustSats: 330n,
      vtxoMinAmount: 330n,
      hrp: 'tark',
      locktimeDomain: 'height',
      inputExpiryMargin: 10n,
    },
    maxServiceFareSats: 1_000n,
    coins: typeof coins === 'function' ? coins : async () => coins,
    reserved: () => new Set(reserved),
    solverKeys: [hex.encode(solverKey)],
    serverKey: live,
    quoteValiditySeconds: 30,
    tipHeight: async () => tipAt(read.served),
  })

const request = (over: Record<string, unknown> = {}) => ({
  quoteId: 'q-1',
  makerPkScript: MAKER_SCRIPT,
  makerPublicKey: MAKER_KEY,
  assetId: ASSET,
  now: 1_000,
  admission: true,
  ...over,
})

describe('the coins a carrier fill is offered', () => {
  it("are the wallet's lock-aware spendable read, so a coin a registered intent holds is never offered", async () => {
    const held = coin(2)
    const wallet = {
      // The SDK drops an outpoint a registered intent holds; a raw contract read does not.
      // Unscripted, so the assertion below tests derivation rather than the fixture's own field.
      getSpendableVtxos: vi.fn(async () => [{ ...coin(1), script: undefined }]),
      getContractManager: () => {
        throw new Error('the raw contract read returns intent-locked coins')
      },
    }
    const offered = await carrierCoins(wallet as never)
    expect(wallet.getSpendableVtxos).toHaveBeenCalledWith({ withRecoverable: false, genericallySpendableOnly: true })
    expect(offered.map(({ txid }) => txid)).toEqual([coin(1).txid])
    expect(offered.map(({ txid }) => txid)).not.toContain(held.txid)
    expect(offered[0]!.script).toBe(hex.encode(tree.pkScript))
  })
})

describe('the client a carrier host is reached through', () => {
  const policy = { isMainnet: false, allowPrivate: true }
  const named = 'https://payee-taxi.example'
  const row = { id: 'row', carrierTerms: { mode: 'recycle_receiver', taxiUrl: named, taxiKey: OPERATOR } }

  it('is one per host across the funded read and the POST, with admission kept apart', () => {
    const clientFor = taxiClientCache({ policy })
    const funded = clientFor(named, 'fill')
    expect(carrierTaxiFor({ policy, clientFor })(row as never).fills).toBe(funded)
    expect(clientFor(named, 'quote')).not.toBe(funded)
  })

  it('is asked for by the reader on the POST budget when funded, and on the quote budget on admission', async () => {
    const budgets: (string | undefined)[] = []
    const read = reader([coin(1)], [], undefined, [], budgets)
    await read.available(request({ admission: false }))
    await read.available(request({ admission: true }))
    expect(budgets).toEqual(['fill', 'quote'])
  })
})

describe('the Taxi quote reader', () => {
  it("counts only unreserved coins that clear the quote's input expiry floor", async () => {
    const coins = [
      coin(1, { assets: [{ assetId: ASSET, amount: 7n }] }),
      coin(2),
      coin(3, { expiresAtHeight: 1_499 }),
      coin(4, { expiresAtHeight: undefined, expiresAt: new Date(2_000_000 * 1000) }),
    ]
    const reserved: string[] = []
    let started!: () => void
    const readStarted = new Promise<void>((resolve) => (started = resolve))
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const pending = reader(async () => {
      started()
      await held
      return coins
    }, reserved).available(request())
    await readStarted
    // Reserved mid-read: only a snapshot taken after the wallet answers sees it.
    reserved.push(`${coin(2).txid}:0`)
    release()
    const { inventory, verified } = await pending
    expect(inventory.get(ASSET)).toBe(7n)
    expect(inventory.get(null)).toBe(5_000n - 330n)
    // Answered beside it, so the caller can refuse terms that moved since pricing.
    expect(verified).toMatchObject({ quoteId: 'q-1', expiresAt: 1_600, inputExpiryFloor: { kind: 'height' } })
  })

  it('counts no coin the fill cannot sign, such as one under a rotated-out signer', async () => {
    const old = new VtxoScript([MultisigTapscript.encode({ pubkeys: [solverKey, hex.decode('33'.repeat(32))] }).script])
    const stale = coin(5, {
      assets: [{ assetId: ASSET, amount: 9n }],
      tapTree: old.encode(),
      forfeitTapLeafScript: old.leaves[0]!,
      script: hex.encode(old.pkScript),
    })
    const { inventory } = await reader([coin(1), stale]).available(request())
    expect(inventory.get(ASSET)).toBeUndefined()
    expect(inventory.get(null)).toBe(5_000n)
  })

  it('answers the quote from the verified covenant, carrying its floor', async () => {
    expect(await reader([]).resolve(request())).toMatchObject({
      quoteId: 'q-1',
      makerPkScript: MAKER_SCRIPT,
      taxiKey: OPERATOR,
      loanSats: 329n,
      inputExpiryFloor: { kind: 'height', value: 1_500n },
    })
  })

  it('asks for a wall-clock recovery minimum on a height-typed deployment', async () => {
    await reader([]).resolve(request())
    const expectations = vi.mocked(verifyReceiveQuote).mock.lastCall?.[0].expect
    expect(expectations?.minRecoveryLocktime).toEqual({ kind: 'time', value: 1n })
  })

  it('anchors the input expiry floor on the tip plus margin, and adds the slack only at admission', async () => {
    const floor = async (admission: boolean) => {
      await reader([]).resolve(request({ admission }))
      return vi.mocked(verifyReceiveQuote).mock.lastCall?.[0].expect.minInputExpiryFloor
    }
    expect(await floor(true)).toEqual({ kind: 'height', value: 1_018n })
    expect(await floor(false)).toEqual({ kind: 'height', value: 1_010n })
  })

  it('anchors the floor on the tip after the Taxi answers, so a block mined meanwhile raises it', async () => {
    await reader(
      [],
      [],
      () => serverKey,
      [],
      [],
      (served) => (served ? 1_001 : 1_000),
    ).resolve(request({ admission: false }))
    const expectations = vi.mocked(verifyReceiveQuote).mock.lastCall?.[0].expect
    expect(expectations?.minInputExpiryFloor).toEqual({ kind: 'height', value: 1_011n })
  })

  it('verifies against the wallet key of the moment, not the one captured when it was built', async () => {
    const rotated = hex.decode('44'.repeat(32))
    let live = serverKey
    const subject = reader([], [], () => live)
    live = rotated
    await subject.resolve(request())
    expect(vi.mocked(verifyReceiveQuote).mock.lastCall?.[0].trustedServerKey).toEqual(rotated)
  })

  it('refuses an inventory read when the key rotates after the quote was verified under it', async () => {
    const live = vi.fn(() => hex.decode('44'.repeat(32))).mockReturnValueOnce(serverKey)
    await expect(reader([coin(1)], [], live).available(request())).rejects.toThrow('server key rotated')
    expect(vi.mocked(verifyReceiveQuote).mock.lastCall?.[0].trustedServerKey).toEqual(serverKey)
  })

  it('skips a proportional fare outside the verifier basis-point range, so a valid fare behind it wins', async () => {
    const proportional = (bps: number) => ({
      id: `prop${bps}`,
      currency: 'sats',
      pricing: { kind: 'proportional', bps, minUnits: '100', maxUnits: null },
    })
    const flat = { id: 'flat', currency: 'sats', pricing: { kind: 'flat', units: '100' } }
    for (const bad of [proportional(-5), proportional(10_001)]) {
      const rules = [{ assetId: '*', fares: [bad, flat] }]
      await reader([], [], () => serverKey, rules).resolve(request({ receiverPaid: true }))
      expect(vi.mocked(verifyReceiveQuote).mock.lastCall?.[0].expect.fareId).toBe('flat')
    }
    // The floor is what makes both price at 100: the range is the only thing that separates them.
    const inRange = [{ assetId: '*', fares: [proportional(1), flat] }]
    await reader([], [], () => serverKey, inRange).resolve(request({ receiverPaid: true }))
    expect(vi.mocked(verifyReceiveQuote).mock.lastCall?.[0].expect.fareId).toBe('prop1')
  })

  it.each([
    [
      'a Taxi key the request did not name',
      { taxi: { url: 'https://taxi.example', operatorKey: 'ee'.repeat(32) } },
      'operator key differs from the one the request named',
    ],
    [
      'a payout script that is not the verified covenant',
      { makerPkScript: `5120${'ef'.repeat(32)}` },
      "is not the verified quote's receive covenant",
    ],
    ['a maker key that is not x-only', { makerPublicKey: `02${MAKER_KEY}` }, 'is not an x-only public key'],
  ])('refuses %s', async (_why, over, refusal) => {
    await expect(reader([]).resolve(request(over))).rejects.toThrow(refusal)
  })

  it('answers a request naming the same Taxi under the operator key it serves', async () => {
    const taxi = { url: 'https://taxi.example', operatorKey: OPERATOR }
    expect(await reader([]).resolve(request({ taxi }))).toMatchObject({ quoteId: 'q-1', taxiKey: OPERATOR })
  })
})
