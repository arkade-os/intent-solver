import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { registerRebalanceRoutes } from '../../packages/solver-app/src/admin/routes/rebalance.js'

const transfer = {
  id: 'q1',
  poolId: 'rail:shared',
  state: 'quoted',
  deposit: { kind: 'onchain', destination: 'private-destination', data: { secret: 'secret' } },
  routeData: { secret: 'secret' },
  netSats: 100,
  feeSats: 5,
  debitSats: 105,
}
const setup = () => {
  const service = {
    overview: vi.fn().mockResolvedValue({ pools: [], policy: {}, transfers: [transfer] }),
    transfersPage: vi.fn().mockResolvedValue({ transfers: [transfer], nextCursor: null }),
    quote: vi.fn().mockResolvedValue(transfer),
    submit: vi.fn().mockResolvedValue(transfer),
    cancel: vi.fn().mockResolvedValue(transfer),
    failedSendRecoveryStatus: vi.fn(),
    resolveFailedSend: vi.fn(),
    setPolicy: vi.fn().mockResolvedValue({ enabled: false }),
    tick: vi.fn(),
  }
  const recordAction = vi.fn().mockResolvedValue(undefined)
  const app = new Hono()
  registerRebalanceRoutes(app, { services: { rebalance: service, adminStore: { recordAction } } } as never)
  const post = (action: string, body: unknown) =>
    app.request(`/api/rebalance/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  return { service, recordAction, app, post }
}

describe('rebalance administration', () => {
  it('reads status without ticking or spending and strips private route data', async () => {
    const { app, service } = setup()
    const response = await app.request('/api/rebalance')
    expect(response.status).toBe(200)
    expect(await response.text()).not.toMatch(/private-destination|secret|routeData/)
    expect(service.tick).not.toHaveBeenCalled()
    expect(service.submit).not.toHaveBeenCalled()
  })
  it('pages safe transfer summaries and rejects malformed page requests', async () => {
    const { app, service } = setup()
    const cursor = Buffer.from(JSON.stringify([100, 'q1'])).toString('base64url')
    const response = await app.request(`/api/rebalance/transfers?limit=20&before=${cursor}`)
    expect(response.status).toBe(200)
    expect(service.transfersPage).toHaveBeenCalledWith(20, { createdAt: 100, id: 'q1' })
    expect(await response.text()).not.toMatch(/private-destination|secret|routeData/)
    for (const query of ['limit=0', 'limit=101', 'limit=1.5', 'before=bad', 'before=%21%21%21']) {
      expect((await app.request(`/api/rebalance/transfers?${query}`)).status).toBe(400)
    }
    expect(service.transfersPage).toHaveBeenCalledTimes(1)
  })
  it.each(['submit', 'cancel', 'policy', 'resolve-failed-send'])(
    'requires explicit confirmation for %s',
    async (action) => {
      const { post, service, recordAction } = setup()
      const payload = action === 'policy' ? { policy: {} } : { id: 'q1' }
      const detail = 'Review the transfer and confirm it before sending.'
      for (const confirm of [undefined, 'different-confirmation']) {
        const response = await post(action, { ...payload, confirm })
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ message: detail })
      }
      expect(service.submit).not.toHaveBeenCalled()
      expect(service.cancel).not.toHaveBeenCalled()
      expect(service.resolveFailedSend).not.toHaveBeenCalled()
      expect(service.setPolicy).not.toHaveBeenCalled()
      expect(recordAction).toHaveBeenCalledTimes(2)
      for (const [entry] of recordAction.mock.calls) expect(entry).toMatchObject({ outcome: 'error', detail })
    },
  )

  it('tells the console when the original send lacks wallet proof', async () => {
    const { app, service } = setup()
    const stuck = { ...transfer, state: 'needs_reconciliation' }
    service.failedSendRecoveryStatus.mockReturnValue('wallet-proof-missing')
    service.overview.mockResolvedValue({ pools: [], policy: {}, transfers: [stuck] })
    service.transfersPage.mockResolvedValue({ transfers: [stuck], nextCursor: null })
    for (const path of ['/api/rebalance', '/api/rebalance/transfers']) {
      const { transfers } = (await (await app.request(path)).json()) as { transfers: unknown[] }
      expect(transfers[0]).toMatchObject({ failedSendResolutionBlocked: 'wallet-proof-missing' })
      expect(transfers[0]).not.toHaveProperty('failedSendResolutionAvailable')
    }
    expect(service.resolveFailedSend).not.toHaveBeenCalled()
  })

  it.each([
    {
      proof: {
        confirmedAt: 123,
        kind: 'arkade-round-failed-before-commitment',
        roundId: 'round',
        registrationId: 'private-id',
        proofTxid: 'private-proof',
      },
      summary: { confirmedAt: 123, roundId: 'round' },
    },
    {
      proof: {
        confirmedAt: 123,
        kind: 'arkade-wallet-stopped-before-forfeits',
        forfeitInput: { txid: 'private-proof', vout: 0 },
      },
      summary: { confirmedAt: 123, kind: 'arkade-wallet-stopped-before-forfeits' },
    },
  ])('publishes the safe failed send summary for $proof.kind', async ({ proof, summary }) => {
    const { app, post, service, recordAction } = setup()
    const stuck = { ...transfer, state: 'needs_reconciliation' }
    service.failedSendRecoveryStatus.mockReturnValue('available')
    service.overview.mockResolvedValue({ pools: [], policy: {}, transfers: [stuck] })
    expect(await (await app.request('/api/rebalance')).json()).toMatchObject({
      transfers: [{ failedSendResolutionAvailable: true }],
    })
    expect((await post('resolve-failed-send', { id: 'q1', confirm: 'q1', force: true })).status).toBe(400)
    expect(service.resolveFailedSend).not.toHaveBeenCalled()
    service.resolveFailedSend.mockResolvedValue({
      ...stuck,
      state: 'failed',
      failedSendWalletInput: { txid: 'private-input', vout: 0 },
      failedSendResolution: proof,
    })
    const response = await post('resolve-failed-send', { id: 'q1', confirm: 'q1' })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({
      result: { state: 'failed', failedSendResolution: summary },
    })
    expect(JSON.stringify(body)).not.toMatch(/private-id|private-proof|private-input/)
    expect(JSON.stringify(recordAction.mock.calls)).not.toMatch(/private-id|private-proof|private-input/)
    expect(recordAction).toHaveBeenLastCalledWith({
      action: 'rebalance-resolve-failed-send',
      target: 'q1',
      params: JSON.stringify(summary),
      outcome: 'ok',
      detail: 'confirmed unfunded; source reservation released',
    })
  })
  it('rejects arbitrary destinations before preparing a deposit', async () => {
    const { post, service } = setup()
    expect(
      (
        await post('quote', {
          poolId: 'rail:shared',
          amount: '100',
          requestKey: '11111111-1111-4111-8111-111111111111',
          destination: 'address',
        })
      ).status,
    ).toBe(400)
    expect(service.quote).not.toHaveBeenCalled()
  })
  it('parses amount and audits only summaries', async () => {
    const { post, service, recordAction } = setup()
    const response = await post('quote', {
      poolId: 'rail:shared',
      amount: '100',
      requestKey: '11111111-1111-4111-8111-111111111111',
    })
    expect(response.status).toBe(200)
    expect(service.quote).toHaveBeenCalledWith(expect.objectContaining({ amountSats: 100 }))
    expect(JSON.stringify(recordAction.mock.calls)).not.toMatch(/private-destination|secret|routeData/)
  })
  it('passes only an explicit pending transfer ID through quote and submit', async () => {
    const { post, service } = setup()
    const pendingId = '22222222-2222-4222-8222-222222222222'
    service.quote.mockResolvedValue({ ...transfer, overridePendingIds: [pendingId] })
    const quote = await post('quote', {
      poolId: 'rail:shared',
      amount: '100',
      requestKey: '11111111-1111-4111-8111-111111111111',
      overridePendingIds: [pendingId],
    })
    expect(quote.status).toBe(200)
    expect(service.quote).toHaveBeenCalledWith(expect.objectContaining({ overridePendingIds: [pendingId] }))
    expect(((await quote.json()) as { result: { overridePendingIds?: string[] } }).result.overridePendingIds).toEqual([
      pendingId,
    ])
    const submit = await post('submit', { id: 'q1', confirm: 'q1', overridePendingIds: [pendingId] })
    expect(submit.status).toBe(200)
    expect(service.submit).toHaveBeenCalledWith('q1', [pendingId])
    for (const invalid of [[], [pendingId, pendingId], ['bad'], 'bad']) {
      expect(
        (
          await post('quote', {
            poolId: 'rail:shared',
            amount: '100',
            requestKey: '11111111-1111-4111-8111-111111111111',
            overridePendingIds: invalid,
          })
        ).status,
      ).toBe(400)
    }
  })
  it('returns safe transfer evidence for the history and quote review', async () => {
    const { app, service } = setup()
    const fundingTxid = 'ab'.repeat(32)
    const sourceTxid = 'cd'.repeat(32)
    const destination = `bc1q${'q'.repeat(38)}`
    service.overview.mockResolvedValue({
      pools: [],
      policy: {},
      transfers: [
        {
          ...transfer,
          chargedAt: 100,
          fundingTxid,
          receivingFeeAllowanceSats: 1000,
          inputs: [
            { txid: sourceTxid, vout: 2, value: 5000 },
            { txid: 'secret', vout: -1, value: 1 },
          ],
          deposit: {
            ...transfer.deposit,
            destination,
            amountSats: 103,
            netSats: 100,
            feeSats: 3,
            paymentHash: 'secret',
          },
        },
      ],
    } as never)
    const response = await app.request('/api/rebalance')
    const body = (await response.json()) as { transfers: Record<string, unknown>[] }
    expect(body.transfers[0]).toMatchObject({
      chargedAt: 100,
      fundingTxid,
      receivingFeeAllowanceSats: 1000,
      inputs: [{ txid: sourceTxid, vout: 2 }],
      deposit: { kind: 'onchain', destination, amountSats: 103, netSats: 100, feeSats: 3 },
    })
    expect(JSON.stringify(body)).not.toMatch(/secret|paymentHash|routeData|"value"/)
  })
  it('never exposes a Lightning invoice or private transfer failure in the summary', async () => {
    const { app, service } = setup()
    service.overview.mockResolvedValue({
      pools: [],
      policy: {},
      transfers: [
        {
          ...transfer,
          error: 'secret Lightning invoice lnbc1private',
          fundingTxid: 'secret',
          deposit: { ...transfer.deposit, kind: 'lightning', destination: 'lnbc1private', paymentHash: 'secret' },
        },
      ],
    } as never)
    const response = await app.request('/api/rebalance')
    const body = (await response.json()) as { transfers: Record<string, unknown>[] }
    expect(body.transfers[0]?.deposit).toEqual({ kind: 'lightning' })
    expect(body.transfers[0]?.error).toContain('needs checking')
    expect(JSON.stringify(body)).not.toMatch(/lnbc1private|secret|paymentHash|routeData/)
  })
  it('explains an uncertain commitment and returns only safe funding check evidence', async () => {
    const { app, service } = setup()
    const fundingCheck = { checkedAt: 180, matchingOutputs: 0, sourceInputsFound: 21, sourceInputsUnspent: 21 }
    const uncertain = {
      ...transfer,
      state: 'needs_reconciliation',
      inputs: Array.from({ length: 21 }, (_, vout) => ({ txid: 'ab'.repeat(32), vout })),
      error: 'failed to create commitment tx: rpc error: code = Unknown desc = no coin selection possible; secret',
      fundingCheck: { ...fundingCheck, internal: 'secret' },
    }
    service.transfersPage.mockResolvedValue({
      nextCursor: null,
      transfers: [
        uncertain,
        {
          ...uncertain,
          submissionError: uncertain.error,
          error: 'indexer read failed; secret',
          fundingCheck: { ...fundingCheck, sourceInputsUnspent: 22 },
        },
      ],
    })
    const response = await app.request('/api/rebalance/transfers')
    const body = (await response.json()) as { transfers: Record<string, unknown>[] }
    expect(body.transfers[0]).toMatchObject({
      error: 'Arkade could not select coins to build the Bitcoin commitment transaction.',
      fundingCheck,
    })
    expect(body.transfers[0]?.fundingCheck).toEqual(fundingCheck)
    expect(body.transfers[1]?.error).toBe(body.transfers[0]?.error)
    expect(body.transfers[1]?.fundingCheck).toBeUndefined()
    expect(JSON.stringify(body)).not.toMatch(/secret|rpc error|submissionError/)
  })
  it.each(['0', '1000'])('accepts a manual receiving allowance of %s sats', async (allowance) => {
    const { post, service } = setup()
    const response = await post('quote', {
      poolId: 'rail:shared',
      amount: '2000000',
      requestKey: '11111111-1111-4111-8111-111111111111',
      receivingFeeAllowanceSats: allowance,
    })
    expect(response.status).toBe(200)
    expect(service.quote).toHaveBeenCalledWith(
      expect.objectContaining({
        amountSats: 2_000_000,
        receivingFeeAllowanceSats: Number(allowance),
      }),
    )
  })
  it.each(['-1', '1.5', '9007199254740992', 1000])('rejects an invalid receiving allowance %s', async (allowance) => {
    const { post, service } = setup()
    const response = await post('quote', {
      poolId: 'rail:shared',
      amount: '100',
      requestKey: '11111111-1111-4111-8111-111111111111',
      receivingFeeAllowanceSats: allowance,
    })
    expect(response.status).toBe(400)
    expect(((await response.json()) as { message: string }).message).toContain('receiving fee allowance')
    expect(service.quote).not.toHaveBeenCalled()
  })
  it('explains a safe refusal category without exposing the route error', async () => {
    const { post, service, recordAction } = setup()
    service.quote.mockRejectedValue(new Error('insufficient unreserved asset-free source inventory; secret invoice'))
    const response = await post('quote', {
      poolId: 'rail:shared',
      amount: '2000000',
      requestKey: '11111111-1111-4111-8111-111111111111',
    })
    expect(((await response.json()) as { message: string }).message).toContain('Available Arkade funds')
    expect(JSON.stringify(recordAction.mock.calls)).not.toContain('secret')
  })
  it('audits an unknown confirmed submit without leaking the error', async () => {
    const { post, service, recordAction } = setup()
    service.submit.mockRejectedValue(new Error('secret transport credentials'))
    const response = await post('submit', { id: 'unknown', confirm: 'unknown' })
    expect(response.status).toBe(400)
    expect(recordAction).toHaveBeenCalledWith(expect.objectContaining({ target: 'unknown', outcome: 'error' }))
    expect(await response.text()).not.toContain('secret')
    expect(JSON.stringify(recordAction.mock.calls)).not.toContain('secret')
  })
  it.each([
    ['source selection cannot cover this transfer within the 50 input limit', 'input limit'],
    ['TX_TOO_LARGE: proof weight exceeds limit', 'transaction size'],
  ])('explains the selection refusal %s without leaking details', async (error, expected) => {
    const { post, service, recordAction } = setup()
    service.quote.mockRejectedValue(new Error(`${error}; secret invoice`))
    const response = await post('quote', {
      poolId: 'rail:shared',
      amount: '2000000',
      requestKey: '11111111-1111-4111-8111-111111111111',
    })
    expect(response.status).toBe(400)
    const message = ((await response.json()) as { message: string }).message
    expect(message).toContain(expected)
    expect(message).not.toContain('secret')
    expect(JSON.stringify(recordAction.mock.calls)).not.toContain('secret')
  })
})
