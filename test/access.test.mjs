import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { once } from 'node:events'
import mysql from 'mysql2'
import mysqlPromise from 'mysql2/promise'
import pg from 'pg'
import QueryStream from 'pg-query-stream'
import { Access, accessTables, claim, recordStatement, setPerson } from '../dist/access.js'
import { install, Span } from '../dist/span.js'
import { instrumentSql } from '../dist/sql-drivers.js'
import { databases } from './databases.mjs'

const context = new AsyncLocalStorage()
install({ queue: { enqueue() {} }, context })
instrumentSql('pg', pg)
instrumentSql('mysql2', mysql)
instrumentSql('mysql2/promise', mysqlPromise)

const cell = value => 'text' in value ? value.text : 'number' in value ? value.number : 'truth' in value ? value.truth : null
// Every column in its order, also two with one name.
const cells = ({ columns, cells }) => cells.map((value, i) => [columns[i % columns.length], cell(value)])
const table = ({ columns, cells } = { columns: [], cells: [] }) => {
  const rows = []
  for (let i = 0; i < cells.length; i += columns.length) rows.push(Object.fromEntries(columns.map((name, j) => [name, cell(cells[i + j])])))
  return rows
}
/** What a request that does `work` collects, readable. */
async function collect(work, { tables = accessTables({}), requests = [], ...rest } = {}) {
  const { person } = { person: { id: 7 }, ...rest }
  const root = new Span('request', 2)
  root.access = new Access(tables)
  await context.run(root, async () => {
    if (person !== undefined) setPerson(person)
    await work()
  })
  const found = root.access.finish(...requests)
  assert.ok(Buffer.byteLength(JSON.stringify(found) ?? '') < 1 << 18)
  return found && {
    principal: found.principal, who: table(found.access.who)[0], claims: found.access.claims, partial: found.access.partial,
    cells: found.access.statements.map(({ rows }) => rows ? cells(rows) : []),
    statements: found.access.statements.map(({ text, mysql, bound, names, count, rows }) => ({
      text, mysql, count, rows: table(rows), bound: names.length ? Object.fromEntries(names.map((name, i) => [name, cell(bound[i])])) : bound.map(cell),
    })),
  }
}
const trap = { get() { throw new Error('A getter was called') }, enumerable: true }

test('a person is who the service says, else the user on the request; no getter of either runs', async () => {
  const none = () => {}
  const row = Object.defineProperty({
    id: 7, role: 'doctor', admin: false, boss: null, email: 'x'.repeat(65), tags: ['a'], born: new Date(), name: '', big: 12345678901234567890n, rate: 1.5,
  }, 'secret', trap)
  assert.deepEqual(await collect(none, { person: row }), {
    principal: '7', who: { id: 7, role: 'doctor', admin: false, boss: null, name: '', big: '12345678901234567890' }, claims: [], partial: false, cells: [], statements: [],
  })
  const id = async (person, ...requests) => (await collect(none, { person, requests }))?.principal
  assert.equal(await id({ _id: 'a1', sub: 'x' }), 'a1')
  assert.equal(await id({ id: {}, sub: 'auth0|7' }), 'auth0|7')
  assert.equal(await id({ role: 'doctor' }), undefined)
  assert.equal(await id(Object.create({ id: 1 })), undefined)
  class Model { constructor(inner) { Object.assign(this, inner) } get id() { throw new Error('A getter was called') } }
  assert.equal(await id(new Model({ dataValues: { id: 3 } })), '3')
  assert.equal(await id(new Model({ _doc: { _id: 'b2' } })), 'b2')
  assert.equal(await id(undefined, { user: { id: 4 } }), '4')
  assert.equal(await id(undefined, {}, { user: { userId: 5 } }), '5')
  assert.equal(await id(undefined, Object.defineProperty({}, 'user', trap)), undefined)
  assert.equal(await id(undefined, { user: 'jane' }, undefined), undefined)
  assert.equal(await id({ id: 1 }, { user: { id: 4 } }), '1')
  assert.equal(await id(null, { user: { id: 4 } }), undefined)
  assert.equal((await collect(() => { setPerson({ id: 1 }); setPerson({ id: 2 }) })).principal, '2')
})

