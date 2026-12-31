import type { AsyncLocalStorage } from 'node:async_hooks'
import { subscribe } from 'node:diagnostics_channel'
import type { EventEmitter } from 'node:events'
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { Access, attempt } from './access.js'
import { expressRoute } from './express.js'
import type { ReadClient } from './client-address.js'
import type { ReadFingerprint } from './fingerprint.js'
import { countBody, httpEvent } from './http-event.js'
import type { Queue } from './processor.js'
import { active, remoteParent, routePattern, Span } from './span.js'

interface ServerEvent {
  request: IncomingMessage & { route?: { path?: unknown; stack?: unknown } }
  response: ServerResponse
}
interface Capture {
  /** Send an HTTP event beside each request's span. */
  events?: boolean
  /** Name an unmatched request by its path. */
  paths?: boolean
  client?: ReadClient
  fingerprint?: ReadFingerprint
  /** The tables a framework keeps for itself. Without it nothing is noted of who got which records. */
  tables?: ReadonlySet<string>
}
interface ClientEvent {
  request: ClientRequest | { origin: string | URL; method: string }
  response?: { statusCode?: number }
}

// Diagnostics callbacks run synchronously in service I/O. Node promotes
// subscriber exceptions to uncaughtException; drop the event instead.
function listen<T>(channel: string, handler: (event: T) => void) {
  subscribe(channel, event => {
    try { handler(event as T) } catch { /* do not interrupt the request */ }
  })
}

// Node 24 delivers a body's later chunks and the end of a slow response outside
// the request's context. Restore it for listeners that have none.
function keepContext(emitter: EventEmitter, context: AsyncLocalStorage<Span>, root: Span) {
  const emit = emitter.emit
  emitter.emit = function (...args) {
    return context.getStore() ? emit.apply(this, args) : context.run(root, () => emit.apply(this, args))
  }
}

// A ClientRequest doesn't expose its port. Node's Host header names one that isn't
// the default; for a service's own Host header, use the connected socket.
function peer(span: Span, request: ClientRequest) {
  const { host, protocol, socketPath } = request as ClientRequest & { socketPath?: string }
  if (socketPath) return
  const target = URL.parse(`${protocol}//${request.getHeader('host')}`)
  const same = target?.hostname.replace(/^\[|\]$/g, '') === host.replace(/^\[|\]$/g, '').toLowerCase()
  span.peer(host, protocol, same ? Number(target?.port) : request.socket?.remotePort)
}

// The Next.js SDK in the same process captures the same requests, with Next.js' own routes.
const nextjs = Symbol.for('@cloudproud/ember.nextjs.sensor')

export function observeHttp(queue: Queue, context: AsyncLocalStorage<Span>, { events, paths = true, client, fingerprint, tables }: Capture = {}) {
  const routes = new WeakMap<IncomingMessage, { template: string; request: FastifyRequest }>()
  listen<{ fastify: FastifyInstance }>('fastify.initialization', ({ fastify }) => {
    fastify.addHook('onRequest', (request, _reply, done) => {
      const template = routePattern(request.routeOptions?.url)
      if (template) routes.set(request.raw, { template, request })
      done()
    })
  })

  listen<ServerEvent>('http.server.request.start', ({ request, response }) => {
    if (nextjs in globalThis) return
    const header = request.headers.traceparent
    const root = new Span('request', 2, typeof header === 'string' ? remoteParent(header) : undefined)
    root.method(request.method)
    const address = client?.(request)
    if (address) root.text('client.address', address)
    fingerprint?.(request, root)
    context.enterWith(root)
    keepContext(request, context, root)
    keepContext(response, context, root)
    // Express rewrites url while it routes.
    const url = request.url ?? ''
    const size = events ? countBody(response) : undefined
    if (size && tables) root.access = new Access(tables)
    function complete() {
      if (root.endTimeUnixNano) return
      // Without a hooked Router, Express still exposes the template relative to its
      // mount here. baseUrl can contain resolved route parameters; never use it,
      // originalUrl or url.
      try {
        const route = request.route
        root.route(expressRoute(request) ?? (Array.isArray(route?.stack) ? routePattern(route.path) : routes.get(request)?.template))
      } catch { /* a framework may expose route through an accessor */ }
      root.finish(queue, !response.writableFinished, response.headersSent ? response.statusCode : undefined)
      const event = size && httpEvent(root, request, response, size(), url, paths)
      const { access } = root
      root.access = undefined
      const noted = attempt(() => access?.finish(request, routes.get(request)?.request))
      if (event) queue.enqueue(event.unmatched ? event : { ...event, ...noted })
    }
    response.once('finish', complete)
    response.once('close', complete)
  })

  // Completion on a pooled socket can run in another request's context.
  const clients = new WeakMap<object, Span>()
  function start({ request }: ClientEvent) {
    const parent = active()
    if (!parent || clients.has(request)) return
    const span = new Span('client', 3, parent)
    span.method(request.method)
    if ('origin' in request) {
      const origin = typeof request.origin === 'string' ? URL.parse(request.origin) : request.origin
      if (origin) span.peer(origin.hostname, origin.protocol, Number(origin.port))
    } else {
      request.once('close', () => end({ request }))
    }
    clients.set(request, span)
  }
  function end({ request, response }: ClientEvent) {
    const span = clients.get(request)
    if (!span || (response?.statusCode && response.statusCode < 200 && response.statusCode !== 101)) return
    clients.delete(request)
    if (!('origin' in request)) peer(span, request)
    span.finish(queue, !response, response?.statusCode)
  }
  listen('undici:request:create', start)
  listen('undici:request:headers', end)
  listen('undici:request:error', end)
  listen('http.client.request.created', start)
  listen('http.client.request.start', start)
  listen('http.client.response.finish', end)
  listen('http.client.request.error', end)
}
