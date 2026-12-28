import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { once } from 'node:events'
import { createServer } from 'node:net'
import pg from 'pg'
import mysql from 'mysql2'
import mysqlPromise from 'mysql2/promise'
import { traceClient } from '@cloudproud/ember.nodejs'
import { install, Span } from '../dist/span.js'
import { instrumentSql } from '../dist/sql-drivers.js'

function capture(name, driver) {
  const context = new AsyncLocalStorage()
  const spans = []
  install({ queue: { enqueue(span) { spans.push(span) } }, context })
  instrumentSql(name, driver)
  const root = new Span('request', 2)
  return {
    run: fn => context.run(root, fn),
    spans,
    release: fn => context.run(new Span('another request', 2), fn),
    check(...statuses) {
      assert.deepEqual(spans.map(span => span.status.code), statuses)
      for (const span of spans) {
        assert.equal(span.parentSpanId, root.spanId)
        const system = span.attributes.find(a => a.key === 'db.system.name')
        assert.equal(system.value.stringValue, name === 'pg' ? 'postgresql' : 'mysql')
      }
      assert.doesNotMatch(JSON.stringify(spans), /private-value/)
    },
  }
}

// Exercise the real protocol parsers and pooling queues on loopback, without
// credentials or a database service. Only acknowledge the commands we send.
async function listen(t, accept) {
  const server = createServer(accept).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return { host: '127.0.0.1', port: server.address().port }
}

test('pg queued queries use the waiter context, not the releasing request', async t => {
  const { run, release, check } = capture('pg', pg)
  const address = await listen(t, socket => {
    const ready = Buffer.from('5a0000000549', 'hex') // ReadyForQuery, idle
    socket.on('data', data => { if (data[0] !== 0x58) socket.write(ready) })
  })
  const pool = new pg.Pool({ ...address, ssl: false, max: 1 })
  t.after(() => pool.end())
  const held = await pool.connect()
  const queued = run(() => pool.query('SELECT 1'))
  const untraced = pool.query('SELECT 2')
  release(() => held.release())
  await Promise.all([queued, untraced])
  check(0)
})

test('pg preserves promise rejection, frozen callback configs and Query error events', async () => {
  const { run, check } = capture('pg', pg)
  const client = new pg.Client()
  await client.end()
  await run(async () => {
    await assert.rejects(client.query('SELECT $1', ['private-value']), /closed/)
    const { promise, resolve } = Promise.withResolvers()
    const config = Object.freeze({ text: 'SELECT 1', callback(error) { resolve([this, error]) } })
    assert.equal(client.query(config), undefined)
    const [receiver, error] = await promise
    assert.ok(receiver instanceof pg.Query)
    assert.match(error.message, /closed/)
    const query = new pg.Query('SELECT 2')
    assert.equal(client.query(query), query)
    assert.equal(query.listenerCount('error'), 0)
    const [failure] = await once(query, 'error')
    assert.match(failure.message, /closed/)
  })
  check(2, 2, 2)
})

function mysqlPeer(stream) {
  const peer = mysql.createConnection({ stream, isServer: true, connectTimeout: 0 })
  peer.serverHandshake({ protocolVersion: 10, serverVersion: '8.0.0', capabilityFlags: 0x88201,
    characterSet: 45, connectionId: 37, statusFlags: 2,
    authCallback(_client, accept) {
      accept()
      peer._resetSequenceId()
    },
  })
  // mysql2's server API leaves command sequencing and QUIT to the caller.
  peer.on('packet', () => peer._resetSequenceId())
  peer.on('quit', () => peer.close())
  peer.on('query', () => peer.writeOk({ affectedRows: 1 }))
  peer.on('stmt_prepare', () => peer.writeError({ code: 1064, message: 'private-value' }))
}

test('mysql2/promise alone instruments queued pools and checked-out connections once', async t => {
  const { run, release, check, spans } = capture('mysql2/promise', mysqlPromise)
  const pool = mysqlPromise.createPool({ ...await listen(t, mysqlPeer), connectionLimit: 1 })
  t.after(() => pool.end())
  const held = await pool.getConnection()
  const queued = run(() => pool.query('DELETE FROM orders WHERE id = ?', ['private-value']))
  release(() => held.release())
  const [result] = await queued
  assert.equal(result.affectedRows, 1)
  assert.equal(attributes(spans[0])['db.response.affected_rows'], '1')
  await run(() => assert.rejects(pool.execute('SELECT ?', [1]), { errno: 1064 }))
  const connection = await pool.getConnection()
  try {
    await run(() => assert.rejects(connection.execute('SELECT ?', [undefined]), TypeError))
  } finally {
    connection.release()
  }
  check(0, 2, 2)
})

