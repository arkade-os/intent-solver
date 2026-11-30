import { createHash } from 'node:crypto'
import { DomainError } from '../error.js'

/** So no leg can end well for one side alone. `hashlock`: one secret opens every leg. `atomic`: one transaction. */
export type Link = Hashlock | Atomic
export interface Hashlock {
  readonly kind: 'hashlock'
  readonly hash: string
}
export interface Atomic {
  readonly kind: 'atomic'
}

// Lowercase only: hashes are compared as strings.
const HEX_32_BYTES = /^[0-9a-f]{64}$/

export const hashOf = (secret: string): string => createHash('sha256').update(Buffer.from(secret, 'hex')).digest('hex')

export const hashlock = (hash: string): Hashlock => {
  if (!HEX_32_BYTES.test(hash)) throw new DomainError('invalid', 'a hash must be 32 bytes of lowercase hex')
  return { kind: 'hashlock', hash }
}

export const atomic: Atomic = { kind: 'atomic' }

/** An unknown kind is refused: read as another kind, it would be held to that kind's rules. */
export const restoreLink = (stored: Link): Link => {
  if (stored.kind === 'hashlock') return hashlock(stored.hash)
  if (stored.kind === 'atomic') return atomic
  throw new DomainError('invalid', `no link of kind ${(stored as { kind: unknown }).kind}`)
}

export const unlocks = (secret: string, link: Link): boolean =>
  link.kind === 'hashlock' && HEX_32_BYTES.test(secret) && hashOf(secret) === link.hash