test('a late id survives both column limits, without relabelling a login claim', async () => {
  const user = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`field_${i}`, i + 1]))
  user.id = 72
  for (const options of [{ person: user }, { person: undefined, requests: [{ user }] }]) {
    const { principal, who, partial } = await collect(() => {}, options)
    assert.equal(principal, '72')
    assert.ok(Object.keys(who).slice(0, 32).includes('id'))
    assert.equal(who.id, 72)
    assert.equal(partial, true)
  }
  const login = await collect(() => {}, { person: { sub: '72' } })
  assert.deepEqual(login.who, { sub: '72' })
  const empty = Object.fromEntries(Array.from({ length: 47 }, (_, i) => [`optional_${i}`, null]))
  const wide = await collect(() => {}, { person: { ...empty, sub: '72', id: null } })
  assert.equal(wide.principal, '72')
  assert.equal(wide.who.sub, '72')
  assert.equal(wide.who.id, undefined)
})

test('values, statements by hand and claims', async () => {
  const letter = { id: '12', state: 'signed', body: 'é'.repeat(33), bad: '\ud83d', open: false, sum: 1.5, made: new Date(), scan: Buffer.from('x'), meta: { a: 1 }, none: null }
  const got = await collect(() => {
    recordStatement('select * from letters where id = :id and x = :x;', { values: { id: 12, x: new Date() }, rows: [letter, letter], mysql: true })
    recordStatement('delete from letters where id = ?', { values: ['a', undefined, 9n], count: 3n })
    recordStatement('select id from letters', { rows: [Object.defineProperty({ id: 1 }, 'made', trap)] })
    recordStatement('select id from letters', { rows: Array(20).fill({ id: 1 }), count: 40 })
    claim('sign', false, 'letters')
    claim('sign', false, 'letters')
    claim('view', true)
  })
  const kept = { id: '12', state: 'signed', body: '…', bad: '…', open: false, sum: '…', made: '…', scan: '…', meta: '…', none: null }
  assert.deepEqual(got.statements.slice(0, 2), [
    { text: 'select * from letters where id = :id and x = :x', mysql: true, count: 2, rows: [kept, kept], bound: { id: 12, x: '…' } },
    { text: 'delete from letters where id = ?', mysql: false, count: 3, rows: [], bound: ['a', null, '9'] },
  ])
  assert.deepEqual(got.statements[2].rows, [{ id: 1, made: '…' }])
  assert.deepEqual([got.statements[3].rows.length, got.statements[3].count], [12, 40])
  assert.deepEqual(got.claims, [{ name: 'sign', allowed: false, kind: 'letters' }, { name: 'view', allowed: true, kind: '' }])
  // Outside a request, and with arguments that are no such thing.
  recordStatement('select 1')
  setPerson({ id: 1 })
  assert.deepEqual((await collect(() => { recordStatement(null); claim(null, true); claim(); recordStatement('select 1', { rows: [null] }) })).claims, [])
  assert.equal((await collect(() => recordStatement('select 1', { count: 'many' }))).statements[0].count, 0)
})

test('only statements about records count, not those about tables of the framework', async () => {
  for (const [sql, kept] of Object.entries({
    'select * from sessions where id = ?': false, 'SELECT * FROM "session" WHERE id = ?': false, 'update `app`.`Sessions` set x = 1': false,
    'insert into public.sessions(k) values (1)': false, 'select * from user_sessions': true, 'select * from "sessions old"': true,
    'select * from letters join sessions on 1 = 1': true, '/* a */ -- b\n (select 1)': true, 'replace into letters values (1)': true,
    begin: false, 'set names utf8': false, 'with a as (select 1) select * from a': true, 'with a as (select * from sessions) select * from a': false, '/* select': false, '': false,
  })) assert.equal((await collect(() => recordStatement(sql))).statements.length, kept ? 1 : 0, sql)
  const cache = accessTables({ frameworkTables: [' Cache', ''] })
  assert.deepEqual((await collect(() => { recordStatement('select * from cache'); recordStatement('select * from sessions') }, { tables: cache })).statements.length, 1)
})

