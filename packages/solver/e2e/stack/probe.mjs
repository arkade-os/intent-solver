#!/usr/bin/env node
// Settles a VHTLC through the host executor with every party offline, and checks the payout.
//
//   node probe.mjs refund|claim|refund_onchain|claim_onchain [sats]
//
// Needs the stack of up.sh. Node stdlib only: the preimage is sealed with node:crypto
// (executor pkg/template/ecies: ephPub || nonce || AES-256-GCM, aad = ephPub || templateID).
import { createCipheriv, createECDH, createHash, hkdfSync, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const RUN_DIR = process.env.RUN_DIR ?? join(HERE, '.run')
const PUBLIC = process.env.EXECUTOR_URL ?? 'http://localhost:7380'
const ADMIN = process.env.EXECUTOR_ADMIN_URL ?? 'http://localhost:7381'
const ARKD = 'http://localhost:7070'
const ESPLORA = 'http://localhost:3000/api'
const REGTEST = { repo: process.env.REGTEST_REPO ?? '/Users/louis/Code/arkade-regtest', env: join(HERE, 'stack.env') }

const kind = process.argv[2]
const sats = Number(process.argv[3] ?? (process.argv[2]?.endsWith('_onchain') ? 20_000 : 10_000))
const ids = Object.fromEntries(
  readFileSync(join(RUN_DIR, 'ids.env'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => l.split('=')),
)
const templateId = ids[`template_${kind}`]
if (!templateId) throw new Error(`usage: probe.mjs refund|claim|refund_onchain|claim_onchain [sats]`)
const onchain = kind.endsWith('_onchain')
const refund = kind.startsWith('refund')

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const hex = (b) => Buffer.from(b).toString('hex')
async function http(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${url} ${res.status}: ${text}`)
  return JSON.parse(text)
}
const regtest = (...args) =>
  execFileSync('node', ['regtest.mjs', ...args, '--env', REGTEST.env], { cwd: REGTEST.repo, encoding: 'utf8' })

// Minimal little-endian Script number, as the executor's `int` variables expect.
function scriptNum(n) {
  let a = BigInt(n)
  const neg = a < 0n
  if (neg) a = -a
  const out = []
  for (; a > 0n; a >>= 8n) out.push(Number(a & 0xffn))
  if (out.length && out.at(-1) & 0x80) out.push(neg ? 0x80 : 0)
  else if (neg) out[out.length - 1] |= 0x80
  return hex(out)
}

function key() {
  const k = createECDH('secp256k1')
  k.generateKeys()
  return { pub: hex(k.getPublicKey(null, 'compressed')), xonly: hex(k.getPublicKey(null, 'compressed').subarray(1)) }
}

function seal(pubHex, plaintext, aadId) {
  const eph = createECDH('secp256k1')
  eph.generateKeys()
  const ephPub = eph.getPublicKey(null, 'compressed')
  const sharedX = eph.computeSecret(Buffer.from(pubHex, 'hex')) // the 32-byte x coordinate
  const k = Buffer.from(hkdfSync('sha256', sharedX, ephPub, 'covclaimd/preimage/v1', 32))
  const nonce = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', k, nonce)
  c.setAAD(Buffer.concat([ephPub, Buffer.from(aadId, 'utf8')]))
  return hex(Buffer.concat([ephPub, nonce, c.update(plaintext), c.final(), c.getAuthTag()]))
}

const hash160 = (b) => createHash('ripemd160').update(createHash('sha256').update(b).digest()).digest()
const mtp = async () => (await http('GET', `${ESPLORA}/blocks`))[0].mediantime

async function attempts(id) {
  return (await http('GET', `${ADMIN}/v1/admin/delegation/${id}/attempts`)).attempts ?? []
}

async function main() {
  const info = await http('GET', `${PUBLIC}/v1/info`)
  const [sender, receiver] = [key(), key()]
  const preimage = randomBytes(32)
  const now = await mtp()
  // A refund waits for the median time past, which an idle regtest leaves far behind the clock;
  // the claim gets a day so the refund branch cannot be the one that settles.
  const locktime = refund ? now + 1 : now + 86_400
  const variables = {
    sender: sender.pub,
    receiver: receiver.pub,
    refund_locktime: scriptNum(locktime),
    unilateral_claim_delay: scriptNum((1 << 22) | 2),
    unilateral_refund_delay: scriptNum((1 << 22) | 3),
    unilateral_refund_without_receiver_delay: scriptNum((1 << 22) | 4),
    receiver_program: receiver.xonly,
    sender_program: sender.xonly,
    max_fee: scriptNum(1000),
    ...(refund
      ? { preimage_hash: hex(hash160(preimage)) }
      : { preimage: seal(info.encryptionPubkey, preimage, templateId) }),
  }
  const { delegation } = await http('POST', `${PUBLIC}/v1/delegation`, { templateId, variables })
  const address = delegation.inputs[0].address
  log(`${kind} delegation ${delegation.id} template ${templateId}`)
  log(`refund_locktime ${locktime} (mtp ${now}), preimage ${hex(preimage)}, hash160 ${hex(hash160(preimage))}`)
  log(`HTLC address ${address}`)

  if (onchain) {
    log(
      regtest('faucet', address, String(sats / 1e8), '--confirm')
        .trim()
        .split('\n')
        .at(-1),
    )
  } else {
    const out = execFileSync(
      'docker',
      ['exec', 'ir-arkd', 'ark', 'send', '--to', address, '--amount', String(sats), '--password', 'secret'],
      { encoding: 'utf8' },
    )
    log(`funded offchain: ${out.trim()}`)
  }

  if (refund) {
    await sleep(8_000)
    const early = await attempts(delegation.id)
    log(`before the locktime: ${early.length} attempt(s) ${JSON.stringify(early.map((a) => a.status))}`)
    // 11 blocks stamped with the wall clock carry the median time past over the locktime
    regtest('mine', '11')
    log(`mined 11, mtp now ${await mtp()}`)
  }

  const payout = '5120' + (refund ? sender.xonly : receiver.xonly)
  const deadline = Date.now() + 4 * 60_000
  for (;;) {
    const all = await attempts(delegation.id)
    const ok = all.find((a) => a.status === 'succeeded')
    if (ok) {
      log(`attempt ${ok.id} succeeded: ${JSON.stringify(ok)}`)
      break
    }
    if (Date.now() > deadline) throw new Error(`no succeeded attempt: ${JSON.stringify(all)}`)
    if (onchain) regtest('mine', '1') // confirms the HTLC, then the executor's spend
    await sleep(3_000)
  }

  if (onchain) {
    const tx = await http(
      'GET',
      `${ESPLORA}/tx/${(await attempts(delegation.id)).find((a) => a.status === 'succeeded').txid}`,
    )
    const paid = tx.vout.find((o) => o.scriptpubkey === payout)
    log(`L1 payout ${tx.txid} pays ${paid.value} sats to ${payout}`)
    const witness = tx.vin.flatMap((i) => i.witness ?? []).join('')
    log(refund ? `nLockTime ${tx.locktime}` : `preimage in the witness: ${witness.includes(hex(preimage))}`)
    return
  }
  const { vtxos } = await http('GET', `${ARKD}/v1/indexer/vtxos?scripts=${payout}`)
  if (!vtxos?.length) throw new Error(`no vtxo on ${payout}`)
  const v = vtxos[0]
  log(
    `payout vtxo ${v.outpoint.txid}:${v.outpoint.vout} ${v.amount} sats to ${payout} (preconfirmed ${v.isPreconfirmed})`,
  )
  const { txs } = await http('GET', `${ARKD}/v1/indexer/virtualTx/${v.outpoint.txid}`)
  const psbt = Buffer.from(txs[0], 'base64').toString('hex')
  log(
    refund
      ? `virtual tx fetched (${psbt.length / 2} bytes)`
      : `preimage in the spending virtual tx: ${psbt.includes(hex(preimage))}`,
  )
}

main().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
