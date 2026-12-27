import type { IncomingMessage } from 'node:http'
import { launched, trustedPeer, type ClientOptions } from './client-address.js'
import type { Span } from './span.js'
import { utf8 } from './structure.js'

/** Records on a request's span what the client's software shows of itself, when the request arrives. */
export type ReadFingerprint = (request: IncomingMessage, root: Span) => void

// These change from one request of a client to the next, or a proxy adds them.
const volatile = /^(?:(?:authorization|b3|baggage|cookie|forwarded|origin|range|referer|traceparent|tracestate|true-client-ip|via)$|:|cdn-|cf-|cloudfront-|content-|fastly-|fly-|if-|x-)/

/** Throws when a JA4 header is named and the trusted proxies are not networks. */
export function fingerprintReader(options: ClientOptions = {}): ReadFingerprint {
  const ja4 = (options.ja4Header ?? process.env.EMBER_JA4_HEADER ?? '').trim().toLowerCase()
  const trusted = ja4 ? trustedPeer(options) : undefined
  // Vercel shuffles the headers of every request, and Lambda passes them as a JSON object.
  const ordered = !launched()
  return ({ rawHeaders, socket }, root) => {
    const names = new Set<string>()
    const agents: string[] = []
    const digests: string[] = []
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = rawHeaders[i].toLowerCase()
      if (name === 'user-agent') agents.push(rawHeaders[i + 1])
      if (name === ja4) digests.push(rawHeaders[i + 1])
      else if (ordered && !volatile.test(name)) names.add(name)
    }
    if (agents.length === 1) root.fingerprint('http.user_agent', utf8(agents[0]))
    root.fingerprint('http.headers', [...names].join())
    if (digests.length === 1 && /^[a-z0-9]{10}_[0-9a-f]{12}_[0-9a-f]{12}$/.test(digests[0]) && trusted?.(socket)) {
      root.fingerprint('tls.ja4', digests[0])
    }
  }
}