test('mysql2 preserves callback receivers, streams, synchronous throws and .promise()', async t => {
  const { run, check } = capture('mysql2', mysql)
  const connection = mysql.createConnection(await listen(t, mysqlPeer))
  t.after(() => connection.end())
  await once(connection, 'connect')
  await run(async () => {
    const { promise, resolve, reject } = Promise.withResolvers()
    const command = connection.query({ sql: 'SELECT ?', values: ['private-value'] }, function (error, result) {
      if (error) reject(error)
      else resolve([this, result])
    })
    const [receiver, result] = await promise
    assert.equal(receiver, command)
    assert.equal(result.affectedRows, 1)
    const stream = connection.query('SELECT 1').stream()
    stream.resume()
    await once(stream, 'end')
    const execute = connection.execute('SELECT ?', [1])
    assert.equal(execute.listenerCount('error'), 0)
    const [error] = await once(execute.stream(), 'error')
    assert.equal(error.errno, 1064)
    assert.throws(() => connection.execute('SELECT ?', [undefined]), TypeError)
    await connection.promise().query('SELECT 2')
  })
  check(0, 0, 2, 2, 0)
})

const attributes = span => Object.fromEntries(span.attributes.map(a => [a.key, Object.values(a.value)[0]]))

test('two wrapped pg reads retain separate templates, peers and row counts without duplicate spans', async t => {
  const { run, spans, check } = capture('pg', pg)
  const address = await listen(t, socket => {
    const ready = Buffer.from('5a0000000549', 'hex')
    socket.on('data', data => {
      if (data[0] === 0x58) return
      if (data[0] === 0x51) socket.write(Buffer.from('430000000d53454c454354203000', 'hex')) // SELECT 0
      socket.write(ready)
    })
  })
  const pool = new pg.Pool({ ...address, database: 'shop', ssl: false, max: 1 })
  t.after(() => pool.end())
  await run(async () => {
    for (const table of ['lists', 'members']) {
      const result = await traceClient({ db: 'postgresql', operation: 'SELECT' }, () =>
        pool.query(`SELECT id FROM ${table} WHERE name = 'private-value'`))
      assert.equal(result.rowCount, 0)
    }
  })
  check(0, 0)
  assert.deepEqual(spans.map(s => attributes(s)['db.query.template']),
    ['SELECT id FROM lists WHERE name = ?', 'SELECT id FROM members WHERE name = ?'])
  for (const span of spans) {
    const attrs = attributes(span)
    assert.equal(Object.keys(attrs).length, span.attributes.length)
    assert.equal(attrs['server.address'], address.host)
    assert.equal(attrs['db.namespace'], 'shop')
    assert.equal(attrs['db.response.returned_rows'], '0')
  }
})

test('a failed connect is a failed database call of the request, a successful one is not a span', async t => {
  const refuse = await listen(t, socket => socket.destroy())
  const postgres = capture('pg', pg)
  const pool = new pg.Pool({ ...refuse, database: 'shop', ssl: false })
  t.after(() => pool.end())
  await postgres.run(() => assert.rejects(pool.query('SELECT 1')))
  await postgres.run(() => assert.rejects(new pg.Client({ ...refuse, database: 'shop' }).connect()))
  postgres.check(2, 2)
  const maria = capture('mysql2', mysql)
  const connections = mysqlPromise.createPool({ ...refuse, database: 'shop' })
  t.after(() => connections.end())
  await maria.run(() => assert.rejects(connections.query('SELECT 1')))
  maria.check(2)
  for (const span of [...postgres.spans, ...maria.spans]) {
    assert.equal(attributes(span)['server.port'], String(refuse.port))
    assert.equal(attributes(span)['db.namespace'], 'shop')
  }
})

test('unix sockets are the server address', async () => {
  const { run, spans } = capture('pg', pg)
  const client = new pg.Client({ host: '/var/run/postgresql', port: 5433 })
  await client.end()
  await run(() => assert.rejects(client.query('SELECT 1')))
  assert.equal(attributes(spans[0])['server.address'], '/var/run/postgresql')
  assert.equal(attributes(spans[0])['server.port'], '5433')
  const maria = capture('mysql2', mysql)
  const pool = mysqlPromise.createPool({ socketPath: '/nonexistent/ember.sock' })
  await maria.run(() => assert.rejects(pool.query('SELECT 1')))
  await pool.end()
  assert.equal(attributes(maria.spans[0])['server.address'], '/nonexistent/ember.sock')
  assert.equal(attributes(maria.spans[0])['server.port'], undefined)
})
