import { ConditionWitness, setArkPsbtField, Transaction, type VirtualCoin } from '@arkade-os/sdk'
import type { AuthenticatedLnd } from 'lightning'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { value } from '@arkade-os/solver/domain/value.js'
import { vtxoCoins } from '@arkade-os/solver/infrastructure/rails/arkade/sdk.js'
import { esploraCoins, EsploraWatcher, type EsploraTx } from '@arkade-os/solver/infrastructure/rails/bitcoin.js'
import { HttpExecutor, seal } from '@arkade-os/solver/infrastructure/rails/arkade/executor.js'
import { holdObservation, LightningRail, paymentObservation } from '@arkade-os/solver/infrastructure/rails/lightning.js'
import { hashlock } from '@arkade-os/solver/domain/solution/link.js'
import { HASH, SECRET, START } from './world.js'

// arkade-os/executor `pkg/template/ecies/testdata/vector.json`, sealed with ephemeral key 0x33.. and nonce 0x44..
const VECTOR = {
  pubkey: '031b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f',
  plaintext: '22'.repeat(32),
  ciphertext:
    '023c72addb4fdf09af94f0c94d7fe92a386a7e70cf8a1d85916386bb2535c7b1b144444444444444444444444437a99a0aa2d5588724bb1cc12363afeed4b93d6c341f2266f4a3a409d60434184c66b61d0e1fb61cdc1c0d1aaaaab646',
}

describe('the executor client', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('seals as the executor opens, the same way every time, and for one template only', () => {
    const ephemeral = Buffer.concat([Buffer.alloc(32, 0x33), Buffer.alloc(12, 0x44)])
    expect(seal(VECTOR.pubkey, VECTOR.plaintext, '', ephemeral)).toBe(VECTOR.ciphertext)
    expect(seal(VECTOR.pubkey, SECRET, 'claim')).toBe(seal(VECTOR.pubkey, SECRET, 'claim'))
    expect(seal(VECTOR.pubkey, SECRET, 'claim')).not.toBe(seal(VECTOR.pubkey, SECRET, 'other'))
  })

  it('registers a delegation and answers its first input address', async () => {
    const requests: [string, RequestInit | undefined][] = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      requests.push([url, init])
      const body = url.endsWith('/v1/info')
        ? { sealingPubkey: VECTOR.pubkey }
        : { delegation: { id: '7', inputs: [{ address: 'tark1vhtlc', script: '5120' }] } }
      return new Response(JSON.stringify(body))
    })
    const executor = new HttpExecutor('http://executor')
    const preimage = await executor.seal('claim', SECRET)
    expect(await executor.delegate('claim', { preimage })).toEqual({ id: '7', address: 'tark1vhtlc' })
    expect(requests.map(([url]) => url)).toEqual(['http://executor/v1/info', 'http://executor/v1/delegation'])
    expect(JSON.parse(requests[1]![1]!.body as string)).toEqual({
      templateId: 'claim',
      variables: { preimage: seal(VECTOR.pubkey, SECRET, 'claim') },
      expiresAt: 0,
    })
  })
})

describe('the Arkade indexer, as coins', () => {
  it('reads the preimage off the checkpoint and the payout off the Arkade transaction', () => {
    const checkpoint = new Transaction()
    checkpoint.addInput({ txid: 'cd'.repeat(32), index: 0 })
    checkpoint.addOutput({ script: Buffer.from(`5120${'cc'.repeat(32)}`, 'hex'), amount: 50_000n })
    setArkPsbtField(checkpoint, 0, ConditionWitness, [Buffer.from(SECRET, 'hex')])
    const ark = new Transaction()
    ark.addInput({ txid: checkpoint.id, index: 0 })
    ark.addOutput({ script: Buffer.from(`5120${'b2'.repeat(32)}`, 'hex'), amount: 50_000n })
    const vtxo = (spent: boolean): VirtualCoin => ({
      txid: 'cd'.repeat(32),
      vout: 0,
      value: 50_000,
      status: { confirmed: true },
      createdAt: new Date(START * 1000),
      script: '',
      isUnrolled: false,
      isSpent: spent,
      ...(spent ? { spentBy: checkpoint.id, arkTxId: ark.id } : {}),
    })
    const txs = [checkpoint, ark].map((tx) => Transaction.fromPSBT(tx.toPSBT()))

    expect(vtxoCoins([vtxo(false)], [])).toEqual([{ units: 50_000n, since: START }])
    expect(vtxoCoins([vtxo(true)], txs)).toEqual([
      { units: 50_000n, since: START, spend: { witness: [SECRET], outputs: [`5120${'b2'.repeat(32)}`], final: true } },
    ])
  })
})

