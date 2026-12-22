import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { traceClient, traceJob } from '@cloudproud/ember-nodejs'
import { openQueue } from '../dist/processor.js'
import { install, Span } from '../dist/span.js'
import { edge } from './edge.mjs'

const query = () => traceClient({ db: 'postgresql', operation: 'UPDATE' }, async () => {})
function capture() {
  const spans = []
  const context = new AsyncLocalStorage()
  install({ queue: { enqueue(span) { spans.push(span) } }, context })
  return { spans, context }
}
const job = span => span.attributes.find(a => a.key === 'ember.job')?.value.stringValue

test('without a sensor a job just runs', async () => {
  assert.equal(await traceJob('orders:close', () => 7), 7)
})

test('a job is a root with its own children; a job inside it is a step', async () => {
  const { spans } = capture()
  assert.equal(await traceJob('orders:close', async () => {
    await query()
    await traceJob('orders:mail', query)
    return 'closed'
  }), 'closed')
  const [update, nestedUpdate, nested, root] = spans
  assert.deepEqual([root.kind, root.flags, root.parentSpanId, job(root), root.status.code], [5, 1, undefined, 'orders:close', 0])
  assert.equal(update.parentSpanId, root.spanId)
  assert.deepEqual([nested.kind, nested.flags, nested.parentSpanId, nested.traceId], [1, 0x101, root.spanId, root.traceId])
  assert.equal(nestedUpdate.parentSpanId, nested.spanId)
})

test('a job in a request is a step of it, but one started after the response is its own root', async () => {
  const { spans, context } = capture()
  const request = new Span('request', 2)
  await context.run(request, () => traceJob('orders:close', () => {}))
  assert.equal(spans[0].parentSpanId, request.spanId)
  request.finish({ enqueue() {} })
  await context.run(request, () => traceJob('orders:close', () => {}))
  assert.deepEqual([spans[1].kind, spans[1].parentSpanId], [5, undefined])
  assert.notEqual(spans[1].traceId, request.traceId)
})

test('a failed job rethrows the same error and is marked failed, also as a step', async () => {
  const { spans } = capture()
  const failure = new Error('private-value')
  await assert.rejects(traceJob('orders:close', () => traceJob('orders:mail', () => { throw failure })), error => error === failure)
  assert.deepEqual(spans.map(s => s.status.code), [2, 2])
  assert.doesNotMatch(JSON.stringify(spans), /private-value/)
})

test('an invalid name runs the work untraced', async () => {
  const { spans } = capture()
  for (const name of ['', 'close order', 'a'.repeat(129), undefined]) assert.equal(await traceJob(name, async () => 7), 7)
  assert.deepEqual(spans, [])
})

test('the platform receives a readable job name on a root', async t => {
  const platform = await edge(t)
  process.env.EMBER_KEY = platform.key
  process.env.EMBER_SERVICE_NAME = 'shop'
  const queue = openQueue()
  install({ queue, context: new AsyncLocalStorage() })
  await traceJob('orders:close', query)
  await queue.shutdown()
  const root = platform.spans.find(s => s.kind === 5)
  assert.equal(root.attributes.find(a => a.key === 'ember.job').value, 'orders:close')
  assert.equal(root.parentSpanId.length, 0)
  assert.ok(platform.spans.find(s => s.kind === 3).parentSpanId.equals(root.spanId))
})
