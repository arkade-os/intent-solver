import type { HoldState as HoldSeen } from '@arkade-os/solver-core/ports/lightning.js'
import { Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import type { ClientLockupOutput } from '@arkade-os/solver-next/ports/arkade.js'
import type { HoldState } from '@arkade-os/solver-next/ports/lightning.js'

type OutputSeen = Omit<ClientLockupOutput, 'txid' | 'expiresAt'> & {
  readonly txid: string
  readonly expiresAt?: number
}

export const withTxid = <Seen extends { readonly txid: string }>(
  seen: Seen,
): Omit<Seen, 'txid'> & { readonly txid: Txid } => ({ ...seen, txid: Txid.of(seen.txid) })

/** An output as today's planner read it, in the types of the new model. */
export const clientLockupOutput = ({ expiresAt, ...output }: OutputSeen): ClientLockupOutput =>
  expiresAt === undefined ? withTxid(output) : { ...withTxid(output), expiresAt: Timestamp.ofUnixSeconds(expiresAt) }

export const holdState = ({ status, expiresAt }: HoldSeen): HoldState => ({
  status,
  expiresAt: Timestamp.ofUntrustedSeconds(expiresAt),
})
