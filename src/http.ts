import type { AsyncLocalStorage } from 'node:async_hooks'
import { subscribe } from 'node:diagnostics_channel'
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http'
import type { FastifyInstance } from 'fastify'
import type { Queue } from './processor.js'
import { active, remoteParent, Span } from './span.js'

interface ServerEvent {
  request: IncomingMessage & { route?: { path?: unknown; stack?: unknown } }
  response: ServerResponse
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

export function observeHttp(queue: Queue, context: AsyncLocalStorage<Span>) {
  const routes = new WeakMap<IncomingMessage, string>()
  listen<{ fastify: FastifyInstance }>('fastify.initialization', ({ fastify }) => {
    fastify.addHook('onRequest', (request, _reply, done) => {
      const template = request.routeOptions?.url
      if (template) routes.set(request.raw, template)
      done()
    })
  })

  listen<ServerEvent>('http.server.request.start', ({ request, response }) => {
    const header = request.headers.traceparent
    const root = new Span('request', 2, typeof header === 'string' ? remoteParent(header) : undefined)
    root.method(request.method)
    context.enterWith(root)
    function complete() {
      if (root.endTimeUnixNano) return
      // Express exposes the matched template here. baseUrl can contain
      // resolved route parameters; never use it, originalUrl or url.
      try {
        const route = request.route
        root.route(Array.isArray(route?.stack) ? route.path : routes.get(request))
      } catch { /* a framework may expose route through an accessor */ }
      root.finish(queue, !response.writableFinished, response.headersSent ? response.statusCode : undefined)
    }
    response.once('finish', complete)
    response.once('close', complete)
  })
}

export function observeClients(queue: Queue) {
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
      span.peer(request.host, request.protocol, request.socket?.remotePort)
      request.once('close', () => end({ request }))
    }
    clients.set(request, span)
  }
  function end({ request, response }: ClientEvent) {
    const span = clients.get(request)
    if (!span || (response?.statusCode && response.statusCode < 200 && response.statusCode !== 101)) return
    clients.delete(request)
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
