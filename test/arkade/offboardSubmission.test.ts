import { RestArkProvider } from '@arkade-os/sdk'
import { TimedArkadeProvider } from '@arkade-os/solver-arkade/arkade/latencyProviders.js'
import {
  OffboardObservedArkadeProvider,
  OffboardRejectedBeforeForfeits,
} from '@arkade-os/solver-arkade/arkade/offboardSubmission.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

const gate = () => {
  let release!: () => void
  const pending = new Promise<void>((resolve) => (release = resolve))
  return { pending, release }
}

afterEach(() => vi.restoreAllMocks())

describe.each([OffboardObservedArkadeProvider, TimedArkadeProvider])('%s', (Provider) => {
  const failure = new Error('failed to create commitment tx')
  const reject = async () => {
    throw failure
  }
  const setup = () => ({
    provider: new Provider('http://arkd.test'),
    submit: vi.spyOn(RestArkProvider.prototype, 'submitSignedForfeitTxs').mockResolvedValue(undefined),
  })

  it('certifies the observed rejection without forfeits and preserves successful results', async () => {
    const { provider, submit } = setup()
    const observed = provider.observeOffboardSubmission
    const rejected = observed(reject)
    await expect(rejected).rejects.toBeInstanceOf(OffboardRejectedBeforeForfeits)
    await expect(rejected).rejects.toMatchObject({ message: failure.message, cause: failure })
    await expect(observed(async () => 'commitment')).resolves.toBe('commitment')
    expect(submit).not.toHaveBeenCalled()
  })

  it('preserves an ambiguous provider failure after starting the signed request', async () => {
    const { provider, submit } = setup()
    submit.mockRejectedValue(failure)
    await expect(
      provider.observeOffboardSubmission(() => provider.submitSignedForfeitTxs(['signed-forfeit'])),
    ).rejects.toBe(failure)
    expect(submit).toHaveBeenCalledExactlyOnceWith(['signed-forfeit'])
  })

  it('does not forward escaped callbacks after the observed rejection', async () => {
    const { provider, submit } = setup()
    const escaped = gate()
    let late!: Promise<void>
    const observed = provider.observeOffboardSubmission(async () => {
      late = escaped.pending.then(() => provider.submitSignedForfeitTxs(['late-forfeit']))
      return reject()
    })
    await expect(observed).rejects.toBeInstanceOf(OffboardRejectedBeforeForfeits)
    escaped.release()
    await expect(late).rejects.toThrow('already ended')
    expect(submit).not.toHaveBeenCalled()
    await provider.submitSignedForfeitTxs(['ordinary-forfeit'])
    expect(submit).toHaveBeenCalledExactlyOnceWith(['ordinary-forfeit'])
  })

  it('fails closed across overlapping and out-of-scope dispatch', async () => {
    const { provider, submit } = setup()
    const first = gate()
    const second = gate()
    const send = async (pending: Promise<void>) => {
      await pending
      return reject()
    }
    const one = provider.observeOffboardSubmission(() => send(first.pending))
    const two = provider.observeOffboardSubmission(() => send(second.pending))
    await provider.submitSignedForfeitTxs(['unscoped-forfeit'])
    first.release()
    second.release()
    await Promise.all([expect(one).rejects.toBe(failure), expect(two).rejects.toBe(failure)])
    expect(submit).toHaveBeenCalledExactlyOnceWith(['unscoped-forfeit'])
    await expect(provider.observeOffboardSubmission(reject)).rejects.toBeInstanceOf(OffboardRejectedBeforeForfeits)
  })

  it('does not certify while an earlier signed request is still in flight', async () => {
    const { provider, submit } = setup()
    const network = gate()
    submit.mockReturnValue(network.pending)
    const request = provider.submitSignedForfeitTxs(['earlier-forfeit'])
    await expect(provider.observeOffboardSubmission(reject)).rejects.toBe(failure)
    network.release()
    await request
    await expect(provider.observeOffboardSubmission(reject)).rejects.toBeInstanceOf(OffboardRejectedBeforeForfeits)
  })

  it('does not accept an inner certificate after an outer handoff', async () => {
    const { provider } = setup()
    const otherProvider = new Provider('http://other-arkd.test')
    const observed = provider.observeOffboardSubmission(async () => {
      await provider.submitSignedForfeitTxs(['outer-forfeit'])
      return otherProvider.observeOffboardSubmission(reject)
    })
    await expect(observed).rejects.not.toBeInstanceOf(OffboardRejectedBeforeForfeits)
    await expect(observed).rejects.toThrow(failure.message)
  })
})
