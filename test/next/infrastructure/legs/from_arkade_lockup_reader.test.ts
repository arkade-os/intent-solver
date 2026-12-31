import { describe, expect, it } from 'vitest'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { SendSwapService } from '@arkade-os/solver-corridors/send/orchestrator.js'
import {
  Cover,
  FromArkadeLockupReader,
  type ClientLockupSettings,
} from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup_reader.js'
import { Quote } from '@arkade-os/solver-next/domain/swap/quote.js'
import type { ClientLockupContract, ClientLockupOutput, ClientLockups } from '@arkade-os/solver-next/ports/arkade.js'
import { fromToday, toToday, type TodaysOutput } from '../../application/support.js'
import { btc, d, quoted, SECRET, t } from '../../domain/support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

const NOW = 1_800_000_000
const REFUND_OPENS_AT = NOW + 100_000
const SWAP = quoted()

const CONTRACT: ClientLockupContract = {
  id: SWAP.id,
  outputScript: OutputScript.of('pk'),
  amountSats: 10_000,
  lockedSats: null,
  adopted: null,
  quotedAt: t(NOW),
  quotedRefundOpensAt: null,
  refundLocktime: REFUND_OPENS_AT,
  refundWithoutReceiverDelay: 4_096,
}
const output = (txid: string, value: number, more: Partial<ClientLockupOutput> = {}): ClientLockupOutput => ({
  txid: Txid.of(txid),
  vout: 0,
  value,
  ...more,
})

const ARKADE: ClientLockups = {
  available: async () => [],
  isClaimKeyCurrent: () => true,
  canClaimExpiredBatch: () => false,
  refundOpensAt: async () => t(REFUND_OPENS_AT),
  unilateralRefundDelay: () => d(4_096),
}
const LIGHTNING: ClientLockupSettings = {
  maxLockupOutputs: 1,
  maxLockupWait: d(900),
  isExpiryRequired: true,
  cover: Cover.AllOutputs,
  neededUntil: null,
}
const PLAIN: ClientLockupSettings = { ...LIGHTNING, isExpiryRequired: false, cover: Cover.PlainOutputs }
const legOn = (
  outputs: ClientLockupOutput[],
  contract = CONTRACT,
  canClaimExpiredBatch = false,
  keyStillOurs = true,
  settings = LIGHTNING,
) => {
  const arkade: ClientLockups = {
    ...ARKADE,
    available: async () => outputs,
    isClaimKeyCurrent: () => keyStillOurs,
    canClaimExpiredBatch: () => canClaimExpiredBatch,
  }
  return new FromArkadeLockupReader({ contract: async () => contract }, arkade, settings)
}
const adopted = (...outputs: ClientLockupOutput[]): ClientLockupContract => ({
  ...CONTRACT,
  lockedSats: 10_000,
  adopted: outputs.map(({ txid, vout, value }) => ({ txid, vout, value })),
})

const PENDING = { state: 'pending', sent: 'maybe', resend: 'unsafe' }
const ADOPTED_WHOLE = { state: 'locked', units: 10_000n, reference: 'a:0:10000' }

describe('a client lockup on Arkade', () => {
  it('reports everything held, and separately what a claim can spend', async () => {
    const plain = output('a', 6_000)
    const all = [plain, output('b', 4_000, { assets: [{}] })]
    expect(await legOn(all).read(SWAP)).toEqual({ heldSats: 10_000, spendableSats: [6_000], spendable: [plain], all })
  })

  it('reports an empty address as holding nothing', async () => {
    expect(await legOn([]).read(SWAP)).toEqual({ heldSats: 0, spendableSats: [], spendable: [], all: [] })
  })
})

describe('the moment a payment against the lockup must be over by', () => {
  const whole = output('a', 10_000)

  it('is the client refund when nothing expires sooner', async () => {
    expect(await legOn([whole], adopted(whole)).payDeadline(SWAP, t(REFUND_OPENS_AT), t(NOW))).toEqual(
      t(REFUND_OPENS_AT),
    )
  })

  it('is the batch expiry of the outputs that cover the amount, where that comes first', async () => {
    const soon = output('a', 10_000, { expiresAt: t(NOW + 5_000) })
    expect(await legOn([soon], adopted(soon)).payDeadline(SWAP, t(REFUND_OPENS_AT), t(NOW))).toEqual(t(NOW + 5_000))
    const later = output('b', 10_000, { expiresAt: t(NOW + 9_000) })
    expect(
      await legOn([soon, later], { ...CONTRACT, lockedSats: 10_000 }).payDeadline(SWAP, t(REFUND_OPENS_AT), t(NOW)),
    ).toEqual(t(NOW + 9_000))
  })

  it('ignores the batch expiry where a claim still works after it', async () => {
    const soon = output('a', 10_000, { expiresAt: t(NOW + 5_000) })
    expect(await legOn([soon], adopted(soon), true).payDeadline(SWAP, t(REFUND_OPENS_AT), t(NOW))).toEqual(
      t(REFUND_OPENS_AT),
    )
  })

  it.each([
    ['an adopted output is gone', [], adopted(whole)],
    ['an adopted output changed value', [output('a', 9_999)], adopted(whole)],
    ['an adopted output now carries assets', [output('a', 10_000, { assets: [{}] })], adopted(whole)],
    ['what was locked is not the amount', [whole], { ...adopted(whole), lockedSats: 9_999 }],
    ['nothing was adopted and nothing is there', [], CONTRACT],
  ])('is now, so that nothing is paid, when %s', async (_what, outputs, contract) => {
    expect(await legOn(outputs, contract).payDeadline(SWAP, t(REFUND_OPENS_AT), t(NOW))).toEqual(t(NOW))
  })
})

