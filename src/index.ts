import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { active, sensor, start } from './framework.js'
import { observeHttp } from './http.js'

export { traceClient } from './framework.js'

/** Start once per process or worker. Enrollment runs in the background. */
export function register() {
  const current = start()
  if (!current) return
  observeHttp(current.queue, current.context)
  current.observeDatabases(createRequire(resolve(process.argv[1] || 'package.json')))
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
