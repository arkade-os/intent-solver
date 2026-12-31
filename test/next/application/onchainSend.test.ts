import { ONCHAIN_SEND } from '@arkade-os/solver-next/domain/swap/routes.js'
import { RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hex } from '@scure/base'
import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { OnchainSendSwapStore, type OnchainSendSwapRow } from '@arkade-os/solver-corridors/db/onchainSwaps.js'
import { BoardingExitDelay } from '@arkade-os/solver-next/domain/contract/onchain_boarding_delay.js'
import { SwapService, type Pass } from '@arkade-os/solver-next/application/swap_service.js'
import { RuleViolated, StaleSwap } from '@arkade-os/solver-next/domain/shared/error.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Hashlock } from '@arkade-os/solver-next/domain/swap/hashlock.js'
import { OnchainSendRepository } from '@arkade-os/solver-next/infrastructure/db/onchain_send_repository.js'
import { OnchainSendFailure } from '@arkade-os/solver-next/infrastructure/db/onchain_send_reasons.js'
import { FromArkadeLockup } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup.js'
import { Cover } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup_reader.js'
import { ToOnchainHtlc } from '@arkade-os/solver-next/infrastructure/legs/to_onchain_htlc.js'
import type { ClientLockupOutput, ClientLockupSpends } from '@arkade-os/solver-next/ports/arkade.js'
import {
  TxOutcome,
  type HtlcSpend,
  type PayoutChain,
  type PayoutHtlc,
  type PayoutSends,
  type PayoutWallet,
} from '@arkade-os/solver-next/ports/onchain.js'
import type { SwapRepository } from '@arkade-os/solver-next/ports/swap_repository.js'
import { SECRET, t, d, rate } from '../domain/support.js'
import { onchainSendQuote, type TodaysOutput, withTxid } from './support.js'
import { Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

const QUOTED_AT = 1_800_000_000
const ID = SwapId.of('swap-1')
const HASH = Hashlock.ofPreimage(SECRET)
const QUOTE = onchainSendQuote(ID, HASH, QUOTED_AT)
/** When our refund of the HTLC opens: its locktime, and the time the chain's clock runs behind. */
const REFUND_OPENS_AT = QUOTE.htlcLocktime + 5_400
const DEPOSIT_REFUND_OPENS_AT = QUOTE.refundLocktime
const LOCKUP: ClientLockupOutput[] = [
  { txid: Txid.of('a'), vout: 0, value: 6_030 },
  { txid: Txid.of('b'), vout: 1, value: 4_000 },
]
const CLAIM: HtlcSpend = { preimage: hex.decode(SECRET) }
const MAX_PASSES = 8
const UNAFFORDABLE = 'a 400 sat HTLC cannot pay for its own 100 vB refund and still clear the 330 sat dust limit'

let now: number
let driver: SqlDriver
let store: OnchainSendSwapStore
let repository: OnchainSendRepository
let atLockup: ClientLockupOutput[]
let onChain: Map<string, TxOutcome>
let htlcSpend: HtlcSpend | null
let atAddress: { txid: string; vout: number; valueSats: number }[]
let isFeeKnown: boolean
let isDepositOurs: boolean
let isKeyCurrent: boolean
let isApproved: boolean
let signingTime: number
let boardingExitDelay: BoardingExitDelay
/** The call that takes the process down, once. */
let diesAt: string | null
/** Everything that signs or sends, in order. */
let calls: string[]
let steps: string[]

const row = (): Promise<OnchainSendSwapRow> => store.get(ID)
const tracked = ({ onchainRefundTxid, onchainRefundPriorTxids }: OnchainSendSwapRow): string[] =>
  onchainRefundTxid === null ? onchainRefundPriorTxids : [onchainRefundTxid, ...onchainRefundPriorTxids]
const sent = (what: string): string[] => calls.filter((call) => call.startsWith(what))

const act = (call: string): void => {
  if (diesAt !== null && call.startsWith(diesAt)) {
    diesAt = null
    throw new Error('process died')
  }
  calls.push(call)
}

const htlcs = {
  htlc: async (): Promise<PayoutHtlc> => {
    const held = await row()
    const expiries = (JSON.parse(held.lockupOutpoints ?? '[]') as TodaysOutput[]).flatMap(
      ({ expiresAt }) => expiresAt ?? [],
    )
    return {
      id: SwapId.of(held.id),
      payoutSats: held.payoutSats,
      refundLocktime: t(held.htlcLocktime),
      refundCsvDelay: held.htlcRefundDelay == null ? null : d(held.htlcRefundDelay),
      minConfirmations: held.minConfirmations,
      funding: held.fundingTxid === null ? null : { txid: Txid.of(held.fundingTxid), vout: held.fundingVout },
      isFundingSigned: held.fundingTx !== null,
      fundingStartedAt: Timestamp.ofUnixSecondsOrNull(held.fundStartedAt),
      fundingConfirmedAt: Timestamp.ofUnixSecondsOrNull(held.fundingConfirmedAt ?? null),
      isRefundSent: tracked(held).length > 0,
      depositRefundOpensAt: t(held.refundLocktime),
      depositBatchExpiresAt: expiries.length > 0 ? t(Math.min(...expiries)) : null,
    }
  },
}

const chain: PayoutChain = {
  outputsAt: async () => atAddress.map(withTxid),
  spendOf: async () => htlcSpend,
  fundingOutcome: async () => onChain.get((await row()).fundingTxid ?? '') ?? TxOutcome.Unknown,
  refundOutcome: async () => {
    const refunds = tracked(await row())
    const confirmed = refunds.find((txid) => onChain.get(txid) === TxOutcome.Confirmed)
    if (confirmed !== undefined) {
      return { outcome: TxOutcome.Confirmed, txid: Txid.of(confirmed) }
    }
    const isInMempool = refunds.some((txid) => onChain.get(txid) === TxOutcome.Mempool)
    return { outcome: isInMempool ? TxOutcome.Mempool : TxOutcome.Unknown, txid: null }
  },
}

// A transaction is spelled `txid|vout`, so the one on the row can be read back as it was signed.
const wallet: PayoutWallet = {
  feeRate: async () => {
    if (!isFeeKnown) {
      throw new Error('fee estimate unavailable')
    }
    return rate(2)
  },
  signFunding: async () => {
    act('sign funding')
    now += signingTime
    const txid = Txid.of(`fund-${sent('sign funding').length}`)
    return { tx: `${txid}|1`, txid, vout: 1 }
  },
  refundVsize: async () => 100,
  signRefund: async (_htlc, feeSats) => {
    act('sign refund')
    return { tx: `refund@${feeSats}|0`, txid: Txid.of(`refund@${feeSats}`) }
  },
  outcome: async (txid) => onChain.get(txid) ?? TxOutcome.Unknown,
  broadcast: async (tx) => {
    const [txid = ''] = tx.split('|')
    act(`send ${txid}`)
    onChain.set(txid, TxOutcome.Mempool)
  },
}

const sends: PayoutSends = {
  takeFundLease: () => store.claimFundLease(ID, 'funding_onchain'),
  releaseFundLease: () => store.releaseFundLease(ID),
  signedFunding: async () => {
    const [txid = '', vout] = (await row()).fundingTx?.split('|') ?? []
    return vout === undefined ? null : { tx: `${txid}|${vout}`, txid: Txid.of(txid), vout: Number(vout) }
  },
  saveSignedFunding: (id, { tx }) => store.recordFundingTx(id, tx),
  latestRefund: async () => {
    const held = await row()
    if (tracked(held).length === 0) {
      return null
    }
    const feeRate = held.onchainRefundFeeRate === null ? null : rate(held.onchainRefundFeeRate)
    const txid = held.onchainRefundTxid === null ? null : Txid.of(held.onchainRefundTxid)
    const sentAt = held.onchainRefundBroadcastAt ?? held.updatedAt
    return { txid, feeRate, sentAt: t(sentAt) }
  },
  saveRefund: async (id, refund, replaced) => {
    const held = await row()
    if (held.onchainRefundTxid !== (replaced?.txid ?? null)) {
      return false
    }
    const earlier = tracked(held).filter((txid) => txid !== refund.txid)
    await store.patch(id, {
      onchain_refund_txid: refund.txid,
      onchain_refund_prior_txids: [...new Set(earlier)].join(' '),
      onchain_refund_fee_rate: refund.feeRate.toSatsPerVbyte(),
      onchain_refund_broadcast_at: refund.sentAt.toUnixSeconds(),
    })
    return true
  },
}

const spend = (verb: string, outputs: readonly ClientLockupOutput[]) => {
  act(`${verb} ${outputs.map(({ txid }) => txid).join('+')}`)
  atLockup = atLockup.filter((held) => !outputs.some(({ txid }) => txid === held.txid))
  return { txid: Txid.of(`${verb}-tx`), spent: [...outputs] }
}
const adoptedLeft = async (): Promise<string[]> => {
  const adopted = JSON.parse((await row()).lockupOutpoints ?? '[]') as ClientLockupOutput[]
  return atLockup.filter(({ txid }) => adopted.some((output) => output.txid === txid)).map(({ txid }) => txid)
}
const lockupSpends: ClientLockupSpends = {
  isRefundOpen: async () => now >= DEPOSIT_REFUND_OPENS_AT,
  isSpendProven: async () => sent('claim').length + sent('refund ').length > 0,
  displaced: async () => ({ unrolled: [], swept: [] }),
  claim: async (_contract, outputs) => spend('claim', outputs),
  uncollected: adoptedLeft,
  finalizePendingClaim: async () => null,
  isClaimedByUs: async () => sent('claim').length > 0 && (await adoptedLeft()).length === 0,
  canRefundNow: async () => true,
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
        lockedSats: held.onchainLockupValue,
        adopted: held.lockupOutpoints === null ? null : JSON.parse(held.lockupOutpoints),
        quotedAt: t(held.createdAt),
        quotedRefundOpensAt: null,
        refundLocktime: held.refundLocktime,
        refundWithoutReceiverDelay: held.refundWithoutReceiverDelay,
      }
    },
  }
  const arkade = {
    available: async () => atLockup,
    isClaimKeyCurrent: () => isKeyCurrent,
    canClaimExpiredBatch: () => false,
    refundOpensAt: async () => t(DEPOSIT_REFUND_OPENS_AT),
    unilateralRefundDelay: () => d(100_000),
  }
  const operator = { boardingExitDelay: async () => boardingExitDelay }
  const to = new ToOnchainHtlc(htlcs, chain, wallet, sends, operator)
  const settings = {
    maxLockupOutputs: 16,
    maxLockupWait: d(900),
    isExpiryRequired: false,
    cover: Cover.PlainOutputs,
    neededUntil: (swap: Parameters<typeof to.depositNeededUntil>[0]) => to.depositNeededUntil(swap),
  }
  const from = new FromArkadeLockup(contracts, arkade, settings, lockupSpends)
  const gates = { isApproved: async () => isApproved, takeDeposit: async () => isDepositOurs }
  return new SwapService([new RouteLegs(ONCHAIN_SEND, { from, to }, gates)], swaps)
}

