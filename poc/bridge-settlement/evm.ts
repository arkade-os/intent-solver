import solc from 'solc'
import { hex } from '@scure/base'
import { keccak_256 } from '@noble/hashes/sha3.js'
import {
  addressFromPrivateKey,
  signTransaction,
  type Eip1559Fields,
} from '@arkade-os/solver-rails-evm/evm/transaction.js'
import type { ExternalReceipt, SettlementObservation } from './types.js'

export type EvmRpc = (method: string, params: readonly unknown[]) => Promise<unknown>

export const evmRpc =
  (url: string): EvmRpc =>
  async (method, params) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    const json = (await res.json()) as { result?: unknown; error?: unknown }
    if (json.error) throw new Error(`${method}: ${JSON.stringify(json.error).slice(0, 240)}`)
    return json.result
  }

const hexOf = (bytes: Uint8Array): string => `0x${hex.encode(bytes)}`

const word = (value: bigint): Uint8Array => {
  const out = new Uint8Array(32)
  let v = value
  for (let i = 31; i >= 0 && v > 0n; i--) {
    out[i] = Number(v & 0xffn)
    v >>= 8n
  }
  return out
}

const addressWord = (address: Uint8Array): Uint8Array => {
  const out = new Uint8Array(32)
  out.set(address, 12)
  return out
}

const TRANSFER = hex.decode('a9059cbb')
const BALANCE_OF = hex.decode('70a08231')
const TRANSFER_TOPIC = hex.encode(keccak_256(new TextEncoder().encode('Transfer(address,address,uint256)')))

const TOKEN_SOURCE = `
pragma solidity ^0.8.20;
contract TestUSDC {
    string public name = "USD Coin";
    string public symbol = "USDC";
    uint8 public decimals = 6;
    mapping(address => uint256) public balanceOf;
    event Transfer(address indexed from, address indexed to, uint256 value);
    constructor(uint256 supply) {
        balanceOf[msg.sender] = supply;
        emit Transfer(address(0), msg.sender, supply);
    }
    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "bal");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }
}
`

export const compileTestUsdc = (): Uint8Array => {
  const input = {
    language: 'Solidity',
    sources: { 'TestUSDC.sol': { content: TOKEN_SOURCE } },
    settings: { outputSelection: { '*': { '*': ['evm.bytecode.object'] } } },
  }
  const output = JSON.parse(solc.compile(JSON.stringify(input))) as {
    errors?: { severity: string; formattedMessage: string }[]
    contracts: { 'TestUSDC.sol': { TestUSDC: { evm: { bytecode: { object: string } } } } }
  }
  const fatal = (output.errors ?? []).filter((entry) => entry.severity === 'error')
  if (fatal.length) throw new Error(fatal.map((entry) => entry.formattedMessage).join('\n'))
  return hex.decode(output.contracts['TestUSDC.sol'].TestUSDC.evm.bytecode.object)
}

