import { attempt, own, shortText, verbOf, type Access, type Returned } from './access.js'

/** What is used of a mysql2 connection. */
export interface MysqlConnection {
  config?: { namedPlaceholders?: boolean; queryFormat?: unknown }
  format?(sql: string, values: unknown, named?: boolean): string
}

export interface Statement {
  sql: string
  values?: unknown
  /** The connection when mysql2 writes the values into the text itself, as query() does. */
  writer?: MysqlConnection
  /** Whether an object of values belongs to `:name` in the text. */
  named?: boolean
}

const maxValues = 1024
const expands = (value: unknown) => typeof value === 'object' && value !== null && !(value instanceof Date || value instanceof Uint8Array)

/**
 * What mysql2's query() sends. A value can become a list there, assignments or a name, which only mysql2 knows, so it writes
 * the text once more, from a copy of the values without anything large.
 */
function written({ sql, values, writer, named }: Statement, access: Access): Statement {
  if (!writer || values === undefined || values === null) return { sql, values }
  // The service writes the text with a function of its own.
  if (writer.config?.queryFormat) return { sql }
  const given = Array.isArray(values) || named && typeof values === 'object' ? values : [values]
  if (!/\?\?|;/.test(sql) && !Object.keys(given).some(key => expands(own(given, key)))) return { sql, values: given }
  let left = maxValues
  function light(value: unknown): unknown {
    if (typeof value === 'string') return shortText(value)
    if (!expands(value)) return typeof value === 'function' || typeof value === 'object' && value ? '…' : value
    // SQL of the service's own, such as mysql.raw('NOW()').
    if (own(value, 'toSqlString')) return '…'
    const copy: Record<PropertyKey, unknown> | unknown[] = Array.isArray(value) ? [] : {}
    for (const key of Reflect.ownKeys(value as object)) {
      const property = Object.getOwnPropertyDescriptor(value, key)!
      if (!property.enumerable || typeof property.value === 'function' && !Array.isArray(value)) continue
      if (left-- <= 0) {
        access.partial = true
        break
      }
      Reflect.set(copy, key, 'value' in property ? light(property.value) : '…')
    }
    return copy
  }
  return { sql: writer.format!(sql, light(given), named) }
}

const standard = /\be'(?:[^'\\]|\\[^])*'|'[^']*'|"[^"]*"|\$([a-z_]\w*)?\$[^]*?\$\1\$|--[^\n]*|\/\*[^]*?\*\/|;/gi
const mysqlText = /'(?:[^'\\]|\\[^])*'|"(?:[^"\\]|\\[^])*"|`[^`]*`|#[^\n]*|--(?=\s|$)[^\n]*|\/\*[^]*?\*\/|;/g

/** The statements of one text. */
function split(sql: string, mysql: boolean) {
  const parts = []
  let start = 0
  for (const { 0: token, index } of sql.matchAll(mysql ? mysqlText : standard)) {
    if (token !== ';') continue
    parts.push(sql.slice(start, index))
    start = index + 1
  }
  parts.push(sql.slice(start))
  return parts.filter(verbOf)
}

interface PgResult { rowCount?: number | null; rows?: unknown[]; fields?: { name: string }[] }
type Fields = { name: string }[] | undefined

function pgReturned({ rowCount, rows = [], fields = [] }: PgResult = {}): Returned {
  const count = rowCount ?? 0
  // A cursor ends with only the rows it read last.
  return { count, columns: fields.map(field => field.name), rows: rows.length === count ? rows : [] }
}

function mysqlReturned(result: unknown, fields: Fields): Returned {
  if (Array.isArray(result)) return { count: result.length, columns: fields?.map(field => field.name), rows: result }
  return { count: (result as { affectedRows?: number } | undefined)?.affectedRows ?? 0 }
}

/** What came back, one for each statement of the text. */
function returned(mysql: boolean, result: unknown, fields: unknown): Returned[] {
  if (!mysql) return (Array.isArray(result) ? result : [result]).map(pgReturned)
  // For several statements mysql2 gives a list of results, and a list with the fields of each: none for a change.
  const several = Array.isArray(result) && Array.isArray(fields) && fields.length && (!fields[0] || Array.isArray(fields[0]))
  return several ? result.map((one, i) => mysqlReturned(one, fields[i])) : [mysqlReturned(result, fields as Fields)]
}

/** Notes a statement that `pg` or `mysql2` is about to run. Call the result with what the driver gives, before the service gets it. */
export function noteStatement(access: Access, mysql: boolean, statement: Statement) {
  return attempt(() => {
    const { sql, values } = written(statement, access)
    const parts = sql.includes(';') ? split(sql, mysql) : [sql]
    const notes = parts.map(part => access.statement(part, mysql, parts.length === 1 ? values : undefined))
    if (!notes.some(Boolean)) return
    return (result: unknown, fields: unknown) => void attempt(() => {
      const results = returned(mysql, result, fields)
      if (results.length !== parts.length) access.partial = true
      else notes.forEach((note, i) => note?.(results[i]))
    })
  })
}