describe('a client lockup: what it shows the swap', () => {
  const fresh = quoted({ at: t(NOW), quote: Quote.of(t(NOW + 3_600), { fee: btc(10n), spreadBps: 0 }) })
  const funded = fresh.record('from', { state: 'locked', units: 10_000n }, t(NOW))
  const whole = output('a', 10_000)
  // Refunding alone takes 4,096 s, so the refund we quoted has to open sooner than that.
  const taken = { ...adopted(whole), quotedRefundOpensAt: t(NOW + 4_000) }

  it('is pending until exactly the amount is there, then locked', async () => {
    expect(await legOn([]).observe(fresh, t(NOW))).toEqual(PENDING)
    expect(await legOn([output('a', 4_000)]).observe(fresh, t(NOW))).toEqual(PENDING)
    expect(await legOn([whole]).observe(fresh, t(NOW))).toEqual(ADOPTED_WHOLE)
  })

  it('is unusable when it holds too much, saying what the client has to take back', async () => {
    expect(await legOn([output('a', 10_001)]).observe(fresh, t(NOW))).toEqual({
      state: 'unusable',
      reason: Reason.lockupOverfunded({ claimableSats: 10_001, amountSats: 10_000 }),
      units: 10_001n,
      reference: 'a:0:10001',
      sent: 'maybe',
    })
  })

  it('once adopted, is locked until the moment a payment against it must be over by', async () => {
    expect(await legOn([whole], taken).observe(funded, t(NOW))).toEqual({
      state: 'locked',
      units: 10_000n,
      refundOpensAt: t(REFUND_OPENS_AT),
    })
  })

  it.each([
    ['our claim key was rotated', taken, false, ReasonCode.KeyRotated],
    [
      'the client could refund alone before the quoted refund',
      adopted(whole),
      true,
      ReasonCode.UnilateralRefundTooEarly,
    ],
    ['less than the amount is locked', { ...taken, lockedSats: 9_999 }, true, ReasonCode.LockupInsufficient],
  ] as const)('is unusable when %s', async (_what, contract, keyStillOurs, code) => {
    expect(await legOn([whole], contract, false, keyStillOurs).observe(funded, t(NOW))).toEqual({
      state: 'unusable',
      reason: Reason.of(code),
      sent: 'maybe',
    })
  })

  it('shows no more than is still there, where the route counts only what a claim can spend', async () => {
    const leg = (outputs: ClientLockupOutput[], settings: ClientLockupSettings) =>
      legOn(outputs, taken, false, true, settings).observe(funded, t(NOW))
    expect(await leg([output('a', 4_000)], PLAIN)).toMatchObject({ units: 4_000n })
    expect(await leg([], PLAIN)).toEqual({ state: 'locked', units: 0n, refundOpensAt: t(NOW) })
    expect(await leg([output('a', 4_000)], LIGHTNING)).toMatchObject({ units: 10_000n, refundOpensAt: t(NOW) })
  })

  it('counts value on an output that carries assets as cover only where the route lets it', async () => {
    const withAssets = [output('a', 10_000, { assets: [{}] })]
    const legacy = { ...taken, adopted: null }
    const leg = (settings: ClientLockupSettings) =>
      new FromArkadeLockupReader(
        { contract: async () => legacy },
        { ...ARKADE, available: async () => withAssets },
        settings,
      )
    expect(await leg(LIGHTNING).observe(funded, t(NOW))).toMatchObject({
      units: 10_000n,
      refundOpensAt: t(REFUND_OPENS_AT),
    })
    expect(await leg(PLAIN).observe(funded, t(NOW))).toMatchObject({ units: 0n, refundOpensAt: t(NOW) })
  })

  it('waits only the longest wait where the quote need not expire, and refuses such a quote where it must', async () => {
    const open = quoted({ at: t(NOW), quote: Quote.of(null, { fee: btc(10n), spreadBps: 0 }) })
    const leg = (settings: ClientLockupSettings) => legOn([whole], CONTRACT, false, true, settings)
    expect(await leg(PLAIN).observe(open, t(NOW + 899))).toEqual(ADOPTED_WHOLE)
    expect(await leg(PLAIN).observe(open, t(NOW + 900))).toMatchObject({
      state: 'unusable',
      reason: Reason.of(ReasonCode.LockupArrivedLate),
      sent: 'maybe',
    })
    await expect(leg(LIGHTNING).observe(open, t(NOW))).rejects.toThrow('must expire')
  })

  it('does not adopt an output whose batch expires before a claim could last need it', async () => {
    const until = NOW + 50_000
    const leg = (outputs: ClientLockupOutput[], canClaimExpiredBatch = false) =>
      new FromArkadeLockupReader(
        { contract: async () => CONTRACT },
        { ...ARKADE, available: async () => outputs, canClaimExpiredBatch: () => canClaimExpiredBatch },
        { ...PLAIN, maxLockupOutputs: 4, neededUntil: async () => t(until) },
      )
    const lasting = output('a', 6_000, { expiresAt: t(until) })
    const early = [
      lasting,
      output('b', 3_000, { expiresAt: t(until - 1) }),
      output('c', 1_000, { expiresAt: t(until - 9) }),
    ]
    expect(await leg([lasting, output('b', 4_000)]).observe(fresh, t(NOW))).toEqual({
      state: 'locked',
      units: 10_000n,
      reference: `a:0:6000:${until},b:0:4000`,
    })
    expect(await leg(early).observe(fresh, t(NOW))).toEqual({
      state: 'unusable',
      reason: Reason.lockupExpiresTooSoon({ expiresAt: until - 9, neededUntil: until }),
      units: 10_000n,
      reference: `a:0:6000:${until},b:0:3000:${until - 1},c:0:1000:${until - 9}`,
      sent: 'maybe',
    })
    expect((await leg(early, true).observe(fresh, t(NOW))).state).toBe('locked')
  })

  it('is still read while the payment is in flight, and says nothing once it is claimed', async () => {
    const paying = funded.startFill(t(NOW))
    expect((await legOn([whole], taken).observe(paying, t(NOW))).state).toBe('locked')
    const paid = paying.record('to', { state: 'claimed', preimage: SECRET }, t(NOW))
    expect(await legOn([whole], taken).observe(paid, t(NOW))).toEqual({ state: 'unknown' })
  })
})