const send = async (
  rpc: EvmRpc,
  key: Uint8Array,
  to: Uint8Array,
  data: Uint8Array,
): Promise<{ hash: string; contractAddress?: string; status: string; blockNumber: bigint }> => {
  const from = addressFromPrivateKey(key)
  const tx: Eip1559Fields = {
    chainId: BigInt((await rpc('eth_chainId', [])) as string),
    nonce: BigInt((await rpc('eth_getTransactionCount', [hexOf(from), 'pending'])) as string),
    maxPriorityFeePerGas: 1_000_000_000n,
    maxFeePerGas: 5_000_000_000n,
    gas: to.length === 0 ? 1_500_000n : 300_000n,
    to,
    value: 0n,
    data,
  }
  const signed = signTransaction(tx, key)
  const hash = hexOf(signed.hash)
  await rpc('eth_sendRawTransaction', [hexOf(signed.raw)])
  for (let attempt = 0; attempt < 80; attempt++) {
    const receipt = (await rpc('eth_getTransactionReceipt', [hash])) as {
      status: string
      blockNumber: string
      contractAddress?: string
    } | null
    if (receipt) {
      return {
        hash,
        status: receipt.status,
        blockNumber: BigInt(receipt.blockNumber),
        ...(receipt.contractAddress ? { contractAddress: receipt.contractAddress } : {}),
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const error = new Error(`no receipt for ${hash}`) as Error & { txHash: string }
  error.txHash = hash
  throw error
}

export const waitForReceipt = async (
  rpc: EvmRpc,
  hash: string,
): Promise<{ status: string; blockNumber: bigint } | null> => {
  const receipt = (await rpc('eth_getTransactionReceipt', [hash])) as {
    status: string
    blockNumber: string
  } | null
  if (!receipt) return null
  return { status: receipt.status, blockNumber: BigInt(receipt.blockNumber) }
}

export const deployTestUsdc = async (rpc: EvmRpc, key: Uint8Array, supply: bigint): Promise<string> => {
  const bytecode = compileTestUsdc()
  const data = new Uint8Array(bytecode.length + 32)
  data.set(bytecode, 0)
  data.set(word(supply), bytecode.length)
  const deployed = await send(rpc, key, new Uint8Array(), data)
  if (deployed.status !== '0x1' || !deployed.contractAddress) throw new Error('TestUSDC deploy failed')
  return deployed.contractAddress.toLowerCase()
}

export const transferErc20 = async (
  rpc: EvmRpc,
  key: Uint8Array,
  token: string,
  recipient: string,
  amount: bigint,
): Promise<string> => {
  const data = new Uint8Array(4 + 64)
  data.set(TRANSFER, 0)
  data.set(addressWord(hex.decode(recipient.replace(/^0x/, ''))), 4)
  data.set(word(amount), 36)
  const sent = await send(rpc, key, hex.decode(token.replace(/^0x/, '')), data)
  if (sent.status !== '0x1') throw new Error(`ERC-20 transfer reverted: ${sent.hash}`)
  return sent.hash
}

export const broadcastErc20 = async (
  rpc: EvmRpc,
  key: Uint8Array,
  token: string,
  recipient: string,
  amount: bigint,
): Promise<string> => {
  const data = new Uint8Array(4 + 64)
  data.set(TRANSFER, 0)
  data.set(addressWord(hex.decode(recipient.replace(/^0x/, ''))), 4)
  data.set(word(amount), 36)
  const from = addressFromPrivateKey(key)
  const tx: Eip1559Fields = {
    chainId: BigInt((await rpc('eth_chainId', [])) as string),
    nonce: BigInt((await rpc('eth_getTransactionCount', [hexOf(from), 'pending'])) as string),
    maxPriorityFeePerGas: 1_000_000_000n,
    maxFeePerGas: 5_000_000_000n,
    gas: 300_000n,
    to: hex.decode(token.replace(/^0x/, '')),
    value: 0n,
    data,
  }
  const signed = signTransaction(tx, key)
  const hash = hexOf(signed.hash)
  await rpc('eth_sendRawTransaction', [hexOf(signed.raw)])
  return hash
}

export const erc20Balance = async (rpc: EvmRpc, token: string, who: string): Promise<bigint> => {
  const data = new Uint8Array(4 + 32)
  data.set(BALANCE_OF, 0)
  data.set(addressWord(hex.decode(who.replace(/^0x/, ''))), 4)
  const raw = (await rpc('eth_call', [{ to: token, data: hexOf(data) }, 'latest'])) as string
  return BigInt(raw)
}

export const observeExternalReceipt = async (
  rpc: EvmRpc,
  txHash: string,
  expected: { token: string; from: string; recipient: string; amount: bigint; minConfirmations: number },
): Promise<SettlementObservation> => {
  const receipt = (await rpc('eth_getTransactionReceipt', [txHash])) as {
    status: string
    blockNumber: string
    to: string | null
    logs: { address: string; topics: string[]; data: string }[]
  } | null
  if (!receipt) return { kind: 'unknown', reason: `no receipt for ${txHash}` }
  if (receipt.status !== '0x1') return { kind: 'mismatch', reason: `payout ${txHash} reverted` }
  const tip = BigInt((await rpc('eth_blockNumber', [])) as string)
  const confirmations = Number(tip - BigInt(receipt.blockNumber) + 1n)
  if (confirmations < expected.minConfirmations) {
    return { kind: 'unknown', reason: `payout ${txHash} has ${confirmations} confirmation(s)` }
  }
  const token = expected.token.toLowerCase()
  const recipient = expected.recipient.toLowerCase()
  const from = expected.from.toLowerCase()
  const log = receipt.logs.find((entry) => {
    if (entry.address.toLowerCase() !== token) return false
    if ((entry.topics[0] ?? '').replace(/^0x/, '') !== TRANSFER_TOPIC) return false
    const to = `0x${(entry.topics[2] ?? '').slice(-40)}`.toLowerCase()
    return to === recipient
  })
  if (!log) return { kind: 'mismatch', reason: `payout ${txHash} has no Transfer to ${expected.recipient}` }
  const sender = `0x${(log.topics[1] ?? '').slice(-40)}`.toLowerCase()
  if (sender !== from) {
    return { kind: 'mismatch', reason: `payout ${txHash} was sent by ${sender}, not ${expected.from}` }
  }
  const amount = BigInt(log.data)
  if (amount !== expected.amount) {
    return { kind: 'mismatch', reason: `payout amount ${amount} != ${expected.amount}` }
  }
  const observed: ExternalReceipt = {
    txHash,
    token,
    recipient,
    amount,
    confirmations,
    status: 'success',
  }
  return { kind: 'settled', receipt: observed }
}
