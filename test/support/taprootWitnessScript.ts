const readCompactSize = (bytes: Uint8Array, at: number): [value: number, next: number] => {
  const first = bytes[at]!
  if (first < 0xfd) return [first, at + 1]
  const width = first === 0xfd ? 2 : first === 0xfe ? 4 : 8
  let value = 0
  for (let i = width - 1; i >= 0; i--) value = value * 256 + bytes[at + 1 + i]!
  return [value, at + 1 + width]
}

const compactSize = (value: number): number[] => (value < 0xfd ? [value] : [0xfd, value & 0xff, value >> 8])

const mapTerminator = (psbt: Uint8Array, from: number): number => {
  let at = from
  for (;;) {
    const [keyLength, afterKeyLength] = readCompactSize(psbt, at)
    if (keyLength === 0) return at
    const [valueLength, afterValueLength] = readCompactSize(psbt, afterKeyLength + keyLength)
    at = afterValueLength + valueLength
  }
}

/** Splices a PSBT_IN_WITNESS_SCRIPT into the first input: scure refuses to encode one on a P2TR input. */
export const withTaprootWitnessScript = (psbt: Uint8Array, witnessScript: Uint8Array): Uint8Array => {
  const firstInputMap = mapTerminator(psbt, 5) + 1
  const insertAt = mapTerminator(psbt, firstInputMap)
  const field = [0x01, 0x05, ...compactSize(witnessScript.length), ...witnessScript]
  return Uint8Array.from([...psbt.slice(0, insertAt), ...field, ...psbt.slice(insertAt)])
}
