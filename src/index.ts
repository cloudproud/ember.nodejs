import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { observeModules } from './drivers.js'
import { observeHttp } from './http.js'
import { openQueue, type Options } from './processor.js'
import { active, install, sensor, Span } from './span.js'

export type { Options }

/** Start once per process or worker. Enrollment runs in the background. */
export function register(options: Options = {}) {
  if (sensor()) return
  const queue = openQueue(options)
  if (!queue) return
  const context = new AsyncLocalStorage<Span>()
  install({ queue, context })
  observeHttp(queue, context)
  observeModules(createRequire(resolve(process.argv[1] || 'package.json')))
  process.once('beforeExit', flush)
}

/** Set a static route template, never a request URL. The first template wins. */
export function setRoute(template: string) {
  const span = active()
  if (span?.kind === 2) span.route(template)
}

/** Span counts since registration, including any batch in flight. */
export function getStats() {
  return sensor()?.queue.stats()
}

/** Wait up to four seconds for already queued spans. Use at shutdown, not per request. */
export async function flush() {
  await sensor()?.queue.forceFlush()
}

type Client = { db: string; operation: string } | { rpc: string } | { queue: string }
const selector = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/

/** Trace an async database call, RPC or queue publish with static selectors. Never pass a query or arguments. */
export async function traceClient<T>(client: Client, run: () => Promise<T>): Promise<T> {
  const parent = active()
  if (!parent) return run()
  const span = new Span('client', 'queue' in client ? 4 : 3, parent)
  if ('db' in client) {
    if (!selector.test(client.db) || !selector.test(client.operation)) return run()
    span.text('db.system.name', client.db)
    span.text('db.operation.name', client.operation)
  } else if ('queue' in client) {
    if (!selector.test(client.queue)) return run()
    span.text('messaging.system', client.queue)
  } else {
    if (!selector.test(client.rpc)) return run()
    span.text('rpc.system.name', client.rpc)
  }
  const { queue, context } = sensor()!
  let failed = false
  try {
    return await context.run(span, run)
  } catch (error) {
    failed = true
    throw error
  } finally {
    span.finish(queue, failed)
  }
}
