import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { accessTables } from './access.js'
import { observeModules } from './drivers.js'
import { clientReader, type ReadClient } from './client-address.js'
import { fingerprintReader, type ReadFingerprint } from './fingerprint.js'
import { eventsEnabled, pathsEnabled } from './http-event.js'
import { observeHttp } from './http.js'
import { openQueue, type Options } from './processor.js'
import { manualDatabase } from './database.js'
import { active, install, sensor, Span } from './span.js'

export type { Options }
export { claim, recordStatement, setPerson } from './access.js'

/** Start once per process or worker. Enrollment runs in the background. */
export function register(options: Options = {}) {
  if (sensor()) return
  let client: ReadClient | undefined
  let fingerprint: ReadFingerprint
  try {
    client = clientReader(options)
    fingerprint = fingerprintReader(options)
  } catch {
    console.warn('[Ember] trustedProxies (EMBER_TRUSTED_PROXIES) must be networks such as 10.0.0.0/8; tracing disabled.')
    return
  }
  const queue = openQueue(options)
  if (!queue) return
  const context = new AsyncLocalStorage<Span>()
  install({ queue, context })
  observeHttp(queue, context, {
    events: eventsEnabled(options.http), paths: pathsEnabled(options.unmatchedPaths), client, fingerprint,
    tables: accessTables(options),
  })
  observeModules(createRequire(resolve(process.argv[1] || 'package.json')))
  process.once('beforeExit', flush)
}

/** Set a static route template, never a request URL. The first template wins. */
export function setRoute(template: string) {
  const span = active()
  if (span?.kind === 2) span.route(template)
}

/**
 * Name something the client's software shows of itself, such as the version of your app, so that Ember can follow a
 * client that changes its address. The last value of a key wins, also over the SDK's own. Never pass who the user is.
 */
export function setFingerprint(key: string, value: string) {
  active()?.root.fingerprint(key, value)
}

/** Counts of spans and HTTP events since registration, including any batch in flight. */
export function getStats() {
  return sensor()?.queue.stats()
}

/** Wait up to four seconds for already queued spans and events. Use at shutdown, not per request. */
export async function flush() {
  await sensor()?.queue.forceFlush()
}

async function runSpan<T>(span: Span, run: () => T | Promise<T>): Promise<T> {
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

type Client = { db: string; operation: string; sql?: string } | { rpc: string } | { queue: string }
const selector = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/

/** Use static selectors. For an unsupported SQL driver, pass the parameterized statement in sql, never its arguments. */
export async function traceClient<T>(client: Client, run: () => Promise<T>): Promise<T> {
  const parent = active()
  if (!parent) return run()
  const span = new Span('client', 'queue' in client ? 4 : 3, parent)
  if ('db' in client) {
    if (!selector.test(client.db) || !selector.test(client.operation)) return run()
    manualDatabase(span, client.db, client.operation, client.sql)
  } else if ('queue' in client) {
    if (!selector.test(client.queue)) return run()
    span.text('messaging.system', client.queue)
  } else {
    if (!selector.test(client.rpc)) return run()
    span.text('rpc.system.name', client.rpc)
  }
  return runSpan(span, run)
}

/**
 * Trace a background job, such as a consumed message or a scheduled task. `name` must be
 * static, never an ID or argument. Inside an active request or job it is a step of that one.
 */
export async function traceJob<T>(name: string, run: () => T | Promise<T>): Promise<T> {
  if (!sensor() || typeof name !== 'string' || !/^[A-Za-z0-9_./{}:*$[\]-]{1,128}$/.test(name)) return run()
  const parent = active()
  // Work that merely follows a finished request is a job of its own.
  const span = parent && !parent.endTimeUnixNano ? new Span(`job:${name}`, 1, parent) : new Span('job', 5)
  span.text('ember.job', name)
  return runSpan(span, run)
}
