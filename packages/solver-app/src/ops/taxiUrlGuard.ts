// SSRF hygiene for a Taxi URL a request names: stricter than operatorUrlFromEnv, which trusts what the operator typed.

import { lookup } from 'node:dns/promises'
import { Agent as HttpAgent, request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import type { LookupFunction } from 'node:net'
import { Readable } from 'node:stream'
import { RateLimiter } from '@arkade-os/solver-core/core/rateLimit.js'

export interface TaxiUrlPolicy {
  isMainnet: boolean
  allowPrivate: boolean
}

const BODY_CAP_BYTES = 256 * 1024
const TIMEOUT_MS = 5000
const PRIVATE_SUFFIXES = ['.local', '.internal', '.home.arpa', '.localhost']

const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/

// "taxi.internal." must not dodge the suffix and loopback checks below.
const stripRootDot = (host: string): string => (host.endsWith('.') ? host.slice(0, -1) : host)

const isIpLiteral = (host: string): boolean => host.startsWith('[') || IPV4_LITERAL.test(host)

const ipv4Octets = (host: string): [number, number, number, number] | null => {
  if (!IPV4_LITERAL.test(host)) return null
  const parts = host.split('.').map(Number)
  return parts.length === 4 ? (parts as [number, number, number, number]) : null
}

// Non-public IPv4; 192.0.0.9 and .10 are globally reachable protocol exceptions.
// The three bare /24s are RFC 5737's documentation ranges, which resolve nowhere a Taxi can answer from.
const isPrivateIPv4 = ([a, b, c, d]: [number, number, number, number]): boolean =>
  a === 0 ||
  a === 10 ||
  (a === 100 && b >= 64 && b <= 127) ||
  a === 127 ||
  (a === 169 && b === 254) ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 168) ||
  (a === 192 && b === 0 && c === 0 && d !== 9 && d !== 10) ||
  (a === 192 && b === 0 && c === 2) ||
  (a === 198 && (b === 18 || b === 19)) ||
  (a === 198 && b === 51 && c === 100) ||
  (a === 203 && b === 0 && c === 113) ||
  a >= 224

// ::/96 (with :: and ::1), ::ffff:0:0/96 and 64:ff9b::/96 end in an IPv4; other transition layouts are refused whole.
const EMBEDDED_V4_PREFIXES = ['0:0:0:0:0:0:', '0:0:0:0:0:ffff:', '64:ff9b:0:0:0:0:']
const NON_GLOBAL_V6_PREFIXES = ['2001:db8:', '2002:']

// WHATWG serializes IPv6 literals lowercase, unpadded and compressed, and never with a dotted tail.
const expandIPv6 = (bare: string): string[] => {
  const [head = [], tail] = bare.split('::').map((side) => (side === '' ? [] : side.split(':')))
  return tail ? [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail] : head
}

const isPrivateIPv6 = (bare: string): boolean => {
  const hextets = expandIPv6(bare)
  const full = hextets.join(':')
  if (EMBEDDED_V4_PREFIXES.some((prefix) => full.startsWith(prefix))) {
    const [hi = 0, lo = 0] = hextets.slice(6).map((hextet) => parseInt(hextet, 16))
    return isPrivateIPv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff])
  }
  const [first = 0, second = 0] = hextets.slice(0, 2).map((hextet) => parseInt(hextet, 16))
  if ((first & 0xe000) !== 0x2000) return true // only 2000::/3 is global unicast
  // All of 2001::/23, IANA's global exceptions included: its anycast, AMT, AS112 and ORCHID blocks host no Taxi.
  if (first === 0x2001 && second < 0x200) return true
  if (NON_GLOBAL_V6_PREFIXES.some((prefix) => full.startsWith(prefix))) return true
  return first === 0x3fff && second < 0x1000 // 3fff::/20, documentation
}

