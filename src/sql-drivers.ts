import { errorMonitor, EventEmitter } from 'node:events'
import { startDatabase, patch } from './database.js'
import { active, sensor } from './span.js'

type Finish = (failed: boolean, result?: unknown, fields?: unknown) => void
type Callback = (...args: unknown[]) => unknown
type Driver = Partial<Record<'Client' | 'Connection' | 'Pool' | 'PromisePool', { prototype: object }>>
interface Peer {
  host?: string
  port?: number
  socketPath?: string
  database?: string
}
interface Connection extends EventEmitter, Peer {
  config?: Peer
  processID?: number
  threadId?: number
}

function isCallback(value: unknown): value is Callback {
  return typeof value === 'function'
}

// A waiter can be dispatched from an unrelated request's release(), and a
// query callback from the socket owner's context. Restore only Ember's store.
function bind(callback: Callback, finish?: Finish) {
  const context = sensor()?.context
  const parent = context?.getStore()
  return function (this: unknown, ...args: unknown[]) {
    finish?.(!!args[0], args[1], args[2])
    if (!context || context.getStore() === parent) return callback.apply(this, args)
    const run = () => callback.apply(this, args)
    return parent ? context.run(parent, run) : context.exit(run)
  }
}

const pendingStreams = new WeakMap<EventEmitter, Set<() => void>>()
function streams(connection: EventEmitter) {
  // Don't add one listener per queued stream to a shared connection.
  const existing = pendingStreams.get(connection)
  if (existing) return existing
  const pending = new Set<() => void>()
  pendingStreams.set(connection, pending)
  connection.on(errorMonitor, () => {
    for (const fail of pending) fail()
  })
  return pending
}

function watch(command: EventEmitter, finish: Finish, connection?: EventEmitter) {
  // errorMonitor observes failures without swallowing unhandled 'error' events.
  // mysql2 sends fatal transport errors to the connection, not the stream.
  const pending = connection && streams(connection)
  function done(failed: boolean, result?: unknown) {
    command.off('end', end)
    command.off(errorMonitor, error)
    pending?.delete(error)
    finish(failed, result)
  }
  const error = () => done(true)
  const end = (result?: unknown) => done(false, result)
  command.once(errorMonitor, error)
  command.once('end', end)
  pending?.add(error)
}

// A unix socket's path is the server's address, without a port.
function peer(connection: Connection, pg: boolean) {
  const { host, port, socketPath, database } = connection.config ?? connection
  const id = pg ? connection.processID : connection.threadId
  return {
    system: pg ? 'postgresql' as const : 'mysql' as const,
    host: !pg && socketPath || host,
    port: !pg && socketPath ? undefined : port,
    database,
    connectionId: typeof id === 'number' ? id : undefined,
  }
}

