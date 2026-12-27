import type { IncomingMessage } from 'node:http'
import { BlockList, isIPv4, isIPv6, type Socket } from 'node:net'

export interface ClientOptions {
  /** Send the address each request came from, on its span and its HTTP event. Defaults to `EMBER_CLIENT_ADDRESS`, else `true`. */
  clientAddress?: boolean
  /** Networks of the proxies in front of the service, such as `10.0.0.0/8`. Only their forwarding headers are read. Defaults to `EMBER_TRUSTED_PROXIES`. */
  trustedProxies?: string | string[]
  /** Header in which a trusted proxy gives the JA4 digest of the client's TLS handshake. Defaults to `EMBER_JA4_HEADER`, else none. */
  ja4Header?: string
}

/** Reads the client of a request when it arrives: once it is closed, its socket has no address. */
export type ReadClient = (request: IncomingMessage) => string | undefined

/**
 * An IP address as peers and forwarding headers write it, with an optional port, brackets and quotes. IPv4-mapped IPv6
 * becomes IPv4, and a zone is dropped, so that every Ember SDK names a client alike.
 */
function parse(text: string) {
  const plain = text.trim().replace(/^"+|"+$/g, '')
  const host = /^\[(.*)\](?::\d{1,5})?$/.exec(plain)?.[1] ?? /^([\d.]+):\d{1,5}$/.exec(plain)?.[1] ?? plain
  if (isIPv4(host)) return host
  if (!isIPv6(host)) return
  const canonical = new URL(`http://[${host.replace(/%.*$/, '')}]`).hostname.slice(1, -1)
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(canonical)
  if (!mapped) return canonical
  const [high, low] = mapped.slice(1).map(group => parseInt(group, 16))
  return [high >> 8, high & 255, low >> 8, low & 255].join('.')
}

const family = (address: string) => isIPv4(address) ? 'ipv4' : 'ipv6'

// One list per family: a BlockList finds IPv4 addresses in IPv6 networks such as ::/0.
/** Throws on anything but a network or an address. */
function networks(setting: string | string[]) {
  const trusted = { ipv4: new BlockList(), ipv6: new BlockList() }
  for (const network of [setting].flat().join().split(',').map(n => n.trim()).filter(Boolean)) {
    const [, written, bits] = /^([^/]+)(?:\/(\d{1,3}))?$/.exec(network) ?? []
    if (!written || !isIPv4(written) && !isIPv6(written) || written.includes('%')) throw new Error('Not a network')
    const address = parse(written)!
    const type = family(address)
    trusted[type].addSubnet(address, Number(bits ?? (type === 'ipv4' ? 32 : 128)), type)
  }
  return (address: string) => trusted[family(address)].check(address, family(address))
}

/** The hops that forwarding headers name, oldest first: `for` in `Forwarded`, else `X-Forwarded-For`. */
function forwarded({ headers }: IncomingMessage) {
  if (headers.forwarded === undefined) return [headers['x-forwarded-for'] ?? []].flat().join().split(',')
  return headers.forwarded.split(',').map(element => {
    let hop = ''
    for (const pair of element.split(';')) {
      const [, name, value] = /^\s*([^=]*)=?(.*)$/s.exec(pair)!
      if (name.toLowerCase() === 'for') hop = value
    }
    return hop
  })
}

// These run a function behind a server of their own in the same machine, so its connections come from there.
export const launched = () => !!(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME)

const trustedNetworks = (options: ClientOptions) => networks(options.trustedProxies ?? process.env.EMBER_TRUSTED_PROXIES ?? '')

/** Whether the other end of a connection is a trusted proxy. Throws when these are not networks. */
export function trustedPeer(options: ClientOptions) {
  const isTrusted = trustedNetworks(options)
  return ({ remoteAddress }: Socket) => {
    const peer = parse(remoteAddress ?? '')
    return !!peer && isTrusted(peer)
  }
}

/** Throws when the trusted proxies are not networks. Undefined after an opt-out. */
export function clientReader(options: ClientOptions = {}): ReadClient | undefined {
  if (!(options.clientAddress ?? /^(?:1|true)?$/i.test(process.env.EMBER_CLIENT_ADDRESS?.trim() ?? ''))) return
  const isTrusted = trustedNetworks(options)
  const hidden = launched()
  return request => {
    const peer = parse(request.socket.remoteAddress ?? '')
    if (!peer) return
    // Whoever sends a request writes these headers. Walk back from the nearest hop, and only past proxies you trust.
    let client = peer
    if (isTrusted(peer)) {
      for (const hop of forwarded(request).reverse()) {
        const address = parse(hop)
        if (!address) break
        client = address
        if (!isTrusted(address)) break
      }
    }
    return hidden && client === peer ? undefined : client
  }
}
