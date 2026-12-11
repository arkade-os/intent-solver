import { describe, it, expect, vi } from 'vitest'
import { openArkadeBefore, type E2eArkade } from '../e2e/support/stack.js'

/**
 * The setup guard an e2e `beforeAll` depends on, tested under `test/` rather than `test/e2e/` —
 * like `e2eGroups.test.ts` — so the merge gate runs it without standing a stack up.
 */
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
