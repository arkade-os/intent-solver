import { Reference } from '@arkade-os/solver-next/domain/swap/leg.js'
import { Transfer, TransferKind } from '@arkade-os/solver-next/ports/leg.js'
import { describe, expect, it } from 'vitest'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { RuleViolated } from '@arkade-os/solver-next/domain/shared/error.js'
import { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import { Quote } from '@arkade-os/solver-next/domain/swap/quote.js'
import type { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import { Cover } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup_reader.js'
import { FromArkadeLockup } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup.js'
import type {
  ClientLockupContract,
  ClientLockupOutput,
  ClientLockupSpends,
  Outpoint,
  DisplacedOutputs,
} from '@arkade-os/solver-next/ports/arkade.js'
import { btc, d, quoted, ref, SECRET, t } from '../../domain/support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

const NOW = 1_800_000_000
const out = (txid: string, value: number, more: Partial<ClientLockupOutput> = {}): ClientLockupOutput => ({
  txid: Txid.of(txid),
  vout: 0,
  value,
  ...more,
})
const A = out('a', 6_000)
const B = out('b', 4_000)
const CONTRACT: ClientLockupContract = {
  id: SwapId.of('swap-1'),
  outputScript: OutputScript.of('pk'),
  amountSats: 10_000,
  lockedSats: 10_000,
  adopted: [A, B],
  quotedAt: t(NOW),
  quotedRefundOpensAt: null,
  refundLocktime: NOW + 100_000,
  refundWithoutReceiverDelay: 4_096,
}
const SETTINGS = {
  maxLockupOutputs: 4,
  maxLockupWait: d(900),
  isExpiryRequired: true,
  cover: Cover.AllOutputs,
  neededUntil: null,
}

interface World {
  at: ClientLockupOutput[]
  contract?: ClientLockupContract
  isRefundOpen?: boolean
  isSpendProven?: boolean
  displaced?: Partial<DisplacedOutputs>
  canRefundNow?: boolean
  isRefundFailing?: boolean
  pendingClaim?: Txid | null
  isClaimedByUs?: boolean
  left?: string[] | Error
  /** The outputs a spend leaves out, as a wallet does with one about to expire. */
  trimmed?: string[]
}

const legOn = (world: World) => {
  const calls: string[] = []
  const spend = (verb: string, outputs: readonly ClientLockupOutput[]) => {
    const spent = outputs.filter(({ txid }) => !world.trimmed?.includes(txid))
    calls.push(`${verb} ${outputs.map(({ txid }) => txid).join('+')}`)
    return { txid: Txid.of(`${verb}-tx`), spent }
  }
  const spends: ClientLockupSpends = {
    isRefundOpen: async () => world.isRefundOpen ?? false,
    isSpendProven: async () => world.isSpendProven ?? false,
    displaced: async () => ({ unrolled: [], swept: [], ...world.displaced }),
    canRefundNow: async () => world.canRefundNow ?? true,
    claim: async (_contract, outputs) => spend('claim', outputs),
    uncollected: async (_contract, spentNow: readonly Outpoint[]) => {
      if (world.left instanceof Error) {
        throw world.left
      }
      return world.left ?? [A, B].filter((o) => !spentNow.some((s) => s.txid === o.txid)).map((o) => `${o.txid}:0`)
    },
    finalizePendingClaim: async () => world.pendingClaim ?? null,
    isClaimedByUs: async () => (calls.push('is claimed by us'), world.isClaimedByUs ?? false),
    refund: async (_contract, outputs) => {
      if (world.isRefundFailing) {
        throw new Error('server refused the refund')
      }
      return spend('refund', outputs)
    },
  }
  const arkade = {
    available: async () => world.at,
    isClaimKeyCurrent: () => true,
    canClaimExpiredBatch: () => false,
    refundOpensAt: async () => t(NOW + 100_000),
    unilateralRefundDelay: () => d(100_000),
  }
  const contracts = { contract: async () => world.contract ?? CONTRACT }
  return { leg: new FromArkadeLockup(contracts, arkade, SETTINGS, spends), calls }
}

const fresh = (): Swap =>
  quoted({
    at: t(NOW),
    quote: Quote.of(t(NOW + 3_600), { fee: btc(10n), spreadBps: 0 }),
    to: { rail: 'lightning', amount: btc(9_990n), contract: 'lightning', version: null },
  })
const paid = (): Swap =>
  fresh()
    .record('from', Observation.locked({ units: 10_000n, refundOpensAt: t(NOW + 100_000) }), t(NOW))
    .startFill(t(NOW))
    .record('to', Observation.claimed({ preimage: SECRET }), t(NOW))
const refused = (): Swap =>
  fresh()
    .record('from', Observation.locked({ units: 10_000n }), t(NOW))
    .refuse(Reason.of(ReasonCode.QuoteExpired))

describe('a client lockup that is adopted', () => {
  it('names every output it takes on, in the one reference of its funding', async () => {
    const { leg } = legOn({ at: [A, B], contract: { ...CONTRACT, lockedSats: null, adopted: null } })
    const seen = await leg.observe(fresh(), t(NOW))
    expect(seen).toEqual({ state: 'locked', units: 10_000n, reference: 'a:0:6000,b:0:4000' })
    expect(fresh().record('from', seen, t(NOW)).from.fact('funding')).toBe('a:0:6000,b:0:4000')
  })
})

describe('a client lockup once the payment is out: what it shows', () => {
  const observe = (world: World) => legOn(world).leg.observe(paid(), t(NOW))

  it('is locked while what was adopted is there, and refundable once the client can take it back', async () => {
    expect(await observe({ at: [A, B] })).toEqual({ state: 'locked', units: 10_000n })
    expect(await observe({ at: [A, B], isRefundOpen: true })).toEqual({ state: 'refundable', units: 10_000n })
  })

  it('says nothing of a short read with no claim of ours on record, and finishes nothing by reading', async () => {
    const { leg, calls } = legOn({
      at: [],
      isSpendProven: true,
      isRefundOpen: true,
      pendingClaim: Txid.of('late-claim'),
    })
    expect(await leg.observe(paid(), t(NOW))).toEqual({ state: 'unknown' })
    expect(calls).toEqual([])
  })

  it('says nothing of a short read though a claim of ours is on record: a swept output reads the same', async () => {
    const claimed = paid().recordFact('from', 'claim', ref('claim-tx'))
    expect(await legOn({ at: [], left: [] }).leg.observe(claimed, t(NOW))).toEqual({ state: 'unknown' })
  })
})

describe('claiming a client lockup', () => {
  it('spends what was adopted, and sends a payment that came later back to the client', async () => {
    const { leg, calls } = legOn({ at: [A, B, out('later', 500)] })
    expect(await leg.settle(paid())).toEqual(Transfer.final(Reference.of('claim-tx')))
    expect(calls).toEqual(['claim a+b', 'refund later'])
  })

  it('keeps the claim when sending the later payment back fails', async () => {
    const { leg } = legOn({ at: [A, B, out('later', 500)], isRefundFailing: true })
    expect(await leg.settle(paid())).toEqual(Transfer.final(Reference.of('claim-tx')))
  })

  it('sends nothing back where the row names no adopted outputs: nothing tells a later payment apart', async () => {
    const { leg, calls } = legOn({ at: [A, B], contract: { ...CONTRACT, adopted: null } })
    await leg.settle(paid())
    expect(calls).toEqual(['claim a+b'])
  })

  it('spends an output that carries assets only when the plain ones fall short', async () => {
    const assets = { assets: [{}] }
    const dust = out('dust', 1, assets)
    const plain = legOn({ at: [A, B, dust], contract: { ...CONTRACT, adopted: [A, B, dust] } })
    await plain.leg.settle(paid())
    const carrying = out('b', 4_000, assets)
    const short = legOn({ at: [A, carrying], left: [] })
    await short.leg.settle(paid())
    expect([plain.calls, short.calls]).toEqual([['claim a+b'], ['claim a+b']])
  })

  it('keeps the transaction of a claim that left an output out, and does not call it final', async () => {
    const { leg } = legOn({ at: [A, B], trimmed: ['b'] })
    expect(await leg.settle(paid())).toEqual(Transfer.partial(Reference.of('claim-tx')))
  })

  it('keeps the transaction when what is left cannot be read after the claim', async () => {
    const { leg } = legOn({ at: [A, B], left: new Error('indexer down') })
    expect(await leg.settle(paid())).toEqual(Transfer.partial(Reference.of('claim-tx')))
  })

  it('claims nothing from a lockup that reads short, or without the preimage', async () => {
    const { leg, calls } = legOn({ at: [A] })
    await expect(leg.settle(paid())).rejects.toThrow(
      'lockup holds 6000 < amount 10000 while claiming but no spend is provable',
    )
    await expect(leg.settle(fresh())).rejects.toBeInstanceOf(RuleViolated)
    expect(calls).toEqual([])
  })
})

describe('a claim that leaves an adopted output out', () => {
  const left = { at: [A, B], left: ['b:0'] }

  it('stays open with its transaction while the client cannot take the output back', async () => {
    expect(await legOn(left).leg.settle(paid())).toEqual(Transfer.partial(Reference.of('claim-tx')))
  })

  it('is left to a person once the client can, and still names its transaction', async () => {
    expect(await legOn({ ...left, isRefundOpen: true }).leg.settle(paid())).toEqual(
      Transfer.blockedAfterPartial(Reason.outputsUncollected(['b:0']), Reference.of('claim-tx')),
    )
  })
})

describe('claiming a client lockup that reads short', () => {
  const UNPROVEN = Reason.claimUnproven({ heldSats: 0, amountSats: 10_000 })
  const settle = (world: World) => legOn(world).leg.settle(paid())

  it('is left to a person at once when what is missing was unrolled to Bitcoin or swept by the operator', async () => {
    expect(await settle({ at: [], displaced: { unrolled: ['a:0'] } })).toEqual(
      Transfer.blocked(Reason.lockupUnrolled(['a:0'])),
    )
    expect(await settle({ at: [], displaced: { swept: ['a:0'] } })).toEqual(
      Transfer.blocked(Reason.lockupSwept(['a:0'])),
    )
  })

  it('is left to a person once it is spent, or the client can take it back, and no claim of ours is found', async () => {
    for (const world of [{ isSpendProven: true }, { isRefundOpen: true }]) {
      expect(await settle({ at: [], ...world })).toEqual(Transfer.blocked(UNPROVEN))
    }
  })

  it('finishes a claim of ours the server took before its answer was lost', async () => {
    const pending = { at: [], isSpendProven: true, pendingClaim: Txid.of('late-claim') }
    expect(await settle({ ...pending, left: [] })).toEqual(Transfer.final(Reference.of('late-claim')))
  })

  it('is settled, with no transaction to name, once a spend shows our preimage and nothing adopted is left', async () => {
    for (const world of [{ isSpendProven: true }, { isRefundOpen: true }]) {
      expect(await settle({ at: [], isClaimedByUs: true, ...world })).toEqual(Transfer.nothingLeft())
    }
  })

  it('asks for that proof last: not while no spend is provable, nor of a claim the server still holds', async () => {
    const unproven = legOn({ at: [], isClaimedByUs: true })
    await expect(unproven.leg.settle(paid())).rejects.toThrow('no spend is provable')
    const pending = legOn({
      at: [],
      isSpendProven: true,
      pendingClaim: Txid.of('late-claim'),
      left: [],
      isClaimedByUs: true,
    })
    await pending.leg.settle(paid())
    expect([unproven.calls, pending.calls]).toEqual([[], []])
  })

  it('keeps the transaction of a finished claim that left an adopted output out, or whose rest cannot be read', async () => {
    const pending = { at: [], isSpendProven: true, pendingClaim: Txid.of('late-claim') }
    const open = Transfer.partial(Reference.of('late-claim'))
    expect(await settle({ ...pending, left: ['b:0'] })).toEqual(open)
    expect(await settle({ ...pending, left: new Error('indexer down') })).toEqual(open)
  })
})

describe('handing a client lockup back', () => {
  it('sends everything at the address to the client, an output paid later too', async () => {
    const { leg, calls } = legOn({ at: [A, B, out('later', 500)] })
    expect(await leg.refund(refused())).toEqual(Transfer.final(Reference.of('refund-tx')))
    expect(calls).toEqual(['refund a+b+later'])
  })

  it('is not final while the wallet left an output out', async () => {
    const { leg } = legOn({ at: [A, B], trimmed: ['b'] })
    expect(await leg.refund(refused())).toEqual(Transfer.partial(Reference.of('refund-tx')))
  })

  it('takes an empty address as given back only on proof that it was spent', async () => {
    expect((await legOn({ at: [] }).leg.refund(refused())).kind).toBe(TransferKind.NotSent)
    expect(await legOn({ at: [], isSpendProven: true }).leg.refund(refused())).toEqual(Transfer.nothingLeft())
    expect(await legOn({ at: [], displaced: { swept: ['a:0'] } }).leg.refund(refused())).toEqual(
      Transfer.blocked(Reason.lockupSwept(['a:0'])),
    )
  })

  it('sends nothing while the contract lets no refund through', async () => {
    const { leg, calls } = legOn({ at: [A, B], canRefundNow: false })
    expect((await leg.refund(refused())).kind).toBe(TransferKind.NotSent)
    expect(calls).toEqual([])
  })

  it('refuses for any swap that was not refused: a paid one is ours to claim', async () => {
    const { leg, calls } = legOn({ at: [A, B] })
    const halted = paid().halt(Reason.of(ReasonCode.FillNeverSeen))
    for (const swap of [paid(), halted, fresh()]) {
      await expect(leg.refund(swap)).rejects.toBeInstanceOf(RuleViolated)
    }
    expect(calls).toEqual([])
  })
})