describe('the pay deadline against production', () => {
  const random = (seed: number) => () => {
    seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296
    return seed / 4_294_967_296
  }
  // Today's rule is a private method of the send service. It is called on a stand-in holding only what it reads.
  const today = SendSwapService.prototype as unknown as {
    payDeadline(this: unknown, row: unknown, refundDeadline: number): Promise<number>
    availableLockups: unknown
  }

  it('agrees on 5,000 random lockups', async () => {
    const next = random(20261127)
    const pick = <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]!
    const reached = new Set<string>()

    for (let i = 0; i < 5_000; i++) {
      const outputs = Array.from({ length: pick([0, 1, 1, 2, 3]) }, (_, n): TodaysOutput => ({
        txid: `tx${n}`,
        vout: 0,
        value: pick([10_000, 10_000, 6_000, 4_000, 9_999]),
        ...(next() < 0.1 ? { assets: [{}] } : {}),
        ...(next() < 0.6 ? { expiresAt: NOW + pick([1_000, 5_000, 200_000]) } : {}),
      }))
      const taken = next() < 0.6 ? outputs.filter(() => next() < 0.8) : null
      const lockupOutpoints =
        taken === null || taken.length === 0
          ? null
          : taken.map(({ txid, vout, value }) => ({
              txid: Txid.of(txid),
              vout,
              value: next() < 0.95 ? value : value + 1,
            }))
      const lockedSats = pick([null, 10_000, 10_000, 10_000, 9_999])
      const batchReady = next() < 0.4
      const swept: TodaysOutput[] =
        next() < 0.3 ? [output('tx0', 10_000), output('swept', pick([10_000, 4_000]))].map(toToday) : []
      const network = pick(['regtest', 'mutinynet', 'bitcoin'])

      const row = {
        pkScript: 'pk',
        amountSats: 10_000,
        lockupValue: lockedSats,
        lockupOutpoints: lockupOutpoints && JSON.stringify(lockupOutpoints),
      }
      const service = {
        deps: { arkade: { findLockups: async () => outputs, findSweptLockups: async () => swept }, network },
        now: () => NOW,
        batchClaimReady: () => batchReady,
        availableLockups: today.availableLockups,
      }
      const expected = await today.payDeadline.call(service, row, REFUND_OPENS_AT)

      const contract = { ...CONTRACT, lockedSats, adopted: lockupOutpoints }
      const canClaimExpiredBatch = network === 'regtest' || (batchReady && lockupOutpoints !== null)
      const reachable =
        batchReady && lockupOutpoints !== null
          ? [...outputs, ...swept.filter((late) => !outputs.some((seen) => seen.txid === late.txid))]
          : outputs
      const deadline = await legOn(reachable.map(fromToday), contract, canClaimExpiredBatch).payDeadline(
        SWAP,
        t(REFUND_OPENS_AT),
        t(NOW),
      )
      const ours = deadline.toUnixSeconds()
      if (ours !== expected) {
        throw new Error(
          `lockup ${i}: ours ${ours}, today ${expected}: ${JSON.stringify({ row, outputs, batchReady, network })}`,
        )
      }
      reached.add(ours === NOW ? 'now' : ours === REFUND_OPENS_AT ? 'refund' : 'batch')
    }
    expect([...reached].sort()).toEqual(['batch', 'now', 'refund'])
  }, 30_000)
})