describe('Esplora, as coins', () => {
  const ADDRESS = 'bcrt1pvhtlc'
  const tx = (txid: string, height: number | null, vin: EsploraTx['vin'], vout: EsploraTx['vout']): EsploraTx => ({
    txid,
    status:
      height === null ? { confirmed: false } : { confirmed: true, block_height: height, block_time: START + height },
    vin,
    vout,
  })
  const funding = tx('f1', 100, [], [{ scriptpubkey: '5120aa', scriptpubkey_address: ADDRESS, value: 50_000 }])
  const claim = tx(
    'c1',
    101,
    [{ txid: 'f1', vout: 0, witness: ['30', SECRET, 'ac'] }],
    [{ scriptpubkey: '5120b2', value: 49_000 }],
  )

  it('counts a coin once buried, and its spend final once buried as deep', () => {
    const spend = { witness: ['30', SECRET, 'ac'], outputs: ['5120b2'] }
    expect(esploraCoins(ADDRESS, [claim, funding], 101, 1)).toEqual([
      { units: 50_000n, since: START + 100, spend: { ...spend, final: true } },
    ])
    expect(esploraCoins(ADDRESS, [claim, funding], 101, 2)).toEqual([
      { units: 50_000n, since: START + 100, spend: { ...spend, final: false } },
    ])
    expect(esploraCoins(ADDRESS, [tx('f2', null, [], funding.vout)], 101, 1)).toEqual([])
  })
})

describe('LND, as seen', () => {
  const htlc = (is_held: boolean, timeout: number, tokens: number) => ({ is_held, timeout, tokens })

  it('holds until the earliest held HTLC times out, counting the held ones only', () => {
    const payments = [htlc(true, 150, 30_000), htlc(true, 140, 20_000), htlc(false, 120, 5_000)]
    const invoice = { is_held: true, is_confirmed: false, payments } as never
    expect(holdObservation(invoice, 100, START, 60)).toEqual({
      state: 'locked',
      units: 50_000n,
      deadline: START + 40 * 60,
    })
    expect(holdObservation({ is_confirmed: false, payments: [] } as never, 100, START, 60)).toEqual({ state: 'absent' })
    expect(holdObservation({ is_confirmed: true, payments } as never, 100, START, 60)).toEqual({ state: 'released' })
    expect(holdObservation({ is_canceled: true, is_confirmed: false, payments } as never, 100, START, 60)).toEqual({
      state: 'returned',
    })
  })

  it('shows a payout in flight, paid with its preimage, or failed back', () => {
    expect(paymentObservation({ is_confirmed: true, payment: { secret: SECRET } } as never)).toEqual({
      state: 'released',
      secret: SECRET,
    })
    expect(paymentObservation({ is_failed: true })).toEqual({ state: 'returned' })
    expect(paymentObservation({ is_pending: true } as never)).toEqual({ state: 'locked' })
  })

  it("pays out only on an invoice for the link's hash and the leg's amount", async () => {
    // light-bolt11-decoder's own test invoice: 2000 sats.
    const invoice =
      'lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567'
    const hash = 'f5636521e98000697a6700b979c288ddad56cb3995a2eb07550872c466ccc3e5'
    const rail = new LightningRail(
      { id: 'lightning', maxFee: 10, blockSeconds: { fastest: 60, slowest: 60 } },
      {} as AuthenticatedLnd,
    )
    const out = (sats: bigint) => ({
      id: 'out',
      direction: 'out' as const,
      value: value('lightning', 'BTC', sats),
      serves: 'i',
      deadline: START,
      payee: { invoice },
    })
    expect(await rail.contract(out(2_000n), hashlock(hash))).toEqual({ definition: 'bolt11', arguments: { invoice } })
    await expect(rail.contract(out(2_001n), hashlock(hash))).rejects.toMatchObject({ code: 'invalid' })
    await expect(rail.contract(out(2_000n), hashlock(HASH))).rejects.toMatchObject({ code: 'invalid' })
  })
})

describe('the Esplora watcher', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('reads every page of confirmed history, not only the first 25', async () => {
    const address = 'bcrt1qwatched'
    const tx = (txid: string): EsploraTx => ({
      txid,
      status: { confirmed: true, block_height: 1, block_time: START },
      vin: [],
      vout: [{ scriptpubkey: '00', scriptpubkey_address: address, value: 1_000 }],
    })
    const page = (from: number, count: number) => Array.from({ length: count }, (_, i) => tx(`tx${from + i}`))
    const pages: Record<string, EsploraTx[]> = {
      [`/address/${address}/txs`]: page(0, 25),
      [`/address/${address}/txs/chain/tx24`]: page(25, 25),
      [`/address/${address}/txs/chain/tx49`]: page(50, 3),
    }
    vi.stubGlobal('fetch', async (url: string) => {
      const path = url.replace('http://esplora', '')
      const body = path === '/blocks/tip/height' ? '10' : JSON.stringify(pages[path])
      return new Response(body)
    })
    expect(await new EsploraWatcher('http://esplora').coins(address)).toHaveLength(53)
  })
})