test('what does not fit is left out and said to be, and changes keep their room', async () => {
  const many = (n, sql, more) => () => { for (let i = 0; i < n; i++) recordStatement(sql, more) }
  const full = await collect(many(48, 'select 1'))
  assert.deepEqual([full.statements.length, full.partial], [48, false])
  const late = await collect(() => { many(60, 'select 1')(); recordStatement('delete from letters') })
  assert.deepEqual([late.statements.length, late.partial, late.statements.at(-1).text], [49, true, 'delete from letters'])
  assert.equal((await collect(many(60, 'with a as (select 1) select * from a'))).statements.length, 48)
  assert.equal((await collect(many(70, 'delete from letters'))).statements.length, 64)
  const row = Object.fromEntries([...'abcdefghijklmnopqrstuvwxyz'].map(name => [name, '5'.repeat(60)]))
  const wide = await collect(() => { many(40, 'select 1', { rows: Array(12).fill(row) })(); recordStatement('delete from letters') })
  assert.ok(wide.partial && wide.statements.length < 10 && wide.statements.at(-1).text === 'delete from letters')
  assert.deepEqual((await collect(() => { recordStatement(`select ${'x'.repeat(70000)}`); recordStatement('select 1') })).statements.map(s => s.text), ['select 1'])
  const claims = await collect(() => { for (let i = 0; i < 40; i++) claim(`claim-${i}`, true) })
  assert.deepEqual([claims.claims.length, claims.partial], [32, true])
})

test('the settings: on by default, EMBER_ACCESS turns it off and the option beats it', t => {
  t.after(() => { delete process.env.EMBER_ACCESS; delete process.env.EMBER_FRAMEWORK_TABLES })
  const on = (value, access) => { process.env.EMBER_ACCESS = value; return !!accessTables({ access }) }
  assert.deepEqual([on(''), on('1'), on('true'), on('0'), on('off'), on('0', true), on('1', false)], [true, true, true, false, false, true, false])
  process.env.EMBER_FRAMEWORK_TABLES = 'cache, Jobs'
  assert.deepEqual([...accessTables({ access: true })], ['cache', 'jobs'])
})

let urls
const cleanup = []
before(async () => { urls = await databases({ after: work => cleanup.push(work) }) }, { timeout: 120000 })
after(() => { for (const work of cleanup) work() })

const letters = [{ id: 1, patient_id: 7, state: 'draft' }, { id: 2, patient_id: 7, state: 'signed' }, { id: 3, patient_id: 8, state: null }]
const all = 'select id, patient_id, state from letters order by id'

test('pg: rows as objects and arrays, however a query is given', async t => {
  const pool = new pg.Pool({ connectionString: urls.postgres, max: 1 })
  t.after(() => pool.end())
  await pool.query(`create temporary table letters (id int, patient_id bigint, state text, body text, made timestamptz default now(), scan bytea default 'x', meta jsonb default '{"a":1}', price numeric default 1.50);
    insert into letters (id, patient_id, state, body) values (1, 7, 'draft', repeat('x', 100)), (2, 7, 'signed', 'b'), (3, 8, null, null)`)
  const rows = letters.map(row => ({ ...row, patient_id: String(row.patient_id) }))
  const seen = { text: all, mysql: false, count: 3, rows, bound: [] }
  for (const [name, run] of Object.entries({
    text: async () => (await pool.query(all)).rows,
    config: async () => (await pool.query({ text: all })).rows,
    array: async () => (await pool.query({ text: all, rowMode: 'array' })).rows.map(([id, patient_id, state]) => ({ id, patient_id, state })),
    callback: () => new Promise((resolve, reject) => pool.query(all, (error, result) => error ? reject(error) : resolve(result.rows))),
    'named, twice': async () => {
      await pool.query({ name: 'all', text: all })
      return (await pool.query({ name: 'all' })).rows
    },
    'query object': async () => {
      const client = await pool.connect()
      try {
        const [result] = await once(client.query(new pg.Query(all)), 'end')
        return result.rows
      } finally { client.release() }
    },
  })) {
    let given
    const { statements, partial } = await collect(async () => {
      given = structuredClone(await run())
    })
    assert.deepEqual(given, rows, name)
    assert.deepEqual(statements, Array(name === 'named, twice' ? 2 : 1).fill(seen), name)
    assert.equal(partial, false)
  }
  // Values of every kind, and a service that changes and drops its rows.
  const got = await collect(async () => {
    const values = [1, 'draft', new Date(), ['a'], { a: 1 }]
    const client = await pool.connect()
    const asked = client.query('select *, true as open from letters where id = $1 and state = $2 and made <= $3 and $4::text[] is not null and $5::jsonb is not null', values)
    values[0] = 99
    const { rows } = await asked
    client.release()
    rows[0].id = 99
    rows.length = 0
  })
  assert.deepEqual(got.statements[0].bound, [1, 'draft', '…', '…', '…'])
  assert.deepEqual(got.statements[0].rows, [{ id: 1, patient_id: '7', state: 'draft', body: '…', made: '…', scan: '…', meta: '…', price: '1.50', open: true }])
  // Of two columns with one name an object has only the last, an array has both.
  for (const [rowMode, cells] of [[undefined, []], ['array', [['id', 1], ['id', 2]]]]) {
    const { statements: [{ count }], cells: [seen], partial } = await collect(() => pool.query({ text: 'select a.id, b.id from letters a join letters b on b.id = a.id + 1 where a.id = 1', rowMode }))
    assert.deepEqual([seen, count, partial], [cells, 1, !rowMode])
  }
})

