import { describe, it, expect, vi } from 'vitest'
import { openArkadeBefore, shutdownHarness, type E2eArkade } from '../e2e/support/stack.js'

describe('opening an E2E wallet', () => {
  it.each([false, true])('closes a late context only when the deadline expired (%s)', async (expired) => {
    const close = vi.fn(async () => undefined)
    const wallet = { close } as unknown as E2eArkade
    const signal = expired ? AbortSignal.abort(new Error('setup gave up')) : new AbortController().signal
    const opening = openArkadeBefore(signal, async () => wallet)
    if (expired) await expect(opening).rejects.toThrow('setup gave up')
    else await expect(opening).resolves.toBe(wallet)
    expect(close).toHaveBeenCalledTimes(expired ? 1 : 0)
  })
})

describe('closing an E2E corridor', () => {
  it.each([false, true])('drains the service before closing SQLite even if ingress fails (%s)', async (fails) => {
    const order: string[] = []
    const closing = shutdownHarness({
      ingress: {
        stop: async () => {
          order.push('ingress')
          if (fails) throw new Error('ingress did not stop')
        },
      },
      service: {
        stop: async () => {
          await Promise.resolve()
          order.push('service')
        },
      },
      store: { close: async () => void order.push('store') },
    })
    if (fails) await expect(closing).rejects.toThrow('ingress did not stop')
    else await closing
    expect(order).toEqual(['ingress', 'service', 'store'])
  })
})