const isPrivate = (host: string): boolean => {
  const bare = stripRootDot(host)
  if (bare === 'localhost') return true
  if (bare.startsWith('[')) return isPrivateIPv6(bare.slice(1, -1))
  const octets = ipv4Octets(bare)
  if (octets && isPrivateIPv4(octets)) return true
  // A dotless name only ever resolves inside a search domain or cluster DNS.
  if (!bare.includes('.')) return true
  return PRIVATE_SUFFIXES.some((suffix) => bare.endsWith(suffix))
}

/** Every answer, all of them vetted: a mixed public and private reply is refused whole. */
export const publicTaxiAddress = async (host: string, resolve: typeof lookup = lookup) => {
  const addresses = await resolve(host, { all: true, order: 'verbatim' })
  if (addresses.length === 0) throw new Error(`taxi DNS returned no addresses for ${host}`)
  for (const { address, family } of addresses) {
    if (family !== 4 && family !== 6) throw new Error(`taxi DNS returned an unknown address family for ${host}`)
    const canonical = family === 6 ? new URL(`http://[${address}]`).hostname : address
    if (isPrivate(canonical)) throw new Error(`taxi DNS resolved to a private address for ${host}`)
  }
  return addresses
}

const NULL_BODY_STATUS = new Set([101, 204, 205, 304])

const headersOf = (raw: IncomingHttpHeaders): Headers => {
  const headers = new Headers()
  for (const [name, value] of Object.entries(raw)) {
    for (const each of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, each)
  }
  return headers
}

/** Connects to the address `pin` vetted, closing DNS rebinding; node:http(s) since built-in fetch takes no lookup. */
export const createPinnedTaxiFetch =
  (
    pin: (host: string) => Promise<readonly { address: string; family: number }[]> = (host) => publicTaxiAddress(host),
  ) =>
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = new Request(input, init)
    const url = new URL(target.url)
    const lookup: LookupFunction = (host, options, callback) => {
      pin(host).then(
        // All of them when Node races families: connection fallback must stay inside the vetted set,
        // and it precedes the request bytes, so a POST is still written exactly once.
        (vetted) => callback(null, options.all ? [...vetted] : vetted[0]!.address, vetted[0]!.family),
        (error: unknown) => callback(new TaxiLookupError(error), '', 4),
      )
    }
    const body = target.body === null ? undefined : Buffer.from(await target.arrayBuffer())
    return new Promise<Response>((settle, reject) => {
      const secure = url.protocol === 'https:'
      const send = secure ? httpsRequest : httpRequest
      const options = {
        method: target.method,
        // node:http never decodes, and these bytes become the `Response` as they arrive.
        headers: { ...Object.fromEntries(target.headers), 'accept-encoding': 'identity' },
        lookup,
        autoSelectFamily: true,
        // Not `agent: false`, which builds a new agent of the global agent's class: a proxying one tunnels by name.
        agent: secure ? new HttpsAgent() : new HttpAgent(),
        signal: target.signal,
      }
      const outgoing = send(url, options, (incoming) => {
        const status = incoming.statusCode ?? 502
        try {
          const stream = NULL_BODY_STATUS.has(status) ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>)
          settle(
            new Response(stream, { status, statusText: incoming.statusMessage, headers: headersOf(incoming.headers) }),
          )
        } catch (error) {
          // Node's parser accepts any three-digit status but `Response` holds only 200-599: a throw
          // here is in an event callback, so it would reach the process rather than this promise.
          incoming.destroy()
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      })
      // Node hands a 101 to 'upgrade', never to the callback above, and without a listener settles nothing.
      outgoing.on('upgrade', (incoming, socket) => {
        socket.destroy()
        reject(new Error(`taxi response was a protocol upgrade: HTTP ${incoming.statusCode}`))
      })
      // A fresh agent's socket writes the request only after it connects, so an error before then sent nothing.
      let connected = false
      outgoing.once('socket', (socket) => socket.once('connect', () => void (connected = true)))
      outgoing.on('error', (error) =>
        reject(connected || error instanceof TaxiLookupError ? error : new TaxiConnectError(error)),
      )
      outgoing.end(body)
    })
  }