test('pg: changes, several statements, failures, streams and what runs outside a request', async t => {
  const client = new pg.Client(urls.postgres)
  await client.connect()
  t.after(() => client.end())
  await client.query(`create temporary table letters (id int, state text); insert into letters values (1, 'draft'), (2, 'signed')`)
  const brief = ({ statements }) => statements.map(({ text, count, rows }) => [text, count, rows])
  assert.deepEqual(brief(await collect(async () => {
    await client.query(`insert into letters values ($1, $2) returning id`, [3, 'new'])
    await client.query({ text: `begin; update letters set state = 'a;b' where id = 1; select e'\\';', $x$;$x$ /* ; */, id from letters where id = 2; delete from letters where id = 9; commit; -- ;` })
    await client.query('select id from letters where id = 2;')
  })), [
    ['insert into letters values ($1, $2) returning id', 1, [{ id: 3 }]],
    [`update letters set state = 'a;b' where id = 1`, 1, []],
    [`select e'\\';', $x$;$x$ /* ; */, id from letters where id = 2`, 1, []], // two columns are named ?column?
    ['delete from letters where id = 9', 0, []],
    ['select id from letters where id = 2', 1, [{ id: 2 }]],
  ])
  const failed = await collect(async () => {
    await assert.rejects(client.query('select id from nowhere'), /nowhere/)
    await assert.rejects(client.query('update letters set id = $1', ['x']), /invalid input/)
    await client.query('select id from letters where id = 1')
  })
  assert.deepEqual(brief(failed), [['select id from letters where id = 1', 1, [{ id: 1 }]]])
  const streamed = await collect(async () => {
    let n = 0
    for await (const _ of client.query(new QueryStream('select id from letters where id > $1', [0]))) n++
    assert.equal(n, 3)
  })
  assert.deepEqual(streamed.statements, [{ text: 'select id from letters where id > $1', mysql: false, count: 3, rows: [], bound: ['0'] }])
  await client.query('select id from letters')
  // A statement that outlives its request says nothing to anybody.
  let late
  const early = await collect(() => { late = client.query('select id from letters, pg_sleep(0.05)') })
  assert.deepEqual(early.statements, [])
  assert.equal((await late).rows.length, 3)
})

test('two requests at once keep apart on one pool', async t => {
  const pool = new pg.Pool({ connectionString: urls.postgres, max: 1 })
  t.after(() => pool.end())
  const ask = id => collect(async () => {
    for (let i = 0; i < 3; i++) await pool.query('select $1::int as id, pg_sleep(0.01)::text as slept', [id])
  }, { person: { id } })
  for (const [i, { principal, statements }] of (await Promise.all([1, 2, 3].map(ask))).entries()) {
    assert.equal(principal, String(i + 1))
    assert.deepEqual(statements.map(s => s.rows[0].id), Array(3).fill(i + 1))
  }
})

