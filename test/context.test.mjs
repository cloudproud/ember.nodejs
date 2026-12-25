import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { once } from 'node:events'
import { createServer, get, request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { traceClient } from '@cloudproud/ember.nodejs'
import { observeHttp } from '../dist/http.js'
import { install, Span } from '../dist/span.js'

const spans = []
const queue = { enqueue(span) { spans.push(span) } }
const context = new AsyncLocalStorage()
install({ queue, context })
observeHttp(queue, context, false)
const field = (span, key) => Object.values(span.attributes.find(a => a.key === key)?.value ?? {})[0]
const query = () => traceClient({ db: 'postgresql', operation: 'SELECT' }, async () => {})

async function listen(t, handler, ...address) {
  const server = createServer(handler).listen(...address)
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  return server.address()
}

test('body listeners keep the request when chunks arrive separately on one connection', async t => {
  const { port } = await listen(t, (req, res) => {
    req.on('data', () => {})
    req.on('end', async () => { await query(); res.end('ok') })
  }, 0, '127.0.0.1')
  spans.length = 0
  const socket = connect(port, '127.0.0.1')
  for (let i = 0; i < 2; i++) {
    socket.write('POST / HTTP/1.1\r\nHost: shop\r\nContent-Length: 2\r\n\r\na')
    await new Promise(resolve => setTimeout(resolve, 30))
    socket.write('b')
    await once(socket, 'data')
  }
  socket.destroy()
  const roots = spans.filter(s => s.kind === 2)
  assert.equal(roots.length, 2)
  assert.deepEqual(spans.filter(s => s.kind === 3).map(s => s.parentSpanId), roots.map(s => s.spanId))
})

test('work after the response joins its request, but not once Ember has joined the trace', async t => {
  const root = new Span('request', 2)
  root.finish(queue)
  spans.length = 0
  await context.run(root, query)
  assert.deepEqual(spans.map(s => s.parentSpanId), [root.spanId])
  root.endTimeUnixNano = String(BigInt(root.endTimeUnixNano) - 5_000_000_000n)
  await context.run(root, query)
  assert.equal(spans.length, 1)
})

test('node:http clients name the port they called, also when refused; a unix socket names no host', async t => {
  const call = async (send, ...args) => {
    spans.length = 0
    await context.run(new Span('request', 2), () => new Promise(resolve => {
      const client = send(...args, response => response.resume().on('end', resolve))
      client.on('error', resolve)
      client.end()
    }))
    assert.equal(spans.filter(s => s.kind === 3).length, 1)
    const client = spans.find(s => s.kind === 3)
    return [field(client, 'server.address'), field(client, 'server.port'), field(client, 'url.scheme'), client.status.code]
  }
  const { port } = await listen(t, (_req, res) => res.end('ok'), 0, '127.0.0.1')
  const url = `http://127.0.0.1:${port}/`
  assert.deepEqual(await call(get, url), ['127.0.0.1', String(port), 'http', 0])
  assert.deepEqual(await call(request, url, { headers: { host: 'virtual.example' } }), ['127.0.0.1', String(port), 'http', 0])
  assert.deepEqual(await call(get, 'http://127.0.0.1:1/'), ['127.0.0.1', '1', 'http', 2])
  const socketPath = join(tmpdir(), `ember-${process.pid}.sock`)
  await listen(t, (_req, res) => res.end('ok'), socketPath)
  assert.deepEqual(await call(get, { socketPath }), [undefined, undefined, undefined, 0])
})

test('publishing to a queue is a PRODUCER span', async () => {
  spans.length = 0
  await context.run(new Span('request', 2), () => traceClient({ queue: 'kafka' }, async () => {}))
  assert.equal(spans[0].kind, 4)
  assert.equal(field(spans[0], 'messaging.system'), 'kafka')
  assert.equal(spans[0].status.code, 0)
  await context.run(new Span('request', 2), () => assert.rejects(traceClient({ queue: 'kafka' }, async () => { throw new Error() })))
  assert.equal(spans[1].status.code, 2)
})
