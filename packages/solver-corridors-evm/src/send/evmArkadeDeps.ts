import type { ArkadeOps } from '@arkade-os/solver-arkade/arkade/arkadeOps.js'
import {
  boundedSpendInputs,
  claimOutputs,
  satsOutputs,
  totalValue,
  type ArkadeClaimAttempt,
  type FundedOutput,
} from '@arkade-os/solver-arkade/arkade/wallet.js'
import type { UnrolledSpendRecord } from '@arkade-os/solver-arkade/arkade/unrolledSpend.js'
import { nowSeconds } from '@arkade-os/solver-core/util/poll.js'
import type { EvmSendServiceDeps } from './evmOrchestrator.js'
import { evmSendCovenantRowFor } from '../evm/covenantRow.js'
import { sendLockFromRow } from '../evm/lockFromRow.js'

export type EvmSendArkadeDeps = Pick<EvmSendServiceDeps, 'eligibleArkadeCollateral' | 'submitArkadeClaim' | 'lockFor'>

interface ClaimProgress {
  collateral: ArkadeClaimAttempt['inputs'] | null
  collected: ArkadeClaimAttempt['inputs']
  pending: ArkadeClaimAttempt | null
  unrolled: Record<string, { input: ArkadeClaimAttempt['inputs'][number]; record: UnrolledSpendRecord }>
}

export const evmClaimProgress = (saved: string | null): ClaimProgress =>
  saved === null
    ? { collateral: null, collected: [], pending: null, unrolled: {} }
    : (JSON.parse(saved) as ClaimProgress)

export const evmClaimOutpoint = (output: Pick<FundedOutput, 'txid' | 'vout'>): string => `${output.txid}:${output.vout}`

const distinctOutputs = (outputs: readonly FundedOutput[]): FundedOutput[] => [
  ...new Map(outputs.map((output) => [evmClaimOutpoint(output), output])).values(),
]

const adoptedCollateral = (progress: ClaimProgress) =>
  progress.collateral && new Map(progress.collateral.map((input) => [evmClaimOutpoint(input), input.value]))
export const evmSendArkadeDeps = (arkade: ArkadeOps, now: () => number = nowSeconds): EvmSendArkadeDeps => ({
  eligibleArkadeCollateral: async (row, claimBy) => {
    if (!arkade.claimJournaled) return []
    const outputs = satsOutputs(distinctOutputs(await arkade.findLockups(row.pkScript)))
    const collateral = adoptedCollateral(evmClaimProgress(row.claimProgress))
    // Missing wall-clock expiry cannot prove coverage through the payout's claim window.
    const available = outputs.filter(
      (output) =>
        Number.isSafeInteger(output.expiresAt) &&
        (collateral === null || collateral.get(evmClaimOutpoint(output)) === output.value),
    )
    return boundedSpendInputs(available, claimBy).map(({ txid, vout, value }) => ({ txid, vout, value }))
  },
  submitArkadeClaim: async (row, preimage, beforeSubmit, recoverOnly) => {
    if (!arkade.claimJournaled) throw new Error('journaled Arkade claim unavailable')
    const covenant = evmSendCovenantRowFor(row)
    const progress = evmClaimProgress(row.claimProgress)
    if (progress.pending !== null) {
      const recovered = await arkade.finalizePendingClaim?.(covenant, preimage, progress.pending)
      if (recovered === progress.pending.txid) return recovered
    }
    if (recoverOnly || now() >= row.refundLocktime) return null

    const live = distinctOutputs(await arkade.findLockups(row.pkScript))
    const unavailable = new Set([...progress.collected.map(evmClaimOutpoint), ...Object.keys(progress.unrolled)])
    const collateral = adoptedCollateral(progress)
    const available = live.filter((output) => {
      const key = evmClaimOutpoint(output)
      return !unavailable.has(key) && (collateral === null || collateral.get(key) === output.value)
    })
    const needed = row.amountSats - totalValue(progress.collected)
    let inputs = boundedSpendInputs(claimOutputs(available, needed), now())
    const pending = progress.pending
    if (pending !== null) {
      const byOutpoint = new Map(available.map((output) => [evmClaimOutpoint(output), output]))
      inputs = pending.inputs.flatMap((expected) => {
        const found = byOutpoint.get(evmClaimOutpoint(expected))
        return found?.value === expected.value ? [found] : []
      })
      if (inputs.length !== pending.inputs.length) return null
    }
    if (inputs.length === 0) return null

    const { txid } = await arkade.claimJournaled(
      covenant,
      inputs,
      preimage,
      async (attempt) => {
        if (now() >= row.refundLocktime) throw new Error('Arkade claim deadline passed before submission')
        if (pending !== null) {
          if (attempt.txid !== pending.txid) throw new Error('Arkade claim inputs changed while retrying')
          return
        }
        await beforeSubmit(attempt)
      },
      pending ?? undefined,
    )
    return txid
  },
  lockFor: sendLockFromRow,
})
