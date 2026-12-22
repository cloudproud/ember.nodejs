import { subscribe } from 'node:diagnostics_channel'
import { instrumentDocument } from './document-drivers.js'
import { instrumentExpress } from './express.js'
import { instrumentSql } from './sql-drivers.js'

export function observeModules(load: NodeJS.Require) {
  const modules = new Map([
    ['express', instrumentExpress],
    ['pg', instrumentSql], ['mysql2', instrumentSql], ['mysql2/promise', instrumentSql],
    ['mongodb', instrumentDocument], ['ioredis', instrumentDocument],
  ])
  // Use the service's own module instances, never SDK copies. Also cover a
  // nested ORM dependency loaded later from a different node_modules tree.
  for (const [name, instrument] of modules) {
    try { instrument(name, load(name)) } catch { /* optional module absent or incompatible */ }
  }
  subscribe('tracing:module.require:end', event => {
    const { id, result } = event as { id: string; result: unknown }
    const instrument = modules.get(id)
    if (instrument && result) {
      try { instrument(id, result) } catch { /* unsupported version */ }
    }
  })
}
