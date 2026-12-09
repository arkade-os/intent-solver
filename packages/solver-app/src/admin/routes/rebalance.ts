import type { Hono } from 'hono'
import type { RebalanceTransfer } from '@arkade-os/solver-core/ports/rebalance.js'
import type { AdminDeps } from '../server.js'
import type { FailedSendRecoveryStatus } from '../../ops/rebalance.js'
import { parseWholeSats } from '../../ops/fundSources.js'
import { parseTransferCursor } from '../../ops/rebalanceStore.js'

const txid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)
const whole = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
const address = (value: string): boolean =>
  /^(?:[13mn2][a-km-zA-HJ-NP-Z1-9]{25,34}|(?:bc|tb|bcrt)1[ac-hj-np-z02-9]{11,87})$/i.test(value)
const refusalMessage = (error: unknown, fallback: string): string => {
  const message = error instanceof Error ? error.message : String(error)
  if (/failed to create commitment tx/i.test(message) && /no coin selection possible/i.test(message))
    return 'Arkade could not select coins to build the Bitcoin commitment transaction.'
  if (/50 input limit/i.test(message))
    return 'Available Arkade funds cannot cover this transfer within the input limit. Try a smaller amount.'
  if (/TX_TOO_LARGE|proof.?weight|transaction.*(?:too large|weight.*(?:limit|exceed))/i.test(message))
    return 'Arkade rejected the transaction size. Check the transfer status before trying a smaller amount.'
  if (/insufficient.*(inventory|funds)|insufficient surplus|source reserve or outstanding payouts/i.test(message))
    return 'Available Arkade funds cannot cover this transfer and outstanding payouts. Try a smaller amount.'
  if (/active rebalance transfer/i.test(message))
    return 'Another transfer is still in progress. Check its status before starting a new transfer.'
  if (
    new Set([
      'Select exactly one pending transfer to override.',
      'Balance attribution is still catching up after an overlapping transfer. Wait for a fresh checkpoint.',
      'The transfer being overridden has changed. Review a fresh quote.',
      'Another transfer is still in progress. Check its status or explicitly review one more transfer.',
      'The pending transfer changed or needs reconciliation. Review its status before trying again.',
      'Wait for a fresh balance checkpoint to observe the first transfer before overriding it.',
      'The pending-transfer override changed. Review a fresh quote.',
      'Failed-send recovery is unavailable for this transfer. Refresh its status.',
      'The solver has no wallet record that proves this send stopped before submitting signatures. The source funds remain reserved.',
      'Current funding evidence prevents resolution. Refresh the transfer status.',
      'The transfer changed while checking the failed send. Refresh its status.',
    ]).has(message)
  )
    return message
  if (/quote expired|policy changed|source debit changed|source input no longer spendable/i.test(message))
    return 'This quote is no longer valid. Review a fresh quote before sending.'
  if (/source inputs are reserved/i.test(message))
    return 'The selected Arkade funds are in use. Wait for the current operation, then review a fresh quote.'
  if (/configure an external Lightning counterparty/i.test(message))
    return 'The Lightning route needs an external solver. Configure one or choose the onchain route.'
  if (/destination pool is unavailable|requested deposit route is unavailable/i.test(message))
    return 'This destination or route is unavailable. Refresh and choose an available route.'
  if (/fees exceed policy limits/i.test(message)) return 'The quoted fees exceed the automatic rebalance fee limits.'
  if (/debit limit|debit limits and minimum transfer size/i.test(message))
    return 'The transfer exceeds the configured automatic rebalance spending limits.'
  if (/confirmation required|matching transfer confirmation/i.test(message))
    return 'Review the transfer and confirm it before sending.'
  if (/receiving fee allowance must/i.test(message))
    return 'Enter a receiving fee allowance of zero or a positive whole number of sats.'
  if (/whole.*sats|whole-satoshi|amount must|invalid amount/i.test(message))
    return 'Enter a positive whole-satoshi amount.'
  if (/failed to create commitment tx/i.test(message))
    return 'Arkade could not build the Bitcoin commitment transaction.'
  return fallback
}

const transferError = (transfer: RebalanceTransfer) => {
  const error =
    transfer.state === 'needs_reconciliation' ? (transfer.submissionError ?? transfer.error) : transfer.error
  return error
    ? refusalMessage(error, 'The transfer needs checking. Review its status before trying again.')
    : undefined
}

