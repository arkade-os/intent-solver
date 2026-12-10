import { AsyncLocalStorage } from 'node:async_hooks'
import { RestArkProvider } from '@arkade-os/sdk'

interface OffboardObservation {
  closed: boolean
  forfeitAttempted: boolean
}

export class OffboardRejectedBeforeForfeits extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'OffboardRejectedBeforeForfeits'
  }
}

export class OffboardObservedArkadeProvider extends RestArkProvider {
  private readonly offboardScope = new AsyncLocalStorage<OffboardObservation>()
  private readonly activeOffboards = new Set<OffboardObservation>()
  private inFlightForfeits = 0

  observeOffboardSubmission = <T>(send: () => Promise<T>): Promise<T> => {
    // An earlier provider dispatch still in flight prevents certifying this window.
    const observation: OffboardObservation = { closed: false, forfeitAttempted: this.inFlightForfeits > 0 }
    this.activeOffboards.add(observation)
    return this.offboardScope
      .run(observation, async () => {
        try {
          return await send()
        } finally {
          observation.closed = true
          this.activeOffboards.delete(observation)
        }
      })
      .catch((error: unknown) => {
        if (!observation.forfeitAttempted) throw new OffboardRejectedBeforeForfeits(error)
        // An inner observation's certificate cannot attest to the enclosing send.
        if (error instanceof OffboardRejectedBeforeForfeits) throw new Error(error.message, { cause: error })
        throw error
      })
  }

  override async submitSignedForfeitTxs(...args: Parameters<RestArkProvider['submitSignedForfeitTxs']>) {
    if (this.offboardScope.getStore()?.closed) throw new Error('The observed offboard has already ended')
    // A provider dispatch without this send's context cannot corroborate absence.
    for (const observation of this.activeOffboards) observation.forfeitAttempted = true
    this.inFlightForfeits++
    try {
      return await super.submitSignedForfeitTxs(...args)
    } finally {
      this.inFlightForfeits--
    }
  }
}
