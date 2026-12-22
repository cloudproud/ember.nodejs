import type { IncomingMessage } from 'node:http'
import { patch } from './database.js'
import { routePattern } from './span.js'

type Next = (error?: unknown) => void
type Handler = (request: IncomingMessage, response: unknown, next: Next) => unknown
interface Layer { handleRequest?: Handler; handle_request?: Handler }
interface Router { stack: Layer[] }
interface Match { prefix: string; template: string }

const matches = new WeakMap<IncomingMessage, Match>()

/** The full matched template; empty when routing passed every handler, undefined without an observed match. */
export function expressRoute(request: IncomingMessage) {
  return matches.get(request)?.template
}

// Neither req.route nor req.baseUrl holds a mount's template: baseUrl is the actual
// path, and Express resets it before an outer error handler answers. A layer either
// answers or calls next, so follow the templates of the layers a request enters.
function follow(layer: Layer, template: string, mount: boolean) {
  const method = layer.handleRequest ? 'handleRequest' : 'handle_request'
  const original = layer[method]
  if (!original) return
  layer[method] = function (request, response, next) {
    let match = matches.get(request)
    if (!match) matches.set(request, match = { prefix: '', template: '' })
    const { prefix, template: previous } = match
    match.template = template && (prefix + (template === '/' ? '' : template) || '/')
    if (mount) match.prefix = match.template
    return original.call(this, request, response, error => {
      match.prefix = prefix
      // An error keeps the route that failed; 'route' and 'router' only leave it.
      if (!error || error === 'route' || error === 'router') match.template = previous
      next(error)
    })
  }
}

export function instrumentExpress(_name: string, value: unknown) {
  const { Router } = value as { Router: { prototype?: { use?: unknown } } }
  // Express 4 routers inherit from the Router function itself.
  const proto = Router.prototype?.use ? Router.prototype : Router
  for (const method of ['use', 'route']) {
    patch<Router>(proto, method, original => function (...args) {
      const known = this.stack.length
      const result = original.apply(this, args)
      const mount = method === 'use'
      const template = routePattern(args[0])
      if (!mount || template && template !== '/') {
        for (const layer of this.stack.slice(known)) follow(layer, (mount ? template?.replace(/\/$/, '') : template) ?? '', mount)
      }
      return result
    })
  }
}
