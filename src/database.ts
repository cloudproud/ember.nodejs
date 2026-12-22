import { active, sensor, Span } from './span.js'
import { normalize } from './sql.js'

type Method<T> = (this: T, ...args: unknown[]) => unknown
const wrapped = new WeakSet<object>()

// A driver's optional promise entry point and callback API can share or
// inherit a prototype. Never wrap the same implementation twice.
export function patch<T = unknown>(target: object | undefined, name: string, wrap: (original: Method<T>) => Method<T>) {
  if (!target) return
  const original = Reflect.get(target, name)
  if (typeof original !== 'function' || wrapped.has(original)) return
  const method = wrap(original)
  wrapped.add(method)
  Reflect.set(target, name, method)
}

interface Query {
  system: 'postgresql' | 'mysql' | 'mongodb' | 'redis'
  sql?: string
  operation?: string
  host?: string
  port?: number
  database?: string
  connectionId?: number
}

// These are readable on the platform. Unknown commands (including custom Redis
// methods and malformed SQL) are never allowed to supply a selector.
const commands = new Set(`SELECT INSERT UPDATE DELETE REPLACE MERGE WITH TRUNCATE COPY CREATE DROP ALTER
BEGIN START COMMIT ROLLBACK SAVEPOINT RELEASE SHOW DESCRIBE EXPLAIN SET USE CALL EXECUTE PREPARE DEALLOCATE
GRANT REVOKE ANALYZE VACUUM LOCK UNLOCK LISTEN NOTIFY UNLISTEN VALUES DO FETCH DECLARE CLOSE
FIND AGGREGATE BULKWRITE COUNT DISTINCT FINDANDMODIFY COMMAND
GET DEL MGET MSET SETEX SETNX GETDEL GETSET EXPIRE PEXPIRE TTL PTTL EXISTS INCR INCRBY DECR DECRBY
HGET HSET HGETALL HMGET HMSET HDEL LPUSH RPUSH LPOP RPOP LRANGE SADD SREM SMEMBERS ZADD ZRANGE ZREM
SCAN KEYS PUBLISH SUBSCRIBE EVAL EVALSHA PING MULTI EXEC`.split(/\s+/))

export function startDatabase(details: Query) {
  const parent = active()
  if (!parent || parent.kind === 3 && parent.attributes.some(a => a.key === 'db.system.name')) return
  const { queue } = sensor()!
  const span = new Span('client', 3, parent)
  const { system, sql, host, port, database, connectionId } = details
  span.text('db.system.name', system)
  const normalized = sql ? normalize(sql, system === 'mysql') : undefined
  // The leading keyword of a statement too long to parse is still its operation.
  const op = normalized?.verb ?? details.operation ?? (sql && /^[\s(]*([a-z]+)\b/i.exec(sql)?.[1])
  if (typeof op === 'string' && op.length <= 32 && commands.has(op.toUpperCase())) {
    span.text('db.operation.name', op.toUpperCase())
    if (normalized?.template) span.text('db.query.template', normalized.template)
  }
  if (typeof host === 'string') span.peer(host, '', port)
  if (typeof database === 'string' && /^[^\x00-\x1f\x7f]{1,256}$/.test(database)) span.text('db.namespace', database)
  if (connectionId && Number.isSafeInteger(connectionId) && connectionId > 0) span.text('db.connection.id', String(connectionId))
  return (failed: boolean) => {
    if (!span.endTimeUnixNano) span.finish(queue, failed)
  }
}
