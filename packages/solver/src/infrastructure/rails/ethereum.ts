import { DomainError } from '../../domain/error.js'
import type { Time } from '../../domain/intent.js'
import type { Contract, ContractTerms } from '../../domain/solution/leg.js'
import type { Link } from '../../domain/solution/link.js'

export interface EtherSwapSettings {
  readonly address: string
  /** EtherSwap's timelock is a block height. `solver-rails-evm/src/evm/blockTime.ts` is the real conversion. */
  readonly heightAt: (time: Time) => bigint
}

const ADDRESS = /^0x[0-9a-f]{40}$/

/** Boltz's EtherSwap. It checks SHA256(preimage), the link's own hash, so no conversion is needed. */
export const etherSwap =
  (settings: EtherSwapSettings) =>
  (terms: ContractTerms, link: Link): Contract => {
    const [claim, refund] = [terms.payee?.address, terms.payer?.address]
    if (link.kind !== 'hashlock' || terms.deadline === null) {
      throw new DomainError('invalid', `leg ${terms.id}: EtherSwap is bound by a hash and a deadline`)
    }
    if (claim === undefined || refund === undefined || !ADDRESS.test(claim) || !ADDRESS.test(refund)) {
      throw new DomainError('invalid', `leg ${terms.id}: EtherSwap needs both parties' addresses`)
    }
    return {
      definition: settings.address,
      arguments: {
        preimageHash: `0x${link.hash}`,
        amount: terms.value.units.toString(),
        claimAddress: claim,
        refundAddress: refund,
        timelock: settings.heightAt(terms.deadline).toString(),
      },
    }
  }
