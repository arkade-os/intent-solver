import type { CorridorDescriptor } from '@arkade-os/solver-core/core/corridorDescriptor.js'
import { RFQ_LIGHTNING_RECEIVE_V2, RFQ_UNIFIED_HTLC_V1 } from '@arkade-os/solver-core/core/rfqContract.js'
import { LnReceiveMachine, type LnReceiveSwapState } from '../machines/lnReceive.js'

export const LN_RECEIVE: CorridorDescriptor<LnReceiveSwapState> = {
  pair: 'lightning:BTC->arkade:BTC',
  envStem: 'LN_RECEIVE',
  contractVersion: RFQ_LIGHTNING_RECEIVE_V2,
  contractVersions: [RFQ_UNIFIED_HTLC_V1, RFQ_LIGHTNING_RECEIVE_V2],
  payoutRail: 'arkade',
  states: {
    live: LnReceiveMachine.live,
    exposed: LnReceiveMachine.exposed,
    delivered: ['settled'],
  },
}
