import type { Hashlock, Preimage } from './hashlock.js'

export const BindingKind = { Hashlock: 'hashlock', Atomic: 'atomic' } as const
export type BindingKind = (typeof BindingKind)[keyof typeof BindingKind]

export interface Hashlocked {
  readonly kind: typeof BindingKind.Hashlock
  readonly hash: Hashlock
  /** Null until the to leg shows it. */
  readonly preimage: Preimage | null
}

/** Both legs move in one transaction, so there is no secret and nothing of ours to take back. */
export interface Atomic {
  readonly kind: typeof BindingKind.Atomic
}

/** What makes the two legs one swap. */
export type Binding = Hashlocked | Atomic

const ATOMIC: Atomic = { kind: BindingKind.Atomic }

export const Binding = {
  hashlock: (hash: Hashlock, preimage: Preimage | null = null): Hashlocked => ({
    kind: BindingKind.Hashlock,
    hash,
    preimage,
  }),
  atomic: (): Atomic => ATOMIC,
}
