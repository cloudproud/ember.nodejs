import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { install, Span } from '../dist/span.js'
import { instrumentDocument } from '../dist/document-drivers.js'

const require = createRequire(import.meta.url)
const mongo = require('mongodb')
const Redis = require('ioredis')

function capture(name, driver) {
  const context = new AsyncLocalStorage()
  const spans = []
  install({ queue: { enqueue(span) { spans.push(span) } }, context })
  instrumentDocument(name, driver)
  return { context, spans }
}

const field = (span, key) => Object.values(span.attributes.find(a => a.key === key)?.value ?? {})[0]

function checkFailures(spans, system, parents) {
  assert.deepEqual(spans.map(span => span.parentSpanId).sort(), parents.map(parent => parent.spanId).sort())
  for (const span of spans) {
    assert.equal(span.status.code, 2)
    assert.equal(span.attributes.find(a => a.key === 'db.system.name')?.value.stringValue, system)
  }
  assert.doesNotMatch(JSON.stringify(spans), /private/)
}

test('MongoDB traces cursor execution, not creation, and delegated calls only once', async () => {
  const { context, spans } = capture('mongodb', mongo)
  const client = new mongo.MongoClient('mongodb://user:private-password@localhost/shop')
  await client.close() // fail locally, including on implicit connection attempts
  const db = client.db()
  const collection = db.collection('private-collection')
  const filter = { email: 'private-email' }
  const cursor = context.run(new Span('request', 2), () => collection.find(filter).limit(2))
  assert.ok(cursor instanceof mongo.FindCursor)
  await assert.rejects(collection.deleteOne(filter), mongo.MongoNotConnectedError)
  assert.deepEqual(spans, [])

  const request = new Span('request', 2)
  await context.run(request, async () => {
    for (const execute of [
      () => cursor.toArray(),
      () => collection.findOne(filter),
      () => collection.countDocuments(filter),
      () => collection.aggregate([{ $match: filter }]).next(),
      () => collection.insertMany([filter]),
      () => db.command({ 'private-command': 1 }),
    ]) {
      const before = spans.length
      await assert.rejects(execute(), mongo.MongoNotConnectedError)
      assert.equal(spans.length, before + 1)
    }
  })
  checkFailures(spans, 'mongodb', Array(6).fill(request))
  assert.equal(field(spans[4], 'db.operation.name'), 'INSERT')
})

test('ioredis preserves the command promise, callback error and pipeline results', async () => {
  const { context, spans } = capture('ioredis', Redis)
  const client = new Redis({ lazyConnect: true, password: 'private-password' })
  client.disconnect()
  await assert.rejects(client.get('private-key'), /Connection is closed/)
  const request = new Span('request', 2)
  await context.run(request, async () => {
    let callbackError
    const command = new Redis.Command('get', ['private-key'], {}, error => { callbackError = error })
    const result = client.sendCommand(command)
    assert.equal(result, command.promise)
    await assert.rejects(result, error => error === callbackError && /Connection is closed/.test(error.message))
    const pipeline = client.pipeline().set('private-key', 'private-value').get('private-key')
    assert.equal(spans.length, 1)
    const replies = await pipeline.exec()
    assert.equal(replies.length, 2)
    for (const [error] of replies) assert.match(error.message, /Connection is closed/)
  })
  checkFailures(spans, 'redis', [request, request, request])
  await context.run(request, () => assert.rejects(client.call('private-command', 'private-key'), /Connection is closed/))
  assert.doesNotMatch(JSON.stringify(spans), /private/)
})

test('ioredis auto-pipelining keeps concurrent requests separate even on shared dispatch', async () => {
  const { context, spans } = capture('ioredis', Redis)
  const client = new Redis({ lazyConnect: true, enableAutoPipelining: true })
  client.disconnect()
  const a = new Span('request', 2)
  const b = new Span('request', 2)
  await Promise.all([
    context.run(a, () => assert.rejects(client.get('private-a'), /Connection is closed/)),
    context.run(b, () => assert.rejects(client.get('private-b'), /Connection is closed/)),
    assert.rejects(client.get('private-other'), /Connection is closed/),
  ])
  checkFailures(spans, 'redis', [a, b])
})

test('MongoDB SRV names and Redis Cluster seeds identify the server', async () => {
  const mongodb = capture('mongodb', mongo)
  const client = new mongo.MongoClient('mongodb+srv://cluster.private.example/shop')
  await client.close()
  await mongodb.context.run(new Span('request', 2), () => assert.rejects(client.db().collection('orders').insertOne({})))
  assert.equal(field(mongodb.spans[0], 'server.address'), 'cluster.private.example')
  assert.equal(field(mongodb.spans[0], 'server.port'), '27017')
  const redis = capture('ioredis', Redis)
  for (const seed of ['redis://127.0.0.1:7001', { host: '127.0.0.1', port: 7001 }]) {
    const cluster = new Redis.Cluster([seed], { lazyConnect: true, enableOfflineQueue: false })
    await redis.context.run(new Span('request', 2), () => assert.rejects(cluster.get('private-key')))
    cluster.disconnect()
  }
  assert.deepEqual(redis.spans.map(s => [field(s, 'server.address'), field(s, 'server.port')]), Array(2).fill(['127.0.0.1', '7001']))
})
