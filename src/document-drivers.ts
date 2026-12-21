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
  redis: { _autoPipelines?: Map<string, object> }
  isCluster: boolean
  options: { host?: string; port?: number; path?: string; sentinels?: unknown }
}

function mongo(target: DriverClass | undefined, operation: string, ...methods: string[]) {
  for (const method of methods) {
    patch<MongoReceiver>(target?.prototype, method, original => function () {
      if (!this || !active()) return Reflect.apply(original, this, arguments)
      const options = (this.client ?? this).options
      const server = options?.hosts?.[0]
      const finish = startDatabase({
        system: 'mongodb', operation,
        host: options?.srvHost ?? server?.host,
        port: options?.srvHost ? undefined : server?.port,
        database: this.dbName ?? this.databaseName ?? this.namespace?.db,
      })
      const result = Reflect.apply(original, this, arguments)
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
      const { host, port, path, sentinels } = this.options ?? {}
      const finish = startDatabase({
        system: 'redis', operation: command.name,
        host: path || sentinels ? undefined : host,
        port: path || sentinels ? undefined : port,
      })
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
  // countDocuments consume these cursors; insertMany delegates to bulkWrite.
  mongo(driver.FindCursor, 'FIND', '_initialize')
  mongo(driver.AggregationCursor, 'AGGREGATE', '_initialize')
  mongo(driver.FindCursor, 'EXPLAIN', 'explain')
  mongo(driver.AggregationCursor, 'EXPLAIN', 'explain')
  mongo(driver.FindCursor, 'COUNT', 'count')
  mongo(driver.Collection, 'COUNT', 'count', 'estimatedDocumentCount')
  mongo(driver.Collection, 'DISTINCT', 'distinct')
  mongo(driver.Collection, 'INSERT', 'insertOne')
  mongo(driver.Collection, 'UPDATE', 'updateOne', 'updateMany', 'replaceOne')
  mongo(driver.Collection, 'DELETE', 'deleteOne', 'deleteMany')
  mongo(driver.Collection, 'FINDANDMODIFY', 'findOneAndDelete', 'findOneAndReplace', 'findOneAndUpdate')
  mongo(driver.Collection, 'BULKWRITE', 'bulkWrite')
  mongo(driver.MongoClient, 'BULKWRITE', 'bulkWrite')
  mongo(driver.Db, 'COMMAND', 'command')
}
