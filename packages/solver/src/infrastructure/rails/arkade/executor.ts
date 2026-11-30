import { createCipheriv, createECDH, createHmac, hkdfSync } from 'node:crypto'
import type { Executor } from './rail.js'

/**
 * arkade-os/executor's `pkg/template/ecies`: ephPub(33) || nonce(12) || AES-256-GCM(plaintext) with its tag, keyed
 * by HKDF-SHA256(ECDH x, salt ephPub, "covclaimd/preimage/v1"), with ephPub || templateId as additional data.
 * The ephemeral key and nonce come from the plaintext, so sealing again gives the same variables, the same
 * delegation fingerprint and the same delegation: a random key would register a new claim at every collect.
 * Only a holder of the plaintext can derive them, and they never meet a second plaintext.
 */
export const seal = (
  to: string,
  plaintext: string,
  templateId: string,
  ephemeral = createHmac('sha512', Buffer.from(plaintext, 'hex')).update(templateId).digest(),
): string => {
  const ecdh = createECDH('secp256k1')
  ecdh.setPrivateKey(ephemeral.subarray(0, 32))
  const ephPub = ecdh.getPublicKey(null, 'compressed')
  const key = Buffer.from(
    hkdfSync('sha256', ecdh.computeSecret(Buffer.from(to, 'hex')), ephPub, 'covclaimd/preimage/v1', 32),
  )
  const nonce = ephemeral.subarray(32, 44)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.concat([ephPub, Buffer.from(templateId, 'utf8')]))
  const sealed = Buffer.concat([cipher.update(Buffer.from(plaintext, 'hex')), cipher.final(), cipher.getAuthTag()])
  return Buffer.concat([ephPub, nonce, sealed]).toString('hex')
}

interface Delegation {
  readonly id: string | number
  readonly inputs: readonly { readonly address: string }[]
}

/** The executor's public HTTP API. Loopback is exempt from its rate limit; anything else gets about 5 requests a second. */
export class HttpExecutor implements Executor {
  private key: string | undefined

  constructor(private readonly url: string) {}

  async delegate(templateId: string, variables: Readonly<Record<string, string>>) {
    const { delegation } = await this.call<{ delegation: Delegation }>('/v1/delegation', {
      templateId,
      variables,
      expiresAt: 0,
    })
    const address = delegation.inputs[0]?.address
    if (address === undefined) throw new Error(`delegation ${delegation.id} has no input address`)
    return { id: String(delegation.id), address }
  }

  async seal(templateId: string, plaintext: string): Promise<string> {
    if (this.key === undefined) {
      // `sealingPubkey` on executor v0.0.6, `encryptionPubkey` after.
      const info = await this.call<{ encryptionPubkey?: string; sealingPubkey?: string }>('/v1/info')
      this.key = info.encryptionPubkey || info.sealingPubkey
      if (!this.key) throw new Error('the executor has no sealing key')
    }
    return seal(this.key, plaintext, templateId)
  }

  private async call<T>(path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!response.ok) throw new Error(`executor ${path}: ${response.status} ${await response.text()}`)
    return (await response.json()) as T
  }
}