const fundingCheckSummary = (transfer: RebalanceTransfer) => {
  const check = transfer.fundingCheck
  if (!check || transfer.state !== 'needs_reconciliation' || transfer.deposit.kind !== 'onchain') return undefined
  const { checkedAt, matchingOutputs, sourceInputsFound, sourceInputsUnspent } = check
  if (
    !whole(checkedAt) ||
    !whole(matchingOutputs) ||
    !whole(sourceInputsFound) ||
    !whole(sourceInputsUnspent) ||
    sourceInputsUnspent > sourceInputsFound ||
    sourceInputsFound > transfer.inputs.length
  )
    return undefined
  return { checkedAt, matchingOutputs, sourceInputsFound, sourceInputsUnspent }
}

export const transferSummary = (t: RebalanceTransfer, recoveryStatus?: FailedSendRecoveryStatus) => ({
  id: t.id,
  poolId: t.poolId,
  origin: t.origin,
  kind: t.deposit.kind,
  state: t.state,
  netSats: t.netSats,
  debitSats: t.debitSats,
  feeSats: t.feeSats,
  ...(whole(t.receivingFeeAllowanceSats) ? { receivingFeeAllowanceSats: t.receivingFeeAllowanceSats } : {}),
  expiresAt: t.expiresAt,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
  creditedSats: t.creditedSats,
  ...(whole(t.chargedAt) ? { chargedAt: t.chargedAt } : {}),
  ...(txid(t.fundingTxid) ? { fundingTxid: t.fundingTxid } : {}),
  fundingCheck: fundingCheckSummary(t),
  ...(recoveryStatus === 'available' ? { failedSendResolutionAvailable: true } : {}),
  ...(recoveryStatus === 'wallet-proof-missing' ? { failedSendResolutionBlocked: recoveryStatus } : {}),
  ...(t.state === 'failed' && t.failedSendResolution
    ? {
        failedSendResolution: {
          confirmedAt: t.failedSendResolution.confirmedAt,
          ...(t.failedSendResolution.kind === 'arkade-round-failed-before-commitment'
            ? { roundId: t.failedSendResolution.roundId }
            : { kind: t.failedSendResolution.kind }),
        },
      }
    : {}),
  ...(t.overridePendingIds?.length ? { overridePendingIds: [...t.overridePendingIds] } : {}),
  inputs: (t.inputs ?? [])
    .filter((input) => txid(input.txid) && whole(input.vout))
    .map(({ txid, vout }) => ({ txid, vout })),
  deposit: {
    kind: t.deposit.kind,
    ...(whole(t.deposit.amountSats) ? { amountSats: t.deposit.amountSats } : {}),
    ...(whole(t.deposit.netSats) ? { netSats: t.deposit.netSats } : {}),
    ...(whole(t.deposit.feeSats) ? { feeSats: t.deposit.feeSats } : {}),
    ...(t.deposit.kind === 'onchain' && address(t.deposit.destination) ? { destination: t.deposit.destination } : {}),
  },
  error: transferError(t),
})

