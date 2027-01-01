import { active } from './span.js'

// What the database gave and changed for one request, and for whom (`ember.v1.Access`). It goes no further than the core in
// this process, which makes names, forms and keyed hashes of it and drops it before it seals anything.

const maxStatements = 64
// A request mostly looks things up before it changes them: keep room for the changes.
const maxReads = 48
const maxClaims = 32
const maxRows = 12
const maxBound = 1024
const maxColumns = 48
const maxName = 128
const maxText = 64
/** Encoded bytes of statements and claims. With the largest person it stays below 64 KiB. */
const maxBytes = 54 << 10
const maxReadBytes = maxBytes * 3 / 4

/** Stands for a value of which only counts that there is one. */
const something = '…'

type Plain = string | number | boolean | null
type Cell = { truth: boolean } | { number: number } | { text: string } | Record<string, never>
interface Rows { columns: string[]; cells: Cell[] }
/** A statement that ran, with values that need no more than a cell each. */
interface Ran { text: string; mysql: boolean; bound: Plain[]; names: string[]; count: number; columns: string[]; cells: Plain[] }
interface Claim { name: string; allowed: boolean; kind: string }

/** What a statement gave: rows as objects or arrays, and the names of their columns. */
export interface Returned {
  count: number
  columns?: string[]
  rows?: unknown[]
}

/** Nothing here may ever fail the service. */
export function attempt<T>(work: () => T) {
  try { return work() } catch { /* leave it out */ }
}

/** A property the object holds itself. Never runs a getter. */
export function own(record: unknown, name: PropertyKey): unknown {
  return typeof record === 'object' && record !== null ? Object.getOwnPropertyDescriptor(record, name)?.value : undefined
}

/** The same for a value to send: of one behind a getter only that it is there, for nothing says that it is empty. */
function held(record: object, name: string): unknown {
  const property = Object.getOwnPropertyDescriptor(record, name)
  return property && 'value' in property ? property.value : something
}

export function shortText(value: string) {
  return value.length <= maxText && Buffer.byteLength(value) <= maxText && value.isWellFormed() ? value : something
}

/** All that is kept of a value: a number, a yes or no or a short text as it is, of anything else only that it is there. */
function plain(value: unknown): Plain {
  switch (typeof value) {
    case 'string': return shortText(value)
    case 'number': return Number.isSafeInteger(value) ? value : something
    case 'bigint': return shortText(String(value))
    case 'boolean': return value
    case 'undefined': return null
    default: return value === null ? null : something
  }
}

/** The most bytes its cell takes when encoded. */
const cellSize = (value: Plain) => typeof value === 'string' ? Buffer.byteLength(value) + 4 : typeof value === 'number' ? 11 : 4

function cellOf(value: Plain): Cell {
  if (typeof value === 'string') return { text: value }
  if (typeof value === 'number') return { number: value }
  return value === null ? {} : { truth: value }
}

const namesSize = (names: string[]) => names.reduce((size, name) => size + Buffer.byteLength(name) + 4, 0)

/** The columns of whoever is signed in that say something, or that they are empty, and their id. Undefined without an id. */
function personOf(record: unknown): { id: string; row: Rows; partial: boolean } | undefined {
  // A model keeps its columns in an object of its own: Sequelize in dataValues, Mongoose in _doc.
  const row = [own(record, 'dataValues'), own(record, '_doc')].find(inner => typeof inner === 'object' && inner) ?? record
  const key = ['id', '_id', 'sub', 'userId', 'user_id', 'uid'].find(name => {
    const value = own(row, name)
    return typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'bigint'
  })
  if (!key) return
  const id = String(own(row, key))
  if (Buffer.byteLength(id) > 256) return
  const columns: string[] = []
  const cells: Cell[] = []
  // The core keeps 32 traits. Retain the selected column under its own redaction path.
  const names = Object.keys(row as object)
  const at = names.indexOf(key)
  if (at > 0) {
    names.splice(at, 1)
    names.unshift(key)
  }
  let partial = false
  for (const name of names) {
    const value = plain(held(row as object, name))
    if (value === something || Buffer.byteLength(name) > maxName) continue
    if (cells.length === maxColumns) {
      partial = true
      break
    }
    columns.push(name.toWellFormed())
    cells.push(cellOf(value))
  }
  return { id: id.toWellFormed(), row: { columns, cells }, partial }
}