test('mysql2: rows as objects and arrays, prepared or not, by callback or promise', async t => {
  const connection = await mysqlPromise.createConnection(urls.mysql)
  t.after(() => connection.end())
  await connection.query('create temporary table letters (id int, patient_id int, state varchar(20))')
  await connection.query('insert into letters values ?', [letters.map(Object.values)])
  const raw = connection.connection
  const call = (method, ...args) => new Promise((resolve, reject) => raw[method](...args, (error, rows) => error ? reject(error) : resolve(rows)))
  const sql = 'select id, patient_id, state from letters where id < ? order by id'
  const objects = rows => rows.map(row => Array.isArray(row) ? { id: row[0], patient_id: row[1], state: row[2] } : { ...row })
  for (const [name, run] of Object.entries({
    query: async () => (await connection.query(sql, [9]))[0],
    'one value': async () => (await connection.query(sql, 9))[0],
    execute: async () => (await connection.execute(sql, [9]))[0],
    'query arrays': async () => (await connection.query({ sql, values: [9], rowsAsArray: true }))[0],
    'execute arrays': async () => (await connection.execute({ sql, values: [9], rowsAsArray: true }))[0],
    prepared: async () => (await (await connection.prepare(sql)).execute([9]))[0],
    'query callback': () => call('query', sql, [9]),
    'execute callback': () => call('execute', { sql }, [9]),
  })) {
    let given
    const got = await collect(async () => { given = await run() })
    assert.deepEqual(objects(given), letters, name)
    assert.deepEqual(got.statements, [{ text: sql, mysql: true, count: 3, rows: letters, bound: [9] }], name)
    assert.equal(got.partial, false, name)
  }
  // Of two columns with one name an object has only the last, an array has both.
  const twice = 'select a.id, b.id from letters a join (select 2 as id) b on a.id < b.id'
  for (const method of ['query', 'execute']) {
    for (const rowsAsArray of [false, true]) {
      const { statements: [{ count }], cells: [cells], partial } = await collect(() => connection[method]({ sql: twice, rowsAsArray }))
      assert.deepEqual([count, cells, partial], [1, rowsAsArray ? [['id', 1], ['id', 2]] : [], !rowsAsArray], `${method} ${rowsAsArray}`)
    }
  }
  // Names that are no columns.
  const nested = await collect(() => connection.query({ sql: all, nestTables: true }))
  assert.deepEqual([nested.statements[0].rows, nested.statements[0].count, nested.partial], [[], 3, true])
  const streamed = await collect(async () => { for await (const _ of raw.query(all).stream()); })
  assert.deepEqual(streamed.statements.map(s => [s.text, s.rows]), [[all, []]])
  const failed = await collect(async () => {
    await assert.rejects(connection.query('select id from nowhere'))
    await assert.rejects(connection.execute('select id from nowhere'))
    await assert.rejects(connection.query('update letters set id = ?', [{}]))
  })
  assert.deepEqual(failed.statements, [])
})

test('mysql2: values that it writes into the text itself, and named ones', async t => {
  const pool = mysqlPromise.createPool({ uri: urls.mysql, connectionLimit: 1, multipleStatements: true, namedPlaceholders: true })
  t.after(() => pool.end())
  await pool.query('create temporary table letters (id int, state varchar(20), body text, made datetime)')
  const long = 'x'.repeat(100)
  const got = await collect(async () => {
    await pool.query('insert into letters set ?', [{ id: 1, state: 'draft', body: long, made: new Date() }])
    await pool.query('insert into letters (id, state) values ?', [[[2, 'signed'], [3, "it's"]]])
    const [rows] = await pool.query('select ?? from ?? where id in (?) order by id', [['id', 'state'], 'letters', [1, 2]])
    assert.deepEqual(rows.map(row => row.id), [1, 2])
    await pool.query('update letters set body = ?, made = ? where id = ?', [mysql.raw('upper(body)'), null, 1])
    await pool.query('update letters set state = :state where id = :id', { state: 'signed', id: 1 })
    await pool.execute('update letters set state = :state where id = :id', { state: 'x', id: 1 })
    await pool.query('select id from letters where id in (:ids)', { ids: [2, 3] })
    await pool.query("update letters set state = ';' where id = ?; select id from letters where id = ?; delete from letters where id = ?", [1, 2, 9])
  })
  assert.deepEqual(got.statements.map(({ text, bound, count, rows }) => [text, bound, count, rows]), [
    ["insert into letters set `id` = 1, `state` = 'draft', `body` = '…', `made` = '…'", [], 1, []],
    ["insert into letters (id, state) values (2, 'signed'), (3, 'it\\'s')", [], 2, []],
    ['select `id`, `state` from `letters` where id in (1, 2) order by id', [], 2, [{ id: 1, state: 'draft' }, { id: 2, state: 'signed' }]],
    ["update letters set body = '…', made = NULL where id = 1", [], 1, []],
    ['update letters set state = :state where id = :id', { state: 'signed', id: 1 }, 1, []],
    ['update letters set state = :state where id = :id', { state: 'x', id: 1 }, 1, []],
    ['select id from letters where id in (2, 3)', [], 2, [{ id: 2 }, { id: 3 }]],
    ["update letters set state = ';' where id = 1", [], 1, []],
    ['select id from letters where id = 2', [], 1, [{ id: 2 }]],
    ['delete from letters where id = 9', [], 0, []],
  ])
  assert.equal(got.partial, false)
  const [[{ body }]] = await pool.query('select body from letters where id = 1')
  assert.equal(body, long.toUpperCase())
})