// Both mysql2 entry points share BaseConnection. Install there once, even
// when the first client observed is a subclass checked out from a pool.
const connections = new WeakSet<object>()
function instrumentConnection(proto: object | undefined, pg: boolean) {
  while (proto && !Object.hasOwn(proto, 'query')) proto = Object.getPrototypeOf(proto)
  if (!proto || connections.has(proto)) return
  connections.add(proto)
  if (pg) instrumentConnect(proto)
  for (const method of pg ? ['query'] : ['query', 'execute']) {
    patch<Connection>(proto, method, original => function (...args) {
      if (!this || !active()) return original.apply(this, args)
      const input = args[0]
      // Read the template before mysql2 formats the command in place. Don't
      // invoke accessors or look at values, even for named placeholders.
      const sql = typeof input === 'string' ? input
        : input && Object.getOwnPropertyDescriptor(input, pg ? 'text' : 'sql')?.value
      const finish = startDatabase({ ...peer(this, pg), sql: typeof sql === 'string' ? sql : undefined })
      if (!finish) return original.apply(this, args)

      try {
        const field = pg ? 'callback' : 'onResult'
        const index = typeof args[1] === 'function' ? 1 : 2
        const positional = args[index]
        const embedded = typeof input === 'object' && input && Object.getOwnPropertyDescriptor(input, field)?.value
        let callback = true
        if (input instanceof EventEmitter && isCallback(embedded)) {
          // Both pg.Query and mysql2's pooled Query carry their own callback.
          const notify = bind(embedded, finish)
          Reflect.set(input, field, function wrapped(this: unknown, ...args: unknown[]) {
            if (Reflect.get(input, field) === wrapped) Reflect.set(input, field, embedded)
            return notify.apply(this, args)
          })
        } else if (isCallback(positional)) {
          args[index] = bind(positional, finish)
        } else if (pg && input && typeof input === 'object' && isCallback(embedded)) {
          // Keep the caller's (possibly frozen) pg config reusable.
          args[0] = Object.create(input, { callback: { value: bind(embedded, finish) } })
        } else {
          callback = false
        }
        const result = original.apply(this, args)
        if (callback) return result
        // mysql2 commands have a throwing .then(); they are not promises.
        if (result instanceof EventEmitter) watch(result, finish, pg ? undefined : this)
        else if (pg && result && typeof result === 'object' && 'then' in result && typeof result.then === 'function') {
          return result.then((value: unknown) => {
            finish(false, value)
            return value
          }, (error: unknown) => {
            finish(true)
            throw error
          })
        }
        return result
      } catch (error) {
        finish(true)
        throw error
      }
    })
  }
}

// Queries never start on a connection that failed. Record only the failure:
// successful connects depend on the pool, not on the request.
function instrumentConnect(proto: object) {
  patch<Connection>(proto, 'connect', original => function (...args) {
    const finish = active() && startDatabase(peer(this, true))
    if (!finish) return original.apply(this, args)
    const callback = args[0]
    if (isCallback(callback)) {
      args[0] = function (this: unknown, ...result: unknown[]) {
        if (result[0]) finish(true)
        return callback.apply(this, result)
      }
      return original.apply(this, args)
    }
    return (original.apply(this, args) as Promise<unknown>).catch((error: unknown) => {
      finish(true)
      throw error
    })
  })
}

function instrumentPool(proto: object | undefined, pg: boolean) {
  const method = pg ? 'connect' : 'getConnection'
  patch<{ config: { connectionConfig: Peer } }>(proto, method, original => function (...args) {
    const callback = args[0]
    if (isCallback(callback)) {
      const pool = this
      args[0] = bind(pg ? callback : function (this: unknown, ...result: unknown[]) {
        if (result[0]) startDatabase(peer(pool.config.connectionConfig as Connection, false))?.(true)
        if (result[1]) instrumentConnection(Object.getPrototypeOf(result[1]), false)
        return callback.apply(this, result)
      })
    }
    return original.apply(this, args)
  })
}

export function instrumentSql(name: string, value: unknown) {
  // Optional CommonJS exports; patch skips missing classes and methods.
  const driver = value as Driver
  if (name === 'mysql2/promise') {
    // This entry point doesn't export the underlying callback classes. Patch
    // those on first use rather than tracing both layers of the same call.
    for (const method of ['query', 'execute']) {
      patch<{ connection: object }>(driver.Connection?.prototype, method, original => function (...args) {
        if (this?.connection && active()) instrumentConnection(Object.getPrototypeOf(this.connection), false)
        return original.apply(this, args)
      })
      patch<{ pool: object }>(driver.PromisePool?.prototype, method, original => function (...args) {
        if (this?.pool) instrumentPool(Object.getPrototypeOf(this.pool), false)
        return original.apply(this, args)
      })
    }
  } else {
    const pg = name === 'pg'
    instrumentConnection((pg ? driver.Client : driver.Connection)?.prototype, pg)
    instrumentPool(driver.Pool?.prototype, pg)
  }
}