// The first word of a statement, past parentheses and comments. Every alternative starts differently, so it cannot backtrack.
const firstWord = /^(?:[\s(]|\/\*(?:[^*]|\*(?!\/))*\*\/|(?:--|#)[^\n]*(?:\n|$))*([a-z]+)/i
// The core reads no records from WITH, but it does see which secret columns go by another name there.
const reads = new Set(['select', 'with'])
const writes = new Set(['insert', 'replace', 'update', 'delete'])
const firstTable = /\b(?:from|into|update)\s+(?:only\s+)?([^\s,;()]+)/i

/** The statement's first keyword in lower case, undefined when it has none. */
export const verbOf = (sql: string) => firstWord.exec(sql)?.[1].toLowerCase()

function withoutEnd(sql: string) {
  let text = sql.trim()
  while (text.endsWith(';')) text = text.slice(0, -1).trimEnd()
  return text
}

export class Access {
  /** Something was left out. */
  partial = false
  private open = true
  /** Null after the service said that nobody is signed in, undefined when it said nothing. */
  private person?: ReturnType<typeof personOf> | null
  private statements: Ran[] = []
  private reads = 0
  private readonly claims = new Map<string, Claim>()
  private size = 0

  /** `skipped`: tables, in lower case, whose statements are left out. */
  constructor(private readonly skipped: ReadonlySet<string>) {}

  setPerson(record: unknown) {
    this.person = personOf(record) ?? null
  }

  claim(name: string, allowed: boolean, kind: string) {
    const key = JSON.stringify([name, allowed, kind])
    const size = Buffer.byteLength(name) + Buffer.byteLength(kind) + 10
    if (this.claims.has(key)) return
    if (this.claims.size >= maxClaims || this.size + size > maxBytes) this.partial = true
    else {
      this.size += size
      this.claims.set(key, { name: name.toWellFormed(), allowed, kind: kind.toWellFormed() })
    }
  }

  /**
   * A statement about to run, with its values by position or by name. Call the result with what it gave, before the service
   * gets that. Undefined when the statement is left out.
   */
  statement(sql: string, mysql: boolean, values?: unknown): ((returned: Returned) => void) | undefined {
    const verb = verbOf(sql)
    if (!verb || !reads.has(verb) && !writes.has(verb) || this.skips(sql)) return
    const write = writes.has(verb)
    const full = (size: number) => this.statements.length >= maxStatements || !write && this.reads >= maxReads
      || this.size + size > (write ? maxBytes : maxReadBytes)
    if (full(sql.length)) {
      this.partial = true
      return
    }
    const text = withoutEnd(sql).toWellFormed()
    const names = typeof values === 'object' && values && !Array.isArray(values) ? Object.keys(values) : undefined
    const given = names ?? (Array.isArray(values) ? values : [])
    if (given.length > maxBound) this.partial = true
    const bound: Plain[] = given.slice(0, maxBound).map((value: unknown) => plain(names ? held(values as object, value as string) : value))
    return ({ count, columns = [], rows = [] }) => {
      if (!this.open) return
      const cells: Plain[] = []
      let size = Buffer.byteLength(text) + namesSize(names ?? []) + namesSize(columns) + 32
      for (const value of bound) size += cellSize(value)
      // An array has every column in its order. An object has only the last of two with one name, and a driver can name them otherwise.
      const known = columns.length && rows.length && (Array.isArray(rows[0])
        || new Set(columns).size === columns.length && columns.every(name => Object.hasOwn(rows[0] as object, name)))
      if (known) {
        for (const row of rows.slice(0, maxRows) as Record<string | number, unknown>[]) {
          const array = Array.isArray(row)
          for (let i = 0; i < columns.length; i++) {
            const value = plain(row[array ? i : columns[i]])
            size += cellSize(value)
            cells.push(value)
          }
        }
      } else if (rows.length) this.partial = true
      if (full(size)) {
        this.partial = true
        return
      }
      this.size += size
      if (!write) this.reads++
      this.statements.push({ text, mysql, bound, names: names?.slice(0, maxBound) ?? [], count: Number.isSafeInteger(count) && count > 0 ? count : 0, columns, cells })
    }
  }

  private skips(sql: string) {
    const written = this.skipped.size && firstTable.exec(sql)?.[1]
    if (!written) return false
    const table = written.replace(/[`"[\]]/g, '').toLowerCase()
    // With an odd number of quotes the name goes on after a space.
    return (written.length - table.length) % 2 === 0 && (this.skipped.has(table) || this.skipped.has(table.slice(table.lastIndexOf('.') + 1)))
  }

  /**
   * The two fields of the request's event, undefined when nobody is signed in. Keeps nothing and takes nothing more. A
   * framework leaves whoever it let in as `user` on one of `requests`; that counts when the service did not say who it is.
   */
  finish(...requests: unknown[]) {
    const { person = requests.map(request => personOf(own(request, 'user'))).find(Boolean), partial } = this
    const statements = person && this.statements.map(({ text, mysql, bound, names, count, columns, cells }) => ({
      text, mysql, bound: bound.map(cellOf), names: names.map(name => name.toWellFormed()), count,
      ...cells.length && { rows: { columns: columns.map(name => name.toWellFormed()), cells: cells.map(cellOf) } },
    }))
    const claims = [...this.claims.values()]
    this.open = false
    this.person = undefined
    this.statements = []
    this.claims.clear()
    return person ? { principal: person.id, access: { who: person.row, statements, claims, partial: partial || person.partial } } : undefined
  }
}

/** Undefined when nothing of it is to be collected. */
export function accessTables(options: { access?: boolean; frameworkTables?: string | string[] }): ReadonlySet<string> | undefined {
  if (!(options.access ?? /^(?:1|true)?$/i.test(process.env.EMBER_ACCESS?.trim() ?? ''))) return
  const tables = options.frameworkTables ?? process.env.EMBER_FRAMEWORK_TABLES ?? 'session,sessions'
  return new Set([tables].flat().join().split(',').map(table => table.trim().toLowerCase()).filter(Boolean))
}

/**
 * Say whose request this is: the row of the signed-in user as your database returned it, or what you know of them, such as
 * `{ id, role, organisation_id }`. The last call wins, null forgets. With it Ember learns who may do what with which records.
 * Of the columns only names, forms and keyed hashes leave this process. The id also goes along as the request's user: as a
 * keyed hash, and in the encrypted evidence.
 */
export function setPerson(record: object | null | undefined) {
  attempt(() => active()?.root.access?.setPerson(record))
}

/** What your own check said: whether the person may do `name`, such as `update-order`. `kind` is the table it was about. */
export function claim(name: string, allowed: boolean, kind = '') {
  attempt(() => active()?.root.access?.claim(name, Boolean(allowed), kind))
}

export interface StatementResult {
  /** The values sent beside the text: an array for `?` and `$1`, an object for `:name`. */
  values?: readonly unknown[] | Readonly<Record<string, unknown>>
  /** The rows it returned, as objects. The first 12 count. */
  rows?: readonly object[]
  /** How many rows it returned, changed or deleted. Defaults to the number of `rows`. */
  count?: number
  /** Whether it is in the dialect of MySQL and MariaDB. */
  mysql?: boolean
}

/** Tell Ember of a statement that ran on a driver the SDK does not see. For `pg` and `mysql2` it sees them itself. */
export function recordStatement(sql: string, { values, rows = [], count = rows.length, mysql = false }: StatementResult = {}) {
  attempt(() => {
    const columns = Object.keys(rows[0] ?? {})
    active()?.root.access?.statement(sql, Boolean(mysql), values)?.({
      count: Number(count), columns, rows: rows.slice(0, maxRows).map(row => columns.map(name => held(row, name))),
    })
  })
}
