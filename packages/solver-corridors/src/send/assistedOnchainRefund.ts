import {
  OperatorKeyTweak,
  setArkPsbtField,
  Transaction,
  VtxoTaprootTree,
  type arkade,
  type UnifiedHTLC,
} from '@arkade-os/sdk'
import { ONCHAIN_DUST_SATS } from '@arkade-os/solver-core/core/onchainSend.js'
import { encodeControlBlock } from '@arkade-os/solver-rails/onchain/htlc.js'

interface RefundInput {
  txid: string
  vout: number
  feeSats: number
}

export const assistedRefundFor = (
  script: ReturnType<typeof UnifiedHTLC.script>,
  assisted: arkade.CompiledProgramFunction,
  terms: { amountSats: number; refundLocktime: number; refundPkScript: Uint8Array },
) => {
  const { amountSats, refundLocktime } = terms
  const refundPkScript = Uint8Array.from(terms.refundPkScript)
  const assistedRefund = ({ txid, vout, feeSats }: RefundInput): Transaction => {
    const payout = amountSats - feeSats
    if (!Number.isSafeInteger(feeSats) || feeSats <= 0 || payout < ONCHAIN_DUST_SATS) {
      throw new Error('invalid assisted refund fee')
    }
    const tx = new Transaction({ version: 2, lockTime: refundLocktime })
    tx.addInput({
      txid,
      index: vout,
      sequence: 0xfffffffd,
      witnessUtxo: { script: script.pkScript, amount: BigInt(amountSats) },
      tapLeafScript: [assisted.tapLeafScript],
    })
    setArkPsbtField(tx, 0, VtxoTaprootTree, script.encode())
    setArkPsbtField(tx, 0, OperatorKeyTweak, script.operatorKeyTweaks(assisted))
    tx.addOutput({ script: refundPkScript, amount: BigInt(payout) })
    return tx
  }
  return {
    assistedRefund,
    assistedRefundVsize() {
      const tx = assistedRefund({ txid: '00'.repeat(32), vout: 0, feeSats: 1 })
      const control = encodeControlBlock(assisted.tapLeafScript[0])
      const witness = [new Uint8Array(64), new Uint8Array(64), assisted.leafScript, control]
      tx.updateInput(0, { finalScriptWitness: witness }, true)
      return tx.vsize
    },
  }
}