/** Advances as a tick would: pass after pass while the swap moves, a second apart. */
const advanceOver = async (swaps: SwapRepository = repository): Promise<Pass> => {
  const service = serviceOver(swaps)
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const last = await service.advance(ID, t(now))
    steps.push(last.step.kind)
    if (!last.hasMoved) {
      return last
    }
    now += 1
  }
  throw new Error(`still moving after ${MAX_PASSES} passes`)
}

/** A repository whose process dies on the first save that `dies` picks, before anything is written. */
const dyingAt = (dies: (row: OnchainSendSwapRow) => boolean): SwapRepository => {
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

const quoteOf = async (amounts: { amountSats: number; payoutSats: number }): Promise<void> => {
  await driver.exec('DELETE FROM send_onchain_swap_event; DELETE FROM send_onchain_swap')
  await store.insertQuote({ ...QUOTE, ...amounts })
  atLockup = [{ txid: Txid.of('a'), vout: 0, value: amounts.amountSats }]
}
const funded = async (): Promise<void> => {
  await advanceOver()
  expect((await row()).state).toBe('awaiting_claim')
}
const refundSent = async (): Promise<void> => {
  await funded()
  now = REFUND_OPENS_AT
  await advanceOver()
  expect([(await row()).state, sent('send refund').length]).toEqual(['refunding_onchain', 1])
}
const confirm = (txid: string | null): void => void onChain.set(txid ?? '', TxOutcome.Confirmed)

beforeEach(async () => {
  now = QUOTED_AT + 10
  atLockup = [...LOCKUP]
  onChain = new Map()
  htlcSpend = null
  atAddress = []
  isFeeKnown = true
  isDepositOurs = true
  isKeyCurrent = true
  isApproved = true
  signingTime = 0
  boardingExitDelay = BoardingExitDelay.ofSeconds(512)
  diesAt = null
  calls = []
  steps = []
  driver = betterSqliteDriver(':memory:')
  store = await OnchainSendSwapStore.open(driver, () => now)
  repository = new OnchainSendRepository(driver, () => t(now))
  await store.insertQuote(QUOTE)
})

afterEach(() => store.close())

describe('an onchain send, advanced over the table production keeps it in', () => {
  it('adopts the lockup, funds the HTLC once, and claims the lockup with the preimage the client showed', async () => {
    await funded()
    expect(await row()).toMatchObject({
      onchainLockupValue: 10_030,
      lockupOutpoints: JSON.stringify(LOCKUP),
      fundStartedAt: QUOTED_AT + 11,
      fundingTx: 'fund-1|1',
      fundingTxid: 'fund-1',
      fundingVout: 1,
    })
    expect([calls, steps]).toEqual([
      ['sign funding', 'send fund-1'],
      ['wait', 'fill', 'fill', 'wait', 'wait'],
    ])

    htlcSpend = CLAIM
    await advanceOver()
    expect(await row()).toMatchObject({ state: 'claimed', preimage: SECRET, claimArkTxid: 'claim-tx' })
    expect([calls.slice(2), steps.slice(5), atLockup]).toEqual([['claim a+b'], ['wait', 'settle', 'wait'], []])
    expect((await store.history(ID)).map(({ from, to }) => `${from} -> ${to}`)).toEqual([
      'null -> quoted',
      'quoted -> funded',
      'funded -> funding_onchain',
      'funding_onchain -> awaiting_claim',
      'awaiting_claim -> claiming',
      'claiming -> claimed',
    ])
  })

  it('waits for the claim until our refund opens, then refunds the HTLC and outbids nothing too soon', async () => {
    await funded()
    now = REFUND_OPENS_AT - 1
    expect([(await advanceOver()).step.kind, (await row()).state]).toEqual(['wait', 'awaiting_claim'])

    now = REFUND_OPENS_AT
    steps = []
    await advanceOver()
    const refunding = await row()
    expect(refunding).toMatchObject({ state: 'refunding_onchain', onchainRefundBroadcastAt: REFUND_OPENS_AT })
    expect([steps, sent('send refund')]).toEqual([['refund', 'refund'], [`send ${refunding.onchainRefundTxid}`]])

    confirm(refunding.onchainRefundTxid)
    await advanceOver()
    expect(await row()).toMatchObject({ state: 'refunded', onchainRefundTxid: refunding.onchainRefundTxid })
    expect([sent('send refund').length, sent('claim'), atLockup]).toEqual([1, [], LOCKUP])
  })

  it('claims the lockup when the client claims the HTLC over our refund in the mempool', async () => {
    await refundSent()
    htlcSpend = CLAIM
    onChain.delete((await row()).onchainRefundTxid ?? '')
    await advanceOver()
    expect([(await row()).state, sent('claim'), sent('send refund').length]).toEqual(['claimed', ['claim a+b'], 1])
  })

  it('refuses a lockup that never came', async () => {
    atLockup = []
    now = (await row()).createdAt + 900
    await advanceOver()
    expect(await row()).toMatchObject({ state: 'refused', failureReason: 'lockup timeout', onchainLockupValue: null })
  })

  it('leaves the swap to a person when the HTLC is spent by something that is not a claim', async () => {
    await funded()
    htlcSpend = { preimage: null }
    await advanceOver()
    expect(await row()).toMatchObject({
      state: 'stuck',
      failureReason: 'onchain HTLC spent by something other than a matching claim',
    })
    expect(sent('claim')).toEqual([])
  })
})

describe('the lockup of an onchain send whose HTLC we refunded', () => {
  let releaseAt: number
  const OUR_REFUND = { preimage: null }
  const lockup = async () => [sent('refund '), atLockup.length, (await row()).refundOutcome]

  beforeEach(async () => {
    await refundSent()
    confirm((await row()).onchainRefundTxid)
    now = REFUND_OPENS_AT
    await advanceOver()
    const refunded = await row()
    expect(refunded.state).toBe('refunded')
    releaseAt = refunded.updatedAt + 3_600
    htlcSpend = OUR_REFUND
  })

  it('is kept for an hour after the refund, then handed back once', async () => {
    now = releaseAt - 1
    await advanceOver()
    expect(await lockup()).toEqual([[], 2, null])

    now = releaseAt
    await advanceOver()
    await advanceOver()
    expect(await lockup()).toEqual([['refund a+b'], 0, 'pushed'])
    expect(await row()).toMatchObject({ state: 'refunded', refundArkTxid: 'refund-tx' })
  })

  it('is kept while the HTLC reads unspent: our refund is no longer on the chain', async () => {
    htlcSpend = null
    now = releaseAt
    await advanceOver()
    expect(await lockup()).toEqual([[], 2, null])
  })

  it('is kept, and the swap left to a person with the preimage, when the HTLC reads as claimed after all', async () => {
    htlcSpend = CLAIM
    now = releaseAt
    await advanceOver()
    const halted = await row()
    expect(halted).toMatchObject({
      state: 'stuck',
      preimage: SECRET,
      failureReason: OnchainSendFailure.ClaimedAfterRefund,
    })
    expect(halted.failureReason).not.toContain(SECRET)

    htlcSpend = OUR_REFUND
    await advanceOver()
    expect([await lockup(), sent('claim'), (await row()).updatedAt]).toEqual([[[], 2, null], [], halted.updatedAt])
  })

  it('is kept while another swap holds it', async () => {
    isDepositOurs = false
    now = releaseAt
    await advanceOver()
    expect(await lockup()).toEqual([[], 2, null])
  })
})

describe('an onchain send whose process dies between saving what it will do and having done it', () => {
  it('funds once when it died after the funding was started and before anything was signed', async () => {
    diesAt = 'sign funding'
    await expect(advanceOver()).rejects.toThrow('process died')
    expect(await row()).toMatchObject({ state: 'funding_onchain', fundingTx: null })

    await advanceOver()
    await funded()
    expect(calls).toEqual(['sign funding', 'send fund-1'])
  })

  it('sends the funding it signed, and signs no other, when it died before sending it', async () => {
    diesAt = 'send fund'
    await expect(advanceOver()).rejects.toThrow('process died')
    expect(await row()).toMatchObject({ state: 'funding_onchain', fundingTx: 'fund-1|1', fundingTxid: null })

    await advanceOver()
    await funded()
    expect([calls, (await row()).fundingTxid]).toEqual([['sign funding', 'send fund-1'], 'fund-1'])
  })

  it('does not fund again when it died after the funding was sent and before its outpoint was saved', async () => {
    const dying = dyingAt(() => sent('send fund').length > 0)
    await expect(advanceOver(dying)).rejects.toThrow('process died')
    expect(await row()).toMatchObject({ state: 'funding_onchain', fundingTxid: null })

    now = QUOTE.htlcLocktime
    await funded()
    expect([calls, (await row()).fundingTxid]).toEqual([['sign funding', 'send fund-1'], 'fund-1'])
  })

  it('leaves a funding to a person when the lockup went away before it was signed', async () => {
    diesAt = 'sign funding'
    await expect(advanceOver()).rejects.toThrow('process died')
    atLockup = []
    steps = []
    await advanceOver()
    expect(await row()).toMatchObject({ state: 'stuck', failureReason: 'deposit_not_locked' })
    expect([steps, calls]).toEqual([['halt', 'wait'], []])
  })

  it('claims once when it died after the claim was sent and before it was saved', async () => {
    await funded()
    htlcSpend = CLAIM
    const dying = dyingAt((held) => held.state === 'claiming' && sent('claim').length === 1)
    await expect(advanceOver(dying)).rejects.toThrow('process died')

    await advanceOver()
    expect(await row()).toMatchObject({ state: 'claimed', claimArkTxid: null })
    expect(sent('claim')).toEqual(['claim a+b'])
  })

  it('claims once when it died before the claim was sent', async () => {
    await funded()
    htlcSpend = CLAIM
    diesAt = 'claim'
    await expect(advanceOver()).rejects.toThrow('process died')
    expect([(await row()).state, atLockup]).toEqual(['claiming', LOCKUP])

    await advanceOver()
    expect([(await row()).state, sent('claim')]).toEqual(['claimed', ['claim a+b']])
  })

  it('refunds once when it died after the refund was started and before it was signed', async () => {
    await funded()
    now = REFUND_OPENS_AT
    diesAt = 'sign refund'
    await expect(advanceOver()).rejects.toThrow('process died')
    expect(await row()).toMatchObject({ state: 'refunding_onchain', onchainRefundTxid: null })

    await advanceOver()
    expect(sent('send refund').length).toBe(1)
  })

  it('sends a refund when it died after one was saved and before it was sent, and keeps both on record', async () => {
    await funded()
    now = REFUND_OPENS_AT
    diesAt = 'send refund'
    await expect(advanceOver()).rejects.toThrow('process died')
    const unsent = (await row()).onchainRefundTxid

    now += 60
    await advanceOver()
    const held = await row()
    expect([sent('send refund'), tracked(held)]).toEqual([
      [`send ${held.onchainRefundTxid}`],
      [held.onchainRefundTxid, unsent],
    ])
  })

  it('does not refund again when it died after the refund was sent and before that was saved', async () => {
    await funded()
    now = REFUND_OPENS_AT
    const dying = dyingAt((held) => held.state === 'refunding_onchain' && held.onchainRefundTxid !== null)
    await expect(advanceOver(dying)).rejects.toThrow('process died')

    await advanceOver()
    confirm((await row()).onchainRefundTxid)
    await advanceOver()
    expect([(await row()).state, sent('send refund').length]).toEqual(['refunded', 1])
  })
})

describe('two passes over one onchain send at once', () => {
  it('fund once: the pass that saves second is told the swap is stale', async () => {
    await serviceOver(repository).advance(ID, t(now))
    expect([(await row()).state, calls]).toEqual(['funded', []])
    const both = await Promise.allSettled([
      serviceOver(repository).advance(ID, t(now)),
      serviceOver(repository).advance(ID, t(now)),
    ])
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(both.find(({ status }) => status === 'rejected')).toMatchObject({ reason: expect.any(StaleSwap) })
    expect(calls).toEqual(['sign funding'])
    await funded()
    expect(calls).toEqual(['sign funding', 'send fund-1'])
  })

  it('sign once when both find the funding started and unsigned', async () => {
    await serviceOver(dyingAt((held) => held.state === 'funding_onchain')).advance(ID, t(now))
    await driver.exec(`UPDATE send_onchain_swap SET state = 'funding_onchain'`)
    const both = await Promise.allSettled([
      serviceOver(repository).advance(ID, t(now)),
      serviceOver(repository).advance(ID, t(now)),
    ])
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(both.find(({ status }) => status === 'rejected')).toMatchObject({ reason: expect.any(StaleSwap) })
    expect([calls, (await row()).fundStartedAt]).toEqual([['sign funding'], now])
    await funded()
    expect(calls).toEqual(['sign funding', 'send fund-1'])
  })
})

describe('a funding whose signing takes time', () => {
  it('is not sent when the time to fund ran out while it was signed', async () => {
    signingTime = QUOTE.htlcLocktime - now
    await advanceOver()
    expect(await row()).toMatchObject({
      state: 'stuck',
      failureReason: 'claim_window_too_short',
      fundingTx: 'fund-1|1',
    })
    expect(calls).toEqual(['sign funding'])
  })

  it.each([
    ['the lockup went away', () => void (atLockup = [])],
    ['the lockup came to back another swap', () => void (isDepositOurs = false)],
    ['the claim key was rotated', () => void (isKeyCurrent = false)],
  ])('is not sent when %s while it was signed', async (_gate, close) => {
    await serviceOver(repository).advance(ID, t(now))
    expect((await serviceOver(repository).advance(ID, t(now))).step.kind).toBe('fill')
    close()
    await advanceOver()
    expect([(await row()).state, calls]).toEqual(['stuck', ['sign funding']])
  })
})

describe('a funding signed and not yet sent, found by a later pass', () => {
  beforeEach(async () => {
    diesAt = 'send fund'
    await expect(advanceOver()).rejects.toThrow('process died')
    expect(await row()).toMatchObject({ state: 'funding_onchain', fundingTx: 'fund-1|1', fundingTxid: null })
  })

  const closed: [string, () => void, string][] = [
    ['the time to fund has run out', () => void (now = QUOTE.htlcLocktime), 'claim_window_too_short'],
    ['the lockup is gone', () => void (atLockup = []), 'deposit_not_locked'],
    ['the lockup is no longer what was adopted', () => void (atLockup = [LOCKUP[0]!]), 'deposit_not_locked'],
    ['the claim key was rotated', () => void (isKeyCurrent = false), 'provider key rotated since quote'],
    ['the lockup backs another swap', () => void (isDepositOurs = false), 'lockup already assigned to another swap'],
  ]

  it.each(closed)('is left to a person, unsent, once %s', async (_gate, close, reason) => {
    close()
    await advanceOver()
    expect(await row()).toMatchObject({ state: 'stuck', failureReason: expect.stringContaining(reason) })
    expect(calls).toEqual(['sign funding'])
  })

  it('waits, unsent, while the approval is withheld, and is sent as it was signed once it is given', async () => {
    isApproved = false
    await advanceOver()
    expect([(await row()).state, calls]).toEqual(['funding_onchain', ['sign funding']])

    isApproved = true
    await advanceOver()
    await funded()
    expect(calls).toEqual(['sign funding', 'send fund-1'])
  })
})

describe('the right to sign the funding of an onchain send', () => {
  const LEASE = 10 * 60
  const leasedBy = async (startedAt: number): Promise<void> => {
    await serviceOver(repository).advance(ID, t(now))
    await driver.exec(`UPDATE send_onchain_swap SET state = 'funding_onchain', fund_started_at = ${startedAt}`)
  }

  it('is left with the pass that holds it for ten minutes, then taken over, and one funding is signed', async () => {
    const startedAt = now
    await leasedBy(startedAt)
    now = startedAt + LEASE - 1
    await advanceOver()
    expect([(await row()).state, calls, steps]).toEqual(['funding_onchain', [], ['wait']])

    now = startedAt + LEASE
    await advanceOver()
    await funded()
    expect([calls, (await row()).fundStartedAt]).toEqual([['sign funding', 'send fund-1'], startedAt + LEASE])
  })

  it('is given back when signing fails, so the next pass signs at once', async () => {
    isFeeKnown = false
    await expect(advanceOver()).rejects.toThrow('fee estimate unavailable')
    expect(await row()).toMatchObject({ state: 'funding_onchain', fundStartedAt: null })
    isFeeKnown = true
    await advanceOver()
    await funded()
    expect(calls).toEqual(['sign funding', 'send fund-1'])
  })

  it('does not hold back a funding already signed: that one is sent again as it is', async () => {
    diesAt = 'send fund'
    await expect(advanceOver()).rejects.toThrow('process died')
    expect((await row()).fundStartedAt).toBe(now - 1)
    await funded()
    expect(calls).toEqual(['sign funding', 'send fund-1'])
  })
})

describe('a refund of the HTLC that keeps failing', () => {
  it('is tried again after a fee estimate that could not be read, however long that lasts', async () => {
    await funded()
    now = REFUND_OPENS_AT
    isFeeKnown = false
    await expect(advanceOver()).rejects.toThrow('fee estimate unavailable')
    now = DEPOSIT_REFUND_OPENS_AT + 3_600
    await expect(advanceOver()).rejects.toThrow('fee estimate unavailable')
    expect(await row()).toMatchObject({ state: 'refunding_onchain', failureReason: null })

    isFeeKnown = true
    await advanceOver()
    expect([(await row()).state, sent('send refund').length]).toEqual(['refunding_onchain', 1])
  })

  it('is left to a person only once the client can take the lockup back, when the HTLC cannot pay for it', async () => {
    await quoteOf({ amountSats: 430, payoutSats: 400 })
    await funded()
    for (now of [REFUND_OPENS_AT, DEPOSIT_REFUND_OPENS_AT - 1]) {
      await expect(advanceOver()).rejects.toThrow(UNAFFORDABLE)
      expect((await row()).state).toBe('refunding_onchain')
    }

    now = DEPOSIT_REFUND_OPENS_AT
    await advanceOver()
    expect(await row()).toMatchObject({ state: 'stuck', failureReason: UNAFFORDABLE })
    expect(sent('sign refund')).toEqual([])
  })

  it('still finds a claim that comes while it fails, and claims the lockup', async () => {
    await quoteOf({ amountSats: 430, payoutSats: 400 })
    await funded()
    now = REFUND_OPENS_AT
    await expect(advanceOver()).rejects.toThrow(UNAFFORDABLE)

    htlcSpend = CLAIM
    await advanceOver()
    expect([(await row()).state, sent('claim')]).toEqual(['claimed', ['claim a']])
  })

  it('is saved as left to a person by the next pass when the pass that saw it lost the save', async () => {
    await quoteOf({ amountSats: 430, payoutSats: 400 })
    await funded()
    now = REFUND_OPENS_AT
    await expect(advanceOver()).rejects.toThrow(UNAFFORDABLE)

    now = DEPOSIT_REFUND_OPENS_AT
    const lost: SwapRepository = {
      load: async (id) => {
        const swap = await repository.load(id)
        await driver.exec('UPDATE send_onchain_swap SET funding_confirmed_at = 1')
        return swap
      },
      save: (swap) => repository.save(swap),
    }
    await expect(advanceOver(lost)).rejects.toBeInstanceOf(StaleSwap)
    expect((await row()).state).toBe('refunding_onchain')

    await advanceOver()
    expect(await row()).toMatchObject({ state: 'stuck', failureReason: UNAFFORDABLE })
  })
})

describe('an onchain send whose state a hand set back to funded after the HTLC went out', () => {
  const setBack = (): Promise<void> => driver.exec(`UPDATE send_onchain_swap SET state = 'funded'`)

  it('is refunded when its time comes, not refused over a window that closed long ago', async () => {
    await funded()
    await setBack()
    now = DEPOSIT_REFUND_OPENS_AT - 5_000
    await advanceOver()
    const refunding = await row()
    expect([refunding.state, sent('sign funding').length, sent('refund ')]).toEqual(['refunding_onchain', 1, []])

    confirm(refunding.onchainRefundTxid)
    await advanceOver()
    expect((await row()).state).toBe('refunded')
  })

  it('has its lockup claimed when the client claims the HTLC', async () => {
    await funded()
    await setBack()
    htlcSpend = CLAIM
    now = DEPOSIT_REFUND_OPENS_AT - 5_000
    await advanceOver()
    expect([(await row()).state, sent('claim'), sent('sign funding').length]).toEqual(['claimed', ['claim a+b'], 1])
  })

  it('is seen as funded by the transaction the wallet has, when no outpoint reached the row', async () => {
    const dying = dyingAt(() => sent('send fund').length > 0)
    await expect(advanceOver(dying)).rejects.toThrow('process died')
    await setBack()
    now = DEPOSIT_REFUND_OPENS_AT - 5_000
    await advanceOver()
    expect(await row()).toMatchObject({ state: 'refunding_onchain', fundingTxid: 'fund-1' })
    expect(sent('sign funding').length).toBe(1)
  })
})

describe('a lockup refused before it was adopted', () => {
  it('is written with all it holds, and is not funded against when a hand sets the row to funded', async () => {
    atLockup = [{ txid: Txid.of('a'), vout: 0, value: 10_030, assets: [{}] }]
    await advanceOver()
    expect(await row()).toMatchObject({
      state: 'refused',
      failureReason: 'lockup funded on an asset vtxo a claim cannot spend: 10030 held, 0 spendable',
      onchainLockupValue: 10_030,
    })

    await driver.exec(`UPDATE send_onchain_swap SET state = 'funded', failure_reason = NULL`)
    await advanceOver()
    expect([(await row()).state, calls]).toEqual(['refused', ['refund a']])
  })
})

describe('an onchain send whose refund of the HTLC waits a delay', () => {
  const DELAY = 4 * 512
  const TERMS = {
    refundDelay: DELAY,
    claimDelay: 2 * DELAY,
    payoutPkScript: '',
    refundPkScript: '',
    maxNetworkFeeSats: 100,
  }

  beforeEach(async () => {
    await driver.exec('DELETE FROM send_onchain_swap_event; DELETE FROM send_onchain_swap')
    await store.insertQuote({ ...QUOTE, htlcLocktime: QUOTE.htlcLocktime - DELAY, unifiedHtlc: TERMS })
  })

  it('is funded while the delay is still one the operator accepts', async () => {
    boardingExitDelay = BoardingExitDelay.ofSeconds(DELAY)
    await funded()
  })

  it.each([
    ['asks a longer one', BoardingExitDelay.ofSeconds(DELAY + 512)],
    ['gives none', BoardingExitDelay.unusable()],
  ])('is refused with nothing signed, and its lockup handed back, once the operator %s', async (_, asked) => {
    boardingExitDelay = asked
    await advanceOver()
    expect(await row()).toMatchObject({
      state: 'refused',
      failureReason: 'refused to fund: Bitcoin HTLC does not meet the current boarding exit delay',
      fundingTx: null,
      refundOutcome: 'pushed',
    })
    expect(calls).toEqual(['refund a+b'])
  })
})

describe('a lockup another swap already took', () => {
  it('is not funded against and not handed back by this swap', async () => {
    isDepositOurs = false
    expect((await advanceOver()).step).toEqual({ kind: 'wait' })
    expect(await row()).toMatchObject({
      state: 'refused',
      failureReason: 'lockup already assigned to another swap',
      refundOutcome: null,
    })
    expect([calls, steps, atLockup]).toEqual([[], ['wait', 'refuse', 'wait'], LOCKUP])
  })

  it('is handed back, once, by a swap that holds it and is refused before anything was funded', async () => {
    await serviceOver(repository).advance(ID, t(now))
    now = DEPOSIT_REFUND_OPENS_AT - 5_000
    await advanceOver()
    await advanceOver()
    expect(await row()).toMatchObject({ state: 'refused', refundArkTxid: 'refund-tx', refundOutcome: 'pushed' })
    expect([calls, atLockup]).toEqual([['refund a+b'], []])
  })

  it('leaves a funding that would be sent again to a person, and neither funds nor hands the lockup back', async () => {
    diesAt = 'sign funding'
    await expect(advanceOver()).rejects.toThrow('process died')
    isDepositOurs = false
    steps = []
    await advanceOver()
    await advanceOver()
    expect(await row()).toMatchObject({ state: 'stuck', failureReason: 'lockup already assigned to another swap' })
    expect([steps, calls, atLockup]).toEqual([['halt', 'wait', 'wait'], [], LOCKUP])
  })
})

describe('an onchain send set back by hand to before its funding, with the funding out', () => {
  it('funds no second HTLC: the payout at the address is taken as the funding', async () => {
    await funded()
    const { payoutSats } = await row()
    await driver.exec(
      `UPDATE send_onchain_swap SET state = 'funded', funding_txid = NULL, funding_vout = NULL, funding_tx = NULL`,
    )
    atAddress = [{ txid: Txid.of('fund-1'), vout: 0, valueSats: payoutSats }]
    calls = []
    await advanceOver()
    expect([await row(), calls]).toEqual([
      expect.objectContaining({ state: 'awaiting_claim', fundingTxid: 'fund-1', fundingVout: 0 }),
      [],
    ])
  })
})

describe('an onchain send refused by hand after its HTLC went out', () => {
  const refuse = (): Promise<void> =>
    driver.exec(`UPDATE send_onchain_swap SET state = 'refused', failure_reason = 'refused by hand'`)

  beforeEach(async () => {
    await funded()
    await refuse()
    calls = []
    steps = []
  })

  it('is not handed its lockup back, and has the HTLC refunded when its time comes', async () => {
    await advanceOver()
    expect([(await row()).state, calls, steps]).toEqual(['refused', [], ['wait']])

    now = REFUND_OPENS_AT
    await advanceOver()
    expect([(await row()).state, sent('send refund').length]).toEqual(['refunding_onchain', 1])
  })

  it('has its lockup claimed when the client claims the HTLC', async () => {
    htlcSpend = CLAIM
    await advanceOver()
    expect([(await row()).state, calls]).toEqual(['claimed', ['claim a+b']])
  })

  it('has the HTLC refunded even after its lockup was handed back', async () => {
    await driver.exec(`UPDATE send_onchain_swap SET refund_outcome = 'pushed', refund_ark_txid = 'back'`)
    atLockup = []
    now = REFUND_OPENS_AT
    await advanceOver()
    expect([(await row()).state, sent('send refund').length]).toEqual(['refunding_onchain', 1])
  })

  it('is not handed its lockup back when the row lost the funding and the chain still shows it', async () => {
    const { payoutSats } = await row()
    await driver.exec(`UPDATE send_onchain_swap SET funding_txid = NULL, funding_vout = NULL, funding_tx = NULL`)
    atAddress = [{ txid: Txid.of('fund-1'), vout: 0, valueSats: payoutSats }]
    await expect(advanceOver()).rejects.toBeInstanceOf(RuleViolated)
    expect([(await row()).state, calls]).toEqual(['refused', []])

    atAddress = []
    await advanceOver()
    expect(calls).toEqual(['refund a+b'])
  })

  it('is seen as funded by the transaction the wallet has, when the row kept only what was signed', async () => {
    await driver.exec(`UPDATE send_onchain_swap SET funding_txid = NULL, funding_vout = NULL`)
    await advanceOver()
    expect([await row(), calls]).toEqual([
      expect.objectContaining({ state: 'awaiting_claim', fundingTxid: 'fund-1' }),
      [],
    ])
  })

  it('sends a signed funding no node has again only while every gate holds, and signs no other', async () => {
    await driver.exec(`UPDATE send_onchain_swap SET funding_txid = NULL, funding_vout = NULL`)
    onChain.clear()
    atLockup = []
    await advanceOver()
    expect([await row(), calls]).toEqual([
      expect.objectContaining({ state: 'stuck', failureReason: 'deposit_not_locked' }),
      [],
    ])

    await refuse()
    atLockup = [...LOCKUP]
    await advanceOver()
    expect([(await row()).state, calls]).toEqual(['awaiting_claim', ['send fund-1']])
  })
})
