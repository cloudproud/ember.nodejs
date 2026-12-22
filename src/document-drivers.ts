import { startDatabase, patch } from './database.js'
import { active } from './span.js'

function observe(promise: Promise<unknown>, finish: (failed: boolean) => void) {
  promise.then(() => finish(false), () => finish(true))
}

type DriverClass = { prototype: object }
interface MongoReceiver {
  client?: MongoReceiver
  options?: { hosts?: { host?: string; port?: number }[]; srvHost?: string }
  dbName?: string
  databaseName?: string
  namespace?: { db?: string }
}
interface RedisReceiver {
  isPipeline?: boolean
  redis: RedisReceiver & { _autoPipelines?: Map<string, object> }
  isCluster: boolean
  startupNodes?: (string | number | { host?: string; port?: number | string })[]
  options: { host?: string; port?: number; path?: string; sentinels?: unknown }
}

// insertMany calls bulkWrite before it first yields. Keep the outer operation.
let nested = false
function mongo(target: DriverClass | undefined, operation: string, ...methods: string[]) {
  for (const method of methods) {
    patch<MongoReceiver>(target?.prototype, method, original => function () {
      if (!this || nested || !active()) return Reflect.apply(original, this, arguments)
      const options = (this.client ?? this).options
      const server = options?.hosts?.[0]
      const finish = startDatabase({
        system: 'mongodb', operation,
        host: options?.srvHost ?? server?.host,
        port: server?.port ?? (options?.srvHost ? 27017 : undefined),
        database: this.dbName ?? this.databaseName ?? this.namespace?.db,
      })
      nested = true
      let result
      try {
        result = Reflect.apply(original, this, arguments)
      } finally {
        nested = false
      }
      if (finish && result instanceof Promise) observe(result, finish)
      return result
    })
  }
}

function automatic(pipeline: RedisReceiver) {
  const pending = pipeline.redis._autoPipelines
  if (!pending?.size) return false
  if (!pipeline.isCluster) return pending.get('main') === pipeline
  for (const batch of pending.values()) if (batch === pipeline) return true
  return false
}

// A cluster is known by its first seed; commands can move between its nodes.
function redisPeer({ options, isCluster, startupNodes }: RedisReceiver) {
  if (!isCluster) return options?.path || options?.sentinels ? {} : { host: options?.host, port: options?.port }
  const seed = startupNodes?.[0]
  if (typeof seed !== 'string') return typeof seed === 'object'
    ? { host: seed.host ?? '127.0.0.1', port: Number(seed.port ?? 6379) } : { host: '127.0.0.1', port: seed }
  const url = URL.parse(seed.includes('://') ? seed : `redis://${seed}`)
  return url ? { host: url.hostname, port: Number(url.port || 6379) } : {}
}

function redis(driver: { Redis?: DriverClass; Cluster?: DriverClass; Pipeline?: DriverClass }) {
  // Cluster forwarding and offline-queue replay reuse the same Command, sometimes
  // under the context of a different request. Only its first dispatch owns it.
  const sent = new WeakSet()
  for (const target of [driver.Redis, driver.Cluster, driver.Pipeline]) {
    patch<RedisReceiver>(target?.prototype, 'sendCommand', original => function (value) {
      // ioredis sends a Command object even for commands created by pipelines.
      const command = value as { promise?: Promise<unknown>; name?: string }
      // Automatic pipelines can coalesce multiple requests into one exec tick.
      // Capture them at enqueue; ordinary pipelines start when exec sends them.
      if (!this || (this.isPipeline && !automatic(this)) || sent.has(command) ||
          !(command?.promise instanceof Promise) || typeof command.name !== 'string' ||
          /^(auth|hello|client|info|select|readonly|cluster|sentinel|asking|quit)$/i.test(command.name)) {
        return Reflect.apply(original, this, arguments)
      }
      sent.add(command)
      if (!active()) return Reflect.apply(original, this, arguments)
      // An automatic pipeline sends for its client; it has no peer of its own.
      const client = this.isPipeline ? this.redis : this
      const finish = startDatabase({ system: 'redis', operation: command.name, ...redisPeer(client) })
      if (!finish) return Reflect.apply(original, this, arguments)
      try {
        const result = Reflect.apply(original, this, arguments)
        observe(command.promise, finish)
        return result
      } catch (error) {
        finish(true)
        throw error
      }
    })
  }
}

export function instrumentDocument(name: string, value: unknown) {
  // Optional driver packages expose classes through their CommonJS entry points.
  const driver = value as Record<string, DriverClass>
  if (name === 'ioredis') return redis(driver)
  if (name !== 'mongodb') return
  // Hook execution, not lazy cursor creation or each batch. findOne and
  // countDocuments consume these cursors; findOneAnd* and bulkWrite have no single verb.
  mongo(driver.FindCursor, 'FIND', '_initialize')
  mongo(driver.AggregationCursor, 'AGGREGATE', '_initialize')
  mongo(driver.FindCursor, 'EXPLAIN', 'explain')
  mongo(driver.AggregationCursor, 'EXPLAIN', 'explain')
  mongo(driver.FindCursor, 'COUNT', 'count')
  mongo(driver.Collection, 'COUNT', 'count', 'estimatedDocumentCount')
  mongo(driver.Collection, 'DISTINCT', 'distinct')
  mongo(driver.Collection, 'INSERT', 'insertOne', 'insertMany')
  mongo(driver.Collection, 'UPDATE', 'updateOne', 'updateMany', 'replaceOne')
  mongo(driver.Collection, 'DELETE', 'deleteOne', 'deleteMany')
  mongo(driver.Collection, 'FINDANDMODIFY', 'findOneAndDelete', 'findOneAndReplace', 'findOneAndUpdate')
  mongo(driver.Collection, 'BULKWRITE', 'bulkWrite')
  mongo(driver.MongoClient, 'BULKWRITE', 'bulkWrite')
  mongo(driver.Db, 'COMMAND', 'command')
}