export const registerRebalanceRoutes = (app: Hono, deps: AdminDeps): void => {
  app.get('/api/rebalance', async (c) => {
    const service = deps.services.rebalance
    if (!service) return c.json({ error: 'unsupported', message: 'rebalancing is unavailable on this deployment' }, 503)
    const overview = await service.overview()
    return c.json({
      ...overview,
      transfers: overview.transfers.map((row) => transferSummary(row, service.failedSendRecoveryStatus(row))),
    })
  })

  app.get('/api/rebalance/transfers', async (c) => {
    const service = deps.services.rebalance
    if (!service) return c.json({ error: 'unsupported', message: 'rebalancing is unavailable on this deployment' }, 503)
    const rawLimit = c.req.query('limit')
    const rawBefore = c.req.query('before')
    let limit = 20
    let before
    try {
      if (rawLimit !== undefined) {
        if (!/^[1-9][0-9]{0,2}$/.test(rawLimit) || Number(rawLimit) > 100) throw new Error()
        limit = Number(rawLimit)
      }
      if (rawBefore !== undefined) before = parseTransferCursor(rawBefore)
    } catch {
      return c.json({ error: 'invalid_page', message: 'Invalid transfer history page request.' }, 400)
    }
    const page = await service.transfersPage(limit, before)
    return c.json({
      transfers: page.transfers.map((row) => transferSummary(row, service.failedSendRecoveryStatus(row))),
      nextCursor: page.nextCursor,
    })
  })

  for (const action of ['policy', 'quote', 'submit', 'cancel', 'resolve-failed-send'] as const) {
    app.post(`/api/rebalance/${action}`, async (c) => {
      const service = deps.services.rebalance
      if (!service)
        return c.json({ error: 'unsupported', message: 'rebalancing is unavailable on this deployment' }, 503)
      let target: string | null = null
      let params = '{}'
      try {
        const body: unknown = await c.req.json()
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid request')
        const b = body as Record<string, unknown>
        const allowed =
          action === 'policy'
            ? ['policy', 'confirm']
            : action === 'quote'
              ? ['poolId', 'amount', 'requestKey', 'kind', 'receivingFeeAllowanceSats', 'overridePendingIds']
              : action === 'submit'
                ? ['id', 'confirm', 'overridePendingIds']
                : ['id', 'confirm']
        if (Object.keys(b).some((key) => !allowed.includes(key))) throw new Error('unexpected request field')
        const overridePendingIds = b.overridePendingIds
        if (
          overridePendingIds !== undefined &&
          (!Array.isArray(overridePendingIds) ||
            overridePendingIds.length !== 1 ||
            typeof overridePendingIds[0] !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(overridePendingIds[0]))
        )
          throw new Error('Select exactly one pending transfer to override.')
        if (action === 'policy' && b.confirm !== 'REBALANCE') throw new Error('confirmation required')
        if (action === 'submit' || action === 'cancel' || action === 'resolve-failed-send') {
          if (typeof b.id !== 'string' || !b.id || b.confirm !== b.id)
            throw new Error('matching transfer confirmation required')
          target = b.id
        }
        let result
        if (action === 'quote') {
          if (
            typeof b.poolId !== 'string' ||
            !b.poolId ||
            typeof b.amount !== 'string' ||
            typeof b.requestKey !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(b.requestKey)
          )
            throw new Error('pool, whole-satoshi amount and UUID request key required')
          if (b.kind !== undefined && b.kind !== 'onchain' && b.kind !== 'lightning')
            throw new Error('unsupported deposit kind')
          let receivingFeeAllowanceSats: number | undefined
          if (b.receivingFeeAllowanceSats !== undefined) {
            if (
              typeof b.receivingFeeAllowanceSats !== 'string' ||
              !/^(0|[1-9][0-9]*)$/.test(b.receivingFeeAllowanceSats) ||
              !Number.isSafeInteger(Number(b.receivingFeeAllowanceSats))
            )
              throw new Error('receiving fee allowance must be nonnegative whole safe sats')
            receivingFeeAllowanceSats = Number(b.receivingFeeAllowanceSats)
          }
          const quoteParams = {
            poolId: b.poolId,
            amountSats: parseWholeSats(b.amount),
            requestKey: b.requestKey,
            kind: b.kind as 'onchain' | 'lightning' | undefined,
            ...(overridePendingIds ? { overridePendingIds: overridePendingIds as string[] } : {}),
            ...(receivingFeeAllowanceSats === undefined ? {} : { receivingFeeAllowanceSats }),
          }
          params = JSON.stringify({
            poolId: quoteParams.poolId,
            amountSats: quoteParams.amountSats,
            kind: quoteParams.kind,
            ...(overridePendingIds ? { overridePendingIds } : {}),
            ...(receivingFeeAllowanceSats === undefined ? {} : { receivingFeeAllowanceSats }),
          })
          result = transferSummary(await service.quote(quoteParams))
          target = result.id
        } else if (action === 'policy') {
          result = await service.setPolicy(b.policy)
        } else if (action === 'submit') {
          const row = await service.submit(target!, overridePendingIds as string[] | undefined)
          result = transferSummary(row, service.failedSendRecoveryStatus(row))
        } else if (action === 'resolve-failed-send') {
          const row = await service.resolveFailedSend(target!)
          result = transferSummary(row)
          params = JSON.stringify(result.failedSendResolution ?? {})
        } else {
          result = transferSummary(await service.cancel(target!))
        }
        await deps.services.adminStore.recordAction({
          action: `rebalance-${action}`,
          target,
          params,
          outcome: 'ok',
          detail:
            action === 'policy'
              ? 'policy stored'
              : action === 'resolve-failed-send'
                ? 'confirmed unfunded; source reservation released'
                : 'transfer operation accepted',
        })
        return c.json({ ok: true, result })
      } catch (error) {
        const message = refusalMessage(
          error,
          action === 'quote'
            ? 'A transfer quote could not be prepared. No transfer was sent. Refresh and try again.'
            : 'The operation could not be completed. Check the transfer status before trying again.',
        )
        await deps.services.adminStore.recordAction({
          action: `rebalance-${action}`,
          target,
          params,
          outcome: 'error',
          detail: message,
        })
        return c.json(
          {
            error: 'rebalance_failed',
            message,
          },
          400,
        )
      }
    })
  }
}
