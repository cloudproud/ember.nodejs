import { subscribe } from 'node:diagnostics_channel'
import { insideDriver, startDatabase } from './database.js'
import { instrumentDocument } from './document-drivers.js'
import { instrumentSql } from './sql-drivers.js'

interface Notification {
  query?: string
  command?: string
  database?: string
  serverAddress?: string
  serverPort?: number
}

function observeChannel(channel: string, mysql: boolean) {
  const pending = new WeakMap<object, (failed: boolean) => void>()
  subscribe(`tracing:${channel}:start`, message => {
    if (insideDriver()) return
    const event = message as Notification
    try {
      if (!mysql && (!event.command || /^(auth|hello|client|info|select|readonly|cluster|sentinel|asking|quit)$/i.test(event.command))) return
      const finish = startDatabase({
        system: mysql ? 'mysql' : 'redis', sql: mysql ? event.query : undefined,
        operation: mysql ? undefined : event.command, host: event.serverAddress, port: event.serverPort,
        database: mysql ? event.database : undefined,
      })
      if (finish) pending.set(event, finish)
    } catch { /* a bad notification must not propagate into the driver */ }
  })
  function end(message: unknown, failed: boolean) {
    const finish = pending.get(message as object)
    if (!finish) return
    pending.delete(message as object)
    finish(failed)
  }
  subscribe(`tracing:${channel}:error`, event => end(event, true))
  subscribe(`tracing:${channel}:asyncStart`, event => end(event, false))
}

export function observeDatabases(load: NodeJS.Require, bundled = false) {
  const drivers = new Map([
    ['pg', instrumentSql], ['mysql2', instrumentSql], ['mysql2/promise', instrumentSql],
    ['mongodb', instrumentDocument], ['ioredis', instrumentDocument],
  ])
  // Use the service's own module instances, never SDK copies. Also cover a
  // nested ORM dependency loaded later from a different node_modules tree.
  for (const [name, instrument] of drivers) {
    try { instrument(name, load(name)) } catch { /* optional driver absent or incompatible */ }
  }
  subscribe('tracing:module.require:end', event => {
    const { id, result } = event as { id: string; result: unknown }
    const instrument = drivers.get(id)
    if (instrument && result) {
      try { instrument(id, result) } catch { /* unsupported driver version */ }
    }
  })
  if (!bundled) return
  observeChannel('mysql2:query', true)
  observeChannel('mysql2:execute', true)
  observeChannel('ioredis:command', false)
}
