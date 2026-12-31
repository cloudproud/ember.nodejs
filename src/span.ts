import { randomBytes } from 'node:crypto'
import type { AsyncLocalStorage } from 'node:async_hooks'
import type { Access } from './access.js'
import type { Queue } from './processor.js'

// Share the preload's context across package copies in this isolate.
const installed = Symbol.for('@cloudproud/ember.nodejs.sensor')
interface Sensor {
  queue: Queue
  context: AsyncLocalStorage<Span>
}
const runtime = globalThis as typeof globalThis & { [installed]?: Sensor }

export function sensor() {
  return runtime[installed]
}

export function install(value: Sensor) {
  runtime[installed] = value
}

// Work started after the response still belongs to its request, but Ember joins
// a trace about six seconds after receiving its root. Later work has no trace.
const linger = 5_000_000_000n

export function active() {
  const span = sensor()?.context.getStore()
  if (span && (!span.endTimeUnixNano || BigInt(now()) - BigInt(span.endTimeUnixNano) < linger)) return span
}

interface Parent {
  traceId: string
  spanId: string
  root?: Span
}

// Only the two IDs cross the trust boundary. A caller cannot turn off capture
// with the trace flags or add labels through baggage/tracestate.
export function remoteParent(header?: string): Parent | undefined {
  if (header?.length !== 55) return
  const ids = /^00-([a-f0-9]{32})-([a-f0-9]{16})-[a-f0-9]{2}$/.exec(header)
  if (!ids || /^0+$/.test(ids[1]) || /^0+$/.test(ids[2])) return
  return { traceId: Buffer.from(ids[1], 'hex').toString('base64'), spanId: Buffer.from(ids[2], 'hex').toString('base64') }
}

let epoch: bigint | undefined
function now() {
  const ticks = process.hrtime.bigint()
  epoch ??= BigInt(Date.now()) * 1_000_000n - ticks
  return String(epoch + ticks)
}

/**
 * A framework's route pattern in the alphabet Ember accepts: the first of several
 * paths, without parameter constraints such as :id(\\d+) or quantifiers.
 */
export function routePattern(path: unknown) {
  const pattern = Array.isArray(path) ? path.flat(Infinity)[0] : path
  if (typeof pattern !== 'string') return
  let template = pattern.replace(/\\(.)/g, (_, c) => '()?+'.includes(c) ? '_' : c)
  for (let outer; outer !== template;) {
    outer = template
    template = template.replace(/\([^()]*\)/g, '')
  }
  template = template.replace(/[?+]/g, '').replace(/[^A-Za-z0-9_./{}:*$\[\]-]/g, '_')
  return template.startsWith('/') ? template : `/${template}`
}

type Attribute = { key: string; value: { stringValue: string } | { intValue: string } }

// Fingerprint pairs on a SERVER span. OpenTelemetry has a name of its own for the user agent.
const userAgent = 'user_agent.original'
const prefix = 'ember.fingerprint.'
const maxPairs = 32
const maxValue = 1024

// The worker encodes this bounded record in the local protobuf format expected
// by edge_core, which keeps the client's address and fingerprint as keyed hashes and seals the rest.
// Otherwise only structural labels belong here; never retain an HTTP object.
export class Span {
  readonly traceId: string
  readonly spanId = randomBytes(8).toString('base64')
  readonly parentSpanId?: string
  readonly flags: number
  readonly attributes: Attribute[] = []
  readonly startTimeUnixNano = now()
  endTimeUnixNano?: string
  status = { code: 0 }
  /** What a request collects of its statements until it is finished. Never part of the span that is sent. */
  accessor access: Access | undefined
  readonly #root: Span

  constructor(readonly name: string, readonly kind: 1 | 2 | 3 | 4 | 5, parent?: Parent) {
    this.traceId = parent?.traceId ?? randomBytes(16).toString('base64')
    this.parentSpanId = parent?.spanId
    this.#root = kind !== 2 && parent?.root || this
    // A SERVER span with a parent starts a new invocation across the network.
    this.flags = !parent ? 1 : kind === 2 ? 0x301 : 0x101
  }

  /** The request or job this span belongs to. */
  get root() {
    return this.#root
  }

  text(key: string, stringValue: string) {
    this.attributes.push({ key, value: { stringValue } })
  }

  method(method?: string) {
    if (method && /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)$/.test(method)) {
      this.text('http.request.method', method)
    }
  }

  route(template: unknown) {
    if (typeof template === 'string' && /^\/[A-Za-z0-9_./{}:*$\[\]-]{0,127}$/.test(template)
        && !this.attributes.some(a => a.key === 'http.route')) this.text('http.route', template)
  }

  /** What the client's software shows of itself. The last value of a key wins; a malformed pair is dropped. */
  fingerprint(key: unknown, value: unknown) {
    if (this.kind !== 2 || typeof key !== 'string' || typeof value !== 'string') return
    if (!/^[a-z0-9._-]{1,64}$/.test(key) || key === 'caller' || !value || value.length > maxValue || Buffer.byteLength(value) > maxValue) return
    const name = key === 'http.user_agent' ? userAgent : prefix + key
    // Half a surrogate pair has no UTF-8 and would cost the whole batch.
    const stringValue = value.toWellFormed()
    const known = this.attributes.find(a => a.key === name)
    if (known) known.value = { stringValue }
    else if (this.pairs().length < maxPairs) this.text(name, stringValue)
  }

  pairs() {
    const pairs = []
    for (const { key, value } of this.attributes) {
      if (!('stringValue' in value)) continue
      if (key === userAgent) pairs.push({ key: 'http.user_agent', value: value.stringValue })
      else if (key.startsWith(prefix)) pairs.push({ key: key.slice(prefix.length), value: value.stringValue })
    }
    return pairs
  }

  // An absolute path names a database's unix socket.
  peer(host: string, protocol: string, port?: number) {
    if (/^(?:[a-zA-Z0-9.:[\]_-]{1,253}|\/[^\x00-\x1f\x7f]{1,480})$/.test(host)) this.text('server.address', host)
    if (port && Number.isInteger(port) && port > 0 && port <= 65535) {
      this.attributes.push({ key: 'server.port', value: { intValue: String(port) } })
    }
    if (protocol === 'http:' || protocol === 'https:') this.text('url.scheme', protocol.slice(0, -1))
  }

  finish(queue: Queue, failed = false, status?: number) {
    this.endTimeUnixNano = now()
    if (status && Number.isInteger(status) && status >= 100 && status <= 599) {
      this.attributes.push({ key: 'http.response.status_code', value: { intValue: String(status) } })
      if (status >= (this.kind === 3 ? 400 : 500)) failed = true
    }
    if (failed) this.status.code = 2
    queue.enqueue(this)
  }
}
