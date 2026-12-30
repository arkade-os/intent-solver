/** Integer unwrap economics: payout = deposit − floor(deposit × bps / 10_000) − networkFee. */

export const BPS_DENOM = 10_000n

export const serviceFeeOf = (deposit: bigint, feeBps: bigint): bigint => {
  if (deposit < 0n) throw new Error('deposit must be non-negative')
  if (feeBps < 0n || feeBps >= BPS_DENOM) throw new Error('feeBps must be in [0, 10000)')
  return (deposit * feeBps) / BPS_DENOM
}

export const payoutOf = (deposit: bigint, feeBps: bigint, networkFee: bigint): bigint => {
  if (networkFee < 0n) throw new Error('networkFee must be non-negative')
  const fee = serviceFeeOf(deposit, feeBps)
  if (deposit <= fee + networkFee) return 0n
  return deposit - fee - networkFee
}

/** Smallest deposit whose net payout is at least `netOut`, and at least `minAmount`. */
export const depositForNet = (netOut: bigint, feeBps: bigint, networkFee: bigint, minAmount: bigint): bigint => {
  if (netOut <= 0n) throw new Error('netOut must be positive')
  if (minAmount < 0n) throw new Error('minAmount must be non-negative')
  if (feeBps < 0n || feeBps >= BPS_DENOM) throw new Error('feeBps must be in [0, 10000)')
  const target = netOut + networkFee
  let deposit = (target * BPS_DENOM + (BPS_DENOM - feeBps) - 1n) / (BPS_DENOM - feeBps)
  if (deposit < minAmount) deposit = minAmount
  while (payoutOf(deposit, feeBps, networkFee) < netOut) deposit += 1n
  while (deposit > minAmount && payoutOf(deposit - 1n, feeBps, networkFee) >= netOut) deposit -= 1n
  return deposit
}
