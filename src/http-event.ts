import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Span } from './span.js'
import { bodyPart, pathPart, queryPart, requestPath, type Part } from './structure.js'

/** Without a setting both are on. Only `1` and `true` turn them on explicitly; any other value is an opt-out. */
const enabled = (option: boolean | undefined, variable = '') => option ?? /^(?:1|true)?$/i.test(variable.trim())
export const eventsEnabled = (option?: boolean) => enabled(option, process.env.EMBER_HTTP_EVENTS)
export const pathsEnabled = (option?: boolean) => enabled(option, process.env.EMBER_UNMATCHED_PATHS)

/**
 * One request beside its span: names and types of what the client sent, the address it came from and what its software
 * shows of itself, and the path when no route matched, but no other value or cookie. With somebody signed in also their
 * id, and what the database gave and changed for them, of which the core only leaves names, forms and keyed hashes.
 */
export interface HttpEvent {
  id: string
  ts: number
  durationUs: number
  traceId: string
  spanId: string
  traceSampled: boolean
  source: 'http'
  /** `method` and `route`, which identify the operation together. */
  operation: { key: string; value: string }[]
  unmatched: boolean
  clientAddress?: string
  fingerprint: { key: string; value: string }[]
  parts: Part[]
  principal?: string
  access?: object
}

/** Count body bytes as they reach Node, after the service's own compression. Install before the service runs. */
export function countBody(response: ServerResponse) {
  let size = 0
  for (const method of ['write', 'end'] as const) {
    const original = response[method] as (...args: unknown[]) => unknown
    Reflect.set(response, method, function (this: ServerResponse, ...args: unknown[]) {
      const [chunk, encoding] = args
      if (typeof chunk === 'string') size += Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding as BufferEncoding : undefined)
      else if (chunk instanceof Uint8Array) size += chunk.byteLength
      return original.apply(this, args)
    })
  }
  return () => size
}

function text(root: Span, key: string) {
  const attribute = root.attributes.find(a => a.key === key)
  return attribute && 'stringValue' in attribute.value ? attribute.value.stringValue : undefined
}

/** The event of a finished request that was answered, on a known route or as unmatched. `paths` names one without a route by its path. `url` is the request's as received. */
export function httpEvent(root: Span, request: IncomingMessage, response: ServerResponse, written: number, url: string, paths: boolean): HttpEvent | undefined {
  if (!response.headersSent) return
  const status = response.statusCode
  const route = text(root, 'http.route')
  const clientAddress = text(root, 'client.address')
  const unmatched = status === 405 || status === 404 && !route
  if (!route && !unmatched) return
  // Node never sends a body for these, whatever the service writes.
  const size = request.method === 'HEAD' || status === 204 || status === 304 ? 0 : written
  // Nothing is learned from unmatched requests, and scanners choose what they hold.
  const structure = unmatched || !route ? [] : [
    pathPart(route, url), queryPart(url), bodyPart(request),
  ].filter(part => part !== undefined)
  return {
    id: randomUUID(),
    ts: Number(BigInt(root.startTimeUnixNano) / 1_000_000n),
    durationUs: Number((BigInt(root.endTimeUnixNano!) - BigInt(root.startTimeUnixNano)) / 1000n),
    traceId: Buffer.from(root.traceId, 'base64').toString('hex'),
    spanId: Buffer.from(root.spanId, 'base64').toString('hex'),
    traceSampled: true,
    source: 'http',
    // The placeholder is no wildcard such as /*, which can be a real route.
    operation: [
      { key: 'method', value: request.method! },
      { key: 'route', value: route || (paths ? requestPath(url) : '/{unmatched}') },
    ],
    unmatched,
    ...clientAddress && { clientAddress },
    fingerprint: root.pairs(),
    parts: [...structure, { name: 'response', encoding: 1, origin: 1, pairs: [
      { key: 'status', value: String(status) }, { key: 'size', value: String(size) },
    ] }],
  }
}
