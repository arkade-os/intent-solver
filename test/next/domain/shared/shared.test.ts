import { describe, expect, it } from 'vitest'
import { Amount } from '@arkade-os/solver-next/domain/shared/amount.js'
import { Asset } from '@arkade-os/solver-next/domain/shared/asset.js'
import { checkBps } from '@arkade-os/solver-next/domain/shared/bps.js'
import { Endpoint, Rail } from '@arkade-os/solver-next/domain/shared/endpoint.js'
import {
  DomainError,
  EmptyValue,
  ErrorCode,
  ErrorKind,
  InvalidDuration,
  InvalidFeeRate,
  InvalidTimestamp,
  InvalidValue,
  NegativeAmount,
} from '@arkade-os/solver-next/domain/shared/error.js'
import { FeeRate } from '@arkade-os/solver-next/domain/shared/fee_rate.js'
import { RfqId, SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { Duration, Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'

const BTC = Asset.BTC
const USDT = Asset.of('usdt')
const sats = (units: bigint) => Amount.of(BTC, units)

describe('Amount', () => {
  it('adds, subtracts and compares within one asset', () => {
    expect(sats(5n).plus(sats(7n)).units).toBe(12n)
    expect(sats(7n).minus(sats(5n)).units).toBe(2n)
    expect(sats(7n).minus(sats(7n)).isZero).toBe(true)
    expect([sats(7n).gt(sats(7n)), sats(7n).gte(sats(7n)), sats(8n).gt(sats(7n))]).toEqual([false, true, true])
    expect(sats(7n).equals(sats(7n))).toBe(true)
    expect(Amount.zero(BTC).equals(sats(0n))).toBe(true)
  })

  it('is never negative, by construction or by subtraction', () => {
    expect(() => sats(-1n)).toThrow(NegativeAmount)
    expect(() => sats(5n).minus(sats(6n))).toThrow(NegativeAmount)
  })

  it('refuses to combine two assets, and does not call them equal', () => {
    const other = Amount.of(USDT, 5n)
    for (const combine of [() => sats(5n).plus(other), () => sats(5n).minus(other), () => sats(5n).gte(other)]) {
      expect(combine).toThrow('cannot combine BTC with usdt')
    }
    expect(sats(5n).equals(other)).toBe(false)
  })

  it('holds amounts a number would round', () => {
    const big = 123456789012345678901234567890n
    expect(Amount.of(USDT, big).plus(Amount.of(USDT, 1n)).units).toBe(big + 1n)
  })
})

describe('Asset and ids', () => {
  it('refuse an empty string and keep the spelling they were given', () => {
    for (const make of [Asset.of, SwapId.of, RfqId.of, Txid.of, OutputScript.of]) {
      expect(() => make('')).toThrow(EmptyValue)
    }
    expect(Asset.of('BTC')).not.toBe(Asset.of('btc'))
  })
})

describe('Endpoint', () => {
  it('is one asset on one rail, named rail:asset', () => {
    const arkade = Endpoint.of(Rail.Arkade, BTC)
    expect(arkade.key).toBe('arkade:BTC')
    expect(arkade.equals(Endpoint.of(Rail.Arkade, BTC))).toBe(true)
    expect(arkade.equals(Endpoint.of(Rail.Lightning, BTC))).toBe(false)
    expect(arkade.equals(Endpoint.of(Rail.Arkade, USDT))).toBe(false)
  })
})

describe('checkBps', () => {
  it('takes whole basis points from 0 to 9999, never the whole amount', () => {
    expect([checkBps('fee', 0), checkBps('fee', 9_999)]).toEqual([0, 9_999])
    for (const bad of [-1, 1.5, 10_000, Number.NaN]) {
      expect(() => checkBps('fee', bad)).toThrow('fee must be 0..9999 bps')
    }
  })
})

describe('FeeRate', () => {
  it('is any finite number of sats per vbyte that is not negative', () => {
    expect([0, 0.1, 96.6].map((value) => FeeRate.satsPerVbyte(value).toSatsPerVbyte())).toEqual([0, 0.1, 96.6])
    for (const bad of [-0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => FeeRate.satsPerVbyte(bad)).toThrow(InvalidFeeRate)
    }
  })

  it('pays whole sats, rounded up', () => {
    expect(FeeRate.satsPerVbyte(1.01).feeSats(100)).toBe(101)
    expect(FeeRate.satsPerVbyte(1.001).feeSats(100)).toBe(101)
  })
})

describe('Timestamp and Duration', () => {
  it('are whole, non-negative, safe numbers of seconds', () => {
    expect(Timestamp.ofUnixSeconds(1_800_000_000).toUnixSeconds()).toBe(1_800_000_000)
    for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => Timestamp.ofUnixSeconds(bad)).toThrow(InvalidTimestamp)
      expect(() => Duration.seconds(bad)).toThrow(InvalidDuration)
    }
  })

  it('cut a moment from outside to whole seconds, and take none that is unusable', () => {
    expect(Timestamp.ofUntrustedSeconds(9_000.9)).toEqual(Timestamp.ofUnixSeconds(9_000))
    for (const bad of [null, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, 1e300]) {
      expect(Timestamp.ofUntrustedSeconds(bad)).toBeNull()
    }
  })

  it('never hold a negative result', () => {
    const [early, late] = [Timestamp.ofUnixSeconds(100), Timestamp.ofUnixSeconds(160)]
    const [minute, hour] = [Duration.minutes(1), Duration.hours(1)]
    expect(early.until(late)).toEqual(minute)
    expect(late.since(late)).toEqual(Duration.ZERO)
    expect(hour.minus(minute)).toEqual(Duration.minutes(59))
    expect(minute.times(60)).toEqual(hour)
    expect(() => early.since(late)).toThrow(InvalidDuration)
    expect(() => late.until(early)).toThrow(InvalidDuration)
    expect(() => minute.minus(hour)).toThrow(InvalidDuration)
    expect(() => early.minus(hour)).toThrow(InvalidTimestamp)
    for (const bad of [-1, 0.01, Number.NaN]) {
      expect(() => minute.times(bad)).toThrow(InvalidDuration)
    }
  })

  it('moves by durations and picks the earliest', () => {
    const at = Timestamp.ofUnixSeconds(1_000)
    const [minute, hour] = [Duration.minutes(1), Duration.hours(1)]
    expect(at.plus(minute).plus(hour).toUnixSeconds()).toBe(4_660)
    expect(Timestamp.ofUnixSeconds(5_000).minus(minute).minus(hour).toUnixSeconds()).toBe(1_340)
    expect(Timestamp.earliest(Timestamp.ofUnixSeconds(5_000), at)).toEqual(at)
    expect(Timestamp.ofUnixSeconds(5_000).since(at)).toEqual(Duration.seconds(4_000))
  })

  it('compares strictly unless the name says otherwise', () => {
    const [early, late] = [Timestamp.ofUnixSeconds(1), Timestamp.ofUnixSeconds(2)]
    expect([early.isBefore(late), early.isBefore(early), late.isAfter(early), late.isAfter(late)]).toEqual([
      true,
      false,
      true,
      false,
    ])
    expect([early.isAtOrAfter(early), early.isAtOrAfter(late), early.equals(early)]).toEqual([true, false, true])
    expect([early.isAtOrBefore(early), late.isAtOrBefore(early)]).toEqual([true, false])
    const [short, long] = [Duration.seconds(1), Duration.seconds(2)]
    expect([short.isShorterThan(long), short.isShorterThan(short), long.isLongerThan(long)]).toEqual([
      true,
      false,
      false,
    ])
    expect([short.isAtMost(short), long.isAtMost(short), short.isAtLeast(short), short.isAtLeast(long)]).toEqual([
      true,
      false,
      true,
      false,
    ])
  })

  it('counts in units of seconds', () => {
    expect([Duration.minutes(2), Duration.hours(1), Duration.days(1)].map((d) => d.toSeconds())).toEqual([
      120, 3_600, 86_400,
    ])
    expect(Duration.minutes(2).times(3).minus(Duration.ZERO).equals(Duration.minutes(6))).toBe(true)
  })
})

describe('DomainError', () => {
  it('is caught by class and carries a code and its own name', () => {
    const error = (() => {
      try {
        sats(-1n)
      } catch (caught) {
        return caught
      }
    })()
    expect(error).toBeInstanceOf(DomainError)
    expect(error).toBeInstanceOf(InvalidValue)
    expect(error).toMatchObject({ code: ErrorCode.NegativeAmount, kind: ErrorKind.Invalid, name: 'NegativeAmount' })
  })
})
