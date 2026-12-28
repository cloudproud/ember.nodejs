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

export function manualDatabase(span: Span, system: string, operation: string, sql?: string) {
  span.text('db.system.name', system)
  span.text('db.operation.name', operation)
  if (!sql || !['postgresql', 'mysql', 'mariadb'].includes(system)) return
  const parsed = normalize(sql, system !== 'postgresql')
  if (parsed?.template && commands.has(parsed.verb) && parsed.verb === operation.toUpperCase()) {
    span.text('db.query.template', parsed.template)
  }
}

// A manual wrapper owns the timing and outcome of its first matching query.
// A second query, even a concurrent one, needs its own attributes and timing.
const claimed = new WeakSet<Span>()
function selector(span: Span, key: string) {
  const attribute = span.attributes.find(a => a.key === key)
  if (attribute && 'stringValue' in attribute.value) return attribute.value.stringValue
}

export function startDatabase(details: Query) {
  const parent = active()
  if (!parent) return
  const { system, sql, host, port, database, connectionId } = details
  const manual = parent.kind === 3 && selector(parent, 'db.system.name')
  if (manual && !sql) return
  const normalized = sql ? normalize(sql, system === 'mysql') : undefined
  // The leading keyword of a statement too long to parse is still its operation.
  const op = normalized?.verb ?? details.operation ?? (sql && /^[\s(]*([a-z]+)\b/i.exec(sql)?.[1])
  const verb = typeof op === 'string' && op.length <= 32 ? op.toUpperCase() : undefined
  const wrapped = (manual === system || manual === 'mariadb' && system === 'mysql') && !parent.endTimeUnixNano
    && !claimed.has(parent) && verb && selector(parent, 'db.operation.name')?.toUpperCase() === verb
  const span = wrapped ? parent : new Span('client', 3, parent)
  if (wrapped) claimed.add(parent)
  else span.text('db.system.name', system)
  if (verb && commands.has(verb)) {
    if (!wrapped) span.text('db.operation.name', verb)
    if (normalized?.template && !(wrapped && selector(span, 'db.query.template'))) {
      span.text('db.query.template', normalized.template)
    }
  }
  if (typeof host === 'string') span.peer(host, '', port)
  if (typeof database === 'string' && /^[^\x00-\x1f\x7f]{1,256}$/.test(database)) span.text('db.namespace', database)
  if (connectionId && Number.isSafeInteger(connectionId) && connectionId > 0) span.text('db.connection.id', String(connectionId))
  const { queue } = sensor()!
  return (failed: boolean, result?: unknown, fields?: unknown) => {
    if (span.endTimeUnixNano) return
    if (!failed && result && typeof result === 'object' && verb) recordCount(span, system, verb, result, fields)
    if (!wrapped) span.finish(queue, failed)
  }
}

// Inspect only driver metadata, never a row. Multi-statement results don't
// have one count: pg returns an array and mysql2 returns nested field lists.
function recordCount(span: Span, system: string, verb: string, result: object, fields: unknown) {
  const select = verb === 'SELECT'
  if (!select && verb !== 'INSERT' && verb !== 'UPDATE' && verb !== 'DELETE' && verb !== 'REPLACE') return
  let count: unknown
  if (system === 'postgresql') {
    if ('rowCount' in result) count = result.rowCount
  } else if (system === 'mysql') {
    if (select && Array.isArray(result) && Array.isArray(fields) && !Array.isArray(fields[0])) count = result.length
    else if (!select && 'affectedRows' in result) count = result.affectedRows
  }
  if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
    const key = select ? 'db.response.returned_rows' : 'db.response.affected_rows'
    span.attributes.push({ key, value: { intValue: String(count) } })
  }
}
