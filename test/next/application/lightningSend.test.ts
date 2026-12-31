import { LIGHTNING_SEND } from '@arkade-os/solver-next/domain/swap/routes.js'
import { NO_GATES, RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { SwapStore, type SendSwapRow } from '@arkade-os/solver-corridors/db/swaps.js'
import { SwapService, type Pass } from '@arkade-os/solver-next/application/swap_service.js'
import { StaleSwap } from '@arkade-os/solver-next/domain/shared/error.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import { LightningSendRepository } from '@arkade-os/solver-next/infrastructure/db/lightning_send_repository.js'
import { Cover } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup_reader.js'
import { FromArkadeLockup } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup.js'
import { ToLightningPayment } from '@arkade-os/solver-next/infrastructure/legs/to_lightning_payment.js'
import type { ClientLockupOutput, ClientLockupSpends } from '@arkade-os/solver-next/ports/arkade.js'
import {
  PaymentHashRegistered,
  PaymentNotStarted,
  type PayingNode,
  type PaymentResult,
  type SendHtlcState,
} from '@arkade-os/solver-next/ports/lightning.js'
import type { SwapRepository } from '@arkade-os/solver-next/ports/swap_repository.js'
import { SECRET, t, d } from '../domain/support.js'
import { Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

const QUOTED_AT = 1_800_000_000
const ID = SwapId.of('swap-1')
const HASH = Hashlock.ofPreimage(SECRET)
const GIVE = 10_030
const LOCKUP: ClientLockupOutput[] = [
  { txid: Txid.of('a'), vout: 0, value: 6_030 },
  { txid: Txid.of('b'), vout: 1, value: 4_000 },
]
const MAX_PASSES = 8

/** What the node does with the payment once it has it. */
type Fate = 'settles' | 'fails' | 'never starts' | 'registered' | 'stays in flight'

let now: number
let store: SwapStore
let repository: LightningSendRepository
let atLockup: ClientLockupOutput[]
let fate: Fate
let sent: string[]
let spends: string[]
let canRefundNow: boolean
/** A claim of ours the server holds unanswered, and the adopted outputs it left out; null reads the lockup. */
let lost: { claim: string | null; left: string[] | null }

const row = (): Promise<SendSwapRow> => store.get(ID)

const node: PayingNode = {
  payInvoice: async ({ idempotencyKey }) => {
    if (fate === 'never starts') {
      throw new PaymentNotStarted('insufficient balance')
    }
    if (fate === 'registered') {
      throw new PaymentHashRegistered('hash already registered')
    }
    sent.push(idempotencyKey)
    return { id: 'pay-1', status: 'pending' }
  },
  getPayment: async (id): Promise<PaymentResult> => {
    if (fate === 'settles') {
      return { id, status: 'succeeded', preimage: SECRET }
    }
    return { id, status: fate === 'fails' ? 'failed' : 'pending' }
  },
  getSendHtlcState: async (): Promise<SendHtlcState | null> => {
    if (sent.length === 0) {
      return null
    }
    if (fate === 'fails') {
      return { status: 'returned' }
    }
    return fate === 'settles' ? { status: 'settled', preimage: SECRET } : { status: 'committed' }
  },
  getOwnInvoiceState: async () => null,
  walletFingerprint: async () => Promise.reject(new Error('the node cannot say')),
}

const spend = (verb: string, outputs: readonly ClientLockupOutput[]) => {
  spends.push(`${verb} ${outputs.map(({ txid }) => txid).join('+')}`)
  atLockup = atLockup.filter((held) => !outputs.some(({ txid }) => txid === held.txid))
  return { txid: Txid.of(`${verb}-tx`), spent: [...outputs] }
}
const lockupSpends: ClientLockupSpends = {
  isRefundOpen: async () => now >= QUOTED_AT + 90_000,
  isSpendProven: async () => spends.length > 0,
  displaced: async () => ({ unrolled: [], swept: [] }),
  canRefundNow: async () => canRefundNow,
  claim: async (_contract, outputs) => spend('claim', outputs),
  uncollected: async () =>
    lost.left ?? atLockup.filter(({ txid }) => LOCKUP.some((o) => o.txid === txid)).map(({ txid }) => txid),
  finalizePendingClaim: async () => (lost.claim === null ? null : Txid.of(lost.claim)),
  isClaimedByUs: async () => false,
  refund: async (_contract, outputs) => spend('refund', outputs),
}

const serviceOver = (swaps: SwapRepository): SwapService => {
  const contracts = {
    contract: async () => {
      const held = await row()
      return {
        id: SwapId.of(held.id),
        outputScript: OutputScript.of(held.pkScript),
        amountSats: held.amountSats,
        lockedSats: held.lockupValue,
        adopted: held.lockupOutpoints === null ? null : JSON.parse(held.lockupOutpoints),
        quotedAt: t(held.createdAt),
        quotedRefundOpensAt: Timestamp.ofUnixSecondsOrNull(held.quotedRefundDeadline),
        refundLocktime: held.refundLocktime,
        refundWithoutReceiverDelay: held.refundWithoutReceiverDelay,
      }
    },
  }
  const arkade = {
    available: async () => atLockup,
    isClaimKeyCurrent: () => true,
    canClaimExpiredBatch: () => false,
    refundOpensAt: async () => t(QUOTED_AT + 90_000),
    unilateralRefundDelay: () => d(100_000),
  }
  const settings = {
    maxLockupOutputs: 4,
    maxLockupWait: d(900),
    isExpiryRequired: true,
    cover: Cover.AllOutputs,
    neededUntil: null,
  }
  const invoices = {
    of: async () => {
      const held = await row()
      return {
        invoice: held.invoice,
        quotedRoutingFeeSats: held.quotedRoutingFeeSats,
        idempotencyKey: held.idempotencyKey,
        blocks: {
          finalCltvDelta: 40,
          maxRouteHintCltvDelta: 144,
          minRouteHintCltvDelta: 18,
          routeCltvBudget: 432,
          enforcesRouteCltv: true,
        },
      }
    },
  }
  const legs = {
    from: new FromArkadeLockup(contracts, arkade, settings, lockupSpends),
    to: new ToLightningPayment(node, invoices),
  }
  return new SwapService([new RouteLegs(LIGHTNING_SEND, legs, NO_GATES)], swaps)
}

/** Advances as a tick would: pass after pass while the swap moves, a second apart. */
const advanceOver = async (swaps: SwapRepository = repository): Promise<Pass> => {
  const service = serviceOver(swaps)
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const last = await service.advance(ID, t(now))
    if (!last.hasMoved) {
      return last
    }
    now += 1
  }
  throw new Error(`still moving after ${MAX_PASSES} passes`)
}

/** A repository whose process dies on the first save that `dies` picks, before anything is written. */
const dyingAt = (dies: (row: SendSwapRow) => boolean): SwapRepository => {
  let hasDied = false
  return {
    load: (id) => repository.load(id),
    save: async (swap) => {
      if (!hasDied && dies(await row())) {
        hasDied = true
        throw new Error('process died')
      }
      return repository.save(swap)
    },
  }
}

beforeEach(async () => {
  now = QUOTED_AT + 10
  atLockup = [...LOCKUP]
  fate = 'settles'
  sent = []
  spends = []
  canRefundNow = true
  lost = { claim: null, left: null }
  const driver = betterSqliteDriver(':memory:')
  store = await SwapStore.open(driver, () => QUOTED_AT)
  repository = new LightningSendRepository(
    driver,
    () => t(now),
    () => 10_000,
    async () => ({ backend: 'node-a', wallet: null }),
  )
  await store.insertQuote({
    id: ID,
    invoice: 'lnbcrt100u1...',
    paymentHash: HASH,
    amountSats: GIVE,
    invoiceExpiresAt: QUOTED_AT + 3_600,
    quotedRefundDeadline: QUOTED_AT + 90_000,
    refundLocktime: QUOTED_AT + 90_000,
    senderPubkey: '22'.repeat(32),
    receiverPubkey: '33'.repeat(32),
    serverPubkey: '44'.repeat(32),
    claimDelay: 512,
    refundDelay: 1_024,
    refundWithoutReceiverDelay: 1_536,
    pkScript: '66'.repeat(34),
    lockupAddress: 'tark1lockup',
    nonInteractiveParameters: true,
  })
})

afterEach(() => store.close())

describe('a Lightning send, advanced over the table production keeps it in', () => {
  it('adopts the lockup, pays the invoice once and claims the lockup with the preimage', async () => {
    await advanceOver()
    expect(await row()).toMatchObject({
      state: 'claimed',
      lockupValue: GIVE,
      lockupOutpoints: JSON.stringify(LOCKUP),
      paymentId: 'pay-1',
      preimage: SECRET,
      claimArkTxid: 'claim-tx',
    })
    expect([sent, spends]).toEqual([[`swap-${HASH}`], ['claim a+b']])
    expect((await store.history(ID)).flatMap(({ from, to, detail }) => (detail ? [] : [`${from} -> ${to}`]))).toEqual([
      'null -> quoted',
      'quoted -> funded',
      'funded -> paying',
      'paying -> paid',
      'paid -> claiming',
      'claiming -> claimed',
    ])
  })

  it('waits while the payment is in flight, and leaves the lockup alone', async () => {
    fate = 'stays in flight'
    const last = await advanceOver()
    expect([last.swap.state, (await row()).state, spends]).toEqual(['filling', 'paid', []])
  })

  it('hands the lockup back when the payment fails for good', async () => {
    fate = 'fails'
    await advanceOver()
    now += 120
    await advanceOver()
    expect(await row()).toMatchObject({
      state: 'refused',
      failureReason: 'lightning payment failed terminally; client refunded',
      refundArkTxid: 'refund-tx',
      refundOutcome: 'pushed',
    })
    expect([sent.length, spends, atLockup]).toEqual([1, ['refund a+b'], []])
  })

  it('hands the lockup back when the node says the payment never started', async () => {
    fate = 'never starts'
    await advanceOver()
    expect(await row()).toMatchObject({
      state: 'refused',
      failureReason: 'refused before Lightning submission',
      refundOutcome: 'pushed',
    })
    expect([sent, spends]).toEqual([[], ['refund a+b']])
  })

  it('refuses when the invoice ran out before the fill, and hands the lockup back on a pass after that one', async () => {
    const service = serviceOver(repository)
    await service.advance(ID, t(now))
    now = QUOTED_AT + 3_600
    await service.advance(ID, t(now))
    expect([(await row()).state, spends]).toEqual(['refused', []])
    await service.advance(ID, t(now))
    expect(await row()).toMatchObject({ state: 'refused', refundOutcome: 'pushed' })
    expect([sent, spends]).toEqual([[], ['refund a+b']])
  })

  it('hands back everything at a lockup it refused to adopt, on a pass after that one', async () => {
    atLockup = [{ txid: Txid.of('a'), vout: 0, value: GIVE + 1 }]
    const service = serviceOver(repository)
    await service.advance(ID, t(now))
    expect(await row()).toMatchObject({ state: 'refused', lockupValue: GIVE + 1, lockupTxid: null })
    expect(spends).toEqual([])
    await service.advance(ID, t(now))
    expect(await row()).toMatchObject({ refundArkTxid: 'refund-tx', refundOutcome: 'pushed' })
    expect([spends, atLockup]).toEqual([['refund a'], []])
  })

  it('hands a refused lockup back only once the contract lets a refund through', async () => {
    canRefundNow = false
    await serviceOver(repository).advance(ID, t(now))
    now = QUOTED_AT + 3_600
    await advanceOver()
    expect([(await row()).refundOutcome, spends]).toEqual([null, []])
    canRefundNow = true
    lost = { claim: null, left: null }
    await advanceOver()
    expect([(await row()).refundOutcome, spends]).toEqual(['pushed', ['refund a+b']])
  })

  it('leaves a failed payment to a person when its lockup cannot be handed back', async () => {
    fate = 'fails'
    canRefundNow = false
    await advanceOver()
    now += 120
    await advanceOver()
    await advanceOver()
    expect(await row()).toMatchObject({
      state: 'stuck',
      failureReason: 'lightning payment failed terminally; the refund did not land',
      refundOutcome: null,
    })
    expect(spends).toEqual([])
  })
})

describe('a Lightning send whose process dies between saving what it will do and having done it', () => {
  it('does not pay again when it died after the node took the payment and before its id was saved', async () => {
    const dying = dyingAt((held) => held.state === 'paying' && sent.length === 1)
    await expect(advanceOver(dying)).rejects.toThrow('process died')
    expect(await row()).toMatchObject({ state: 'paying', paymentId: null })

    await advanceOver()
    expect([(await row()).state, sent.length, spends]).toEqual(['claimed', 1, ['claim a+b']])
  })

  it('pays once when it died before the payment left: the node says it holds nothing, a minute on', async () => {
    fate = 'never starts'
    const dying: SwapRepository = {
      load: (id) => repository.load(id),
      save: async (swap) => {
        const saved = await repository.save(swap)
        if (saved.to.state === 'locking') {
          throw new Error('process died')
        }
        return saved
      },
    }
    await expect(advanceOver(dying)).rejects.toThrow('process died')
    expect([(await row()).state, sent]).toEqual(['paying', []])

    fate = 'settles'
    expect((await advanceOver()).swap.state).toBe('filling')
    now += 60
    await advanceOver()
    expect(await row()).toMatchObject({ state: 'paid', payAttemptedAt: now })
    await advanceOver()
    expect([(await row()).state, sent.length]).toEqual(['claimed', 1])
  })

  it('claims once when it died after the claim was sent and before it was saved: the swap is left to a person', async () => {
    const dying = dyingAt((held) => held.state === 'claiming' && spends.length === 1)
    await expect(advanceOver(dying)).rejects.toThrow('process died')

    await advanceOver()
    expect(await row()).toMatchObject({
      state: 'stuck',
      failureReason: `lockup holds 0 < amount ${GIVE} while claiming; no claim txid recorded; needs review`,
    })
    expect(spends).toEqual(['claim a+b'])
  })
})

describe('a claim the server took before its answer was lost', () => {
  it('is finished on a later pass, and its transaction kept though the rest can no longer be proven', async () => {
    fate = 'settles'
    const dying = dyingAt((held) => held.state === 'claiming' && spends.length === 1)
    lost = { claim: 'late-claim', left: ['b:1'] }
    await expect(advanceOver(dying)).rejects.toThrow('process died')
    expect((await row()).claimArkTxid).toBeNull()

    await serviceOver(repository).advance(ID, t(now))
    expect(await row()).toMatchObject({ state: 'claiming', claimArkTxid: 'late-claim' })
    lost = { claim: null, left: [] }
    await serviceOver(repository).advance(ID, t(now))
    expect(await row()).toMatchObject({
      state: 'stuck',
      claimArkTxid: 'late-claim',
      failureReason: 'lockup holds 0 < amount 10030 while claiming; no claim txid recorded; needs review',
    })
    expect(spends).toEqual(['claim a+b'])
  })
})

describe('a Lightning send whose hash the node refuses while it holds nothing for it', () => {
  const HOUR = 3_600

  it('is left to a person an hour after the fill started, and its lockup is never handed back', async () => {
    fate = 'registered'
    await expect(advanceOver()).rejects.toThrow('hash already registered')
    const startedAt = (await row()).payAttemptedAt!

    // The invoice runs out in between: a send that never started would be refused on that, and refunded.
    now = QUOTED_AT + 3_600 + 5
    await expect(advanceOver()).rejects.toThrow('hash already registered')
    expect(await row()).toMatchObject({ state: 'paying', payAttemptedAt: startedAt })

    now = startedAt + HOUR
    await advanceOver()
    now += 10 * HOUR
    await advanceOver()
    expect(await row()).toMatchObject({ state: 'stuck', refundArkTxid: null, refundOutcome: null })
    expect((await row()).failureReason).toMatch(/^orphaned registration: hash already registered, yet it reports/)
    expect([sent, spends, atLockup]).toEqual([[], [], LOCKUP])
  })
})

describe('two passes over one Lightning send at once', () => {
  it('pay once: the pass that saves second is told the swap is stale', async () => {
    await serviceOver(repository).advance(ID, t(now))
    expect([(await row()).state, sent]).toEqual(['funded', []])
    const both = await Promise.allSettled([
      serviceOver(repository).advance(ID, t(now)),
      serviceOver(repository).advance(ID, t(now)),
    ])
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(both.find(({ status }) => status === 'rejected')).toMatchObject({ reason: expect.any(StaleSwap) })
    expect(sent.length).toBe(1)
  })
})
