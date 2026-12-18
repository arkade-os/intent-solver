import { describe, it, expect, vi } from 'vitest'
import { openArkadeBefore, shutdownHarness, type E2eArkade } from '../e2e/support/stack.js'

// The suite-lifecycle guards an e2e `beforeAll` and `afterAll` depend on, under `test/` like
// `e2eGroups.test.ts` so the merge gate covers them without a stack.
describe('a context opened against a setup deadline', () => {
  const context = () => {
    const close = vi.fn(async () => undefined)
    return { close, opened: { close } as unknown as E2eArkade }
  }

  it('is handed back when the deadline still has time', async () => {
    const { close, opened } = context()
    await expect(openArkadeBefore(AbortSignal.timeout(60_000), async () => opened)).resolves.toBe(opened)
    expect(close).not.toHaveBeenCalled()
  })

  it('closes itself and never reaches the caller when it arrives after the deadline', async () => {
    const { close, opened } = context()
    const expired = AbortSignal.abort(new Error('setup gave up'))
    await expect(openArkadeBefore(expired, async () => opened)).rejects.toThrow('setup gave up')
    expect(close).toHaveBeenCalledOnce()
  })
})

describe('a corridor harness torn down', () => {
  it('closes the store only once ingress has stopped and the service has drained', async () => {
    const order: string[] = []
    let drained = false
    await shutdownHarness({
      ingress: { stop: async () => void order.push('ingress') },
      service: {
        stop: async () => {
          await Promise.resolve()
          drained = true
          order.push('service')
        },
      },
      store: {
        close: async () => {
          expect(drained, 'a detached recovery read would land on closed SQLite').toBe(true)
          order.push('store')
        },
      },
    })
    expect(order).toEqual(['ingress', 'service', 'store'])
  })

  it('still drains the service before closing the store when stopping ingress throws', async () => {
    const order: string[] = []
    await expect(
      shutdownHarness({
        ingress: {
          stop: async () => {
            throw new Error('ingress did not stop')
          },
        },
        service: { stop: async () => void order.push('service') },
        store: { close: async () => void order.push('store') },
      }),
    ).rejects.toThrow('ingress did not stop')
    expect(order).toEqual(['service', 'store'])
  })
})