export const normalizeTaxiUrl = (raw: string, policy: TaxiUrlPolicy): string => {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`taxi url must be an absolute URL, got "${raw}"`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`taxi url must be http or https, got "${url.protocol}"`)
  }
  if (policy.isMainnet) {
    if (url.protocol !== 'https:') {
      throw new Error(`taxi url must use https on mainnet, got "${url.protocol}"`)
    }
    if (url.port !== '' && url.port !== '443') {
      throw new Error(`taxi url must use port 443 on mainnet, got "${url.port}"`)
    }
  }
  if (url.username !== '' || url.password !== '') throw new Error('taxi url must not carry credentials')
  if (url.search !== '') throw new Error('taxi url must not carry a query')
  if (url.hash !== '') throw new Error('taxi url must not carry a fragment')
  if (policy.isMainnet && isIpLiteral(url.hostname)) {
    throw new Error(`taxi url host must be a DNS name on mainnet, got "${url.hostname}"`)
  }
  // Only ONE root dot is stripped below, so "localhost.." would otherwise dodge every name check.
  if (stripRootDot(url.hostname).split('.').includes('')) {
    throw new Error(`taxi url host has an empty label, got "${url.hostname}"`)
  }
  if (!policy.allowPrivate && isPrivate(url.hostname)) {
    throw new Error(`taxi url host must not be private, got "${url.hostname}"`)
  }
  // The rate-limit key strips the same dot, so "taxi.example." and "taxi.example" are one host.
  const host = stripRootDot(url.hostname) + (url.port ? `:${url.port}` : '')
  return `${url.protocol}//${host}${url.pathname === '/' ? '' : url.pathname}`
}

// Streamed, so a hostile body is cancelled at the cap rather than after it has landed in memory.
const readCapped = async (body: ReadableStream<Uint8Array> | null): Promise<Uint8Array> => {
  if (!body) return new Uint8Array(0)
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > BODY_CAP_BYTES) {
      await reader.cancel()
      throw new Error(`taxi response body too large: over ${BODY_CAP_BYTES} bytes`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export class TaxiRateLimitedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TaxiRateLimitedError'
  }
}

/** The pinned lookup failed, so the request never connected; a response or socket error is never this. */
export class TaxiLookupError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'TaxiLookupError'
  }
}

/** The lookup held but no address connected, so no request byte was written. */
export class TaxiConnectError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'TaxiConnectError'
  }
}

// A fetch that ignores redirect: 'error' still hands back a 3xx, so the status is checked too.
export const guardedTaxiFetch =
  (
    base: typeof fetch,
    limiter: RateLimiter,
    options: { timeoutMs?: number; global?: RateLimiter } = {},
  ): typeof fetch =>
  async (input, init) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const host = stripRootDot(new URL(target).hostname)
    // Probed before either charge, so a global refusal does not also spend this host's window.
    if (!limiter.hasRoom(host)) throw new TaxiRateLimitedError(`taxi host is rate-limited: ${host}`)
    if (options.global && !options.global.take('*')) {
      throw new TaxiRateLimitedError('taxi quote reads are rate-limited across every host')
    }
    if (!limiter.take(host)) throw new TaxiRateLimitedError(`taxi host is rate-limited: ${host}`)

    const signal = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS)
    const response = await base(input, { ...init, redirect: 'error', signal })
    // Unread, a pinned body holds its socket until the timeout; a failed cancel must not mask the refusal.
    const discard = () => response.body?.cancel().catch(() => undefined)
    if (response.status >= 300 && response.status < 400) {
      await discard()
      throw new Error(`taxi response was a redirect: HTTP ${response.status}`)
    }
    const declared = response.headers.get('content-length')
    if (declared !== null && Number(declared) > BODY_CAP_BYTES) {
      await discard()
      throw new Error(`taxi response body too large: content-length ${declared} bytes`)
    }
    const body = await readCapped(response.body)
    return new Response(NULL_BODY_STATUS.has(response.status) ? null : body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
