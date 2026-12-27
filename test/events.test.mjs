import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createGzip } from 'node:zlib'
import { setRoute } from '@cloudproud/ember.nodejs'
import { observeHttp } from '../dist/http.js'
import { pathPart, queryPart } from '../dist/structure.js'
import { install } from '../dist/span.js'
import { edge } from './edge.mjs'

const items = []
const queue = { enqueue(item) { items.push(structuredClone(item)) }, async forceFlush() {} }
const context = new AsyncLocalStorage()
install({ queue, context })
observeHttp(queue, context, { events: true })
const route = (_req, template) => setRoute(template)

// Follow the queued item: it is the producer's whole plaintext input.
async function exchange(t, handler, { method = 'GET' } = {}) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  items.length = 0
  const received = await new Promise(resolve => {
    const client = request(`http://127.0.0.1:${server.address().port}/orders/private-value?q=private-value`, {
      method, agent: false, headers: { 'x-request-id': 'private-value', cookie: 'private-value', 'x-forwarded-for': '192.0.2.7' },
    }, response => {
      let size = 0
      response.on('data', chunk => { size += chunk.length }).on('error', () => {}).on('close', () => resolve(size))
    })
    client.on('error', () => resolve(0))
    client.end(method === 'POST' ? 'private-value' : undefined)
  })
  while (!items.some(item => item.kind === 2)) await new Promise(resolve => setTimeout(resolve, 5))
  const events = items.filter(item => item.source)
  assert.ok(events.length <= 1)
  return { event: events[0], root: items.find(item => item.kind === 2), received }
}
const operation = (method, route) => [{ key: 'method', value: method }, { key: 'route', value: route }]
const response = event => Object.fromEntries(event.parts.at(-1).pairs.map(({ key, value }) => [key, value]))
const pairs = part => part?.pairs.map(({ key, value }) => [key, value])

test('an event holds the route, the span, the response and the structure of the request, no value the client sent', async t => {
  const { event, root } = await exchange(t, (req, res) => {
    route(req, '/orders/:id')
    res.write('é')
    res.write('e9', 'hex')
    res.end(Buffer.from('private-value'))
  }, { method: 'POST' })
  const { id, ts, durationUs, ...rest } = event
  assert.match(id, /^[0-9a-f-]{36}$/)
  assert.ok(Math.abs(ts - Date.now()) < 5000)
  assert.deepEqual(rest, {
    traceId: Buffer.from(root.traceId, 'base64').toString('hex'), spanId: Buffer.from(root.spanId, 'base64').toString('hex'),
    traceSampled: true, source: 'http', operation: operation('POST', '/orders/:id'), unmatched: false, fingerprint: [],
    parts: [
      { name: 'path', encoding: 1, pairs: [{ key: 'id', value: 'string' }] },
      { name: 'query', encoding: 1, pairs: [{ key: 'q', value: 'string' }] },
      { name: 'body', encoding: 0, size: 13 },
      { name: 'response', encoding: 1, origin: 1, pairs: [{ key: 'status', value: '200' }, { key: 'size', value: '16' }] },
    ],
  })
})

test('path parameters are typed by laying the template over the path', () => {
  for (const [template, url, expected] of [
    ['/orders/:id', '/orders/7?id=x', [['id', 'number']]],
    ['/orders/:id', '/Orders/7/', [['id', 'number']]],
    ['/{tenant}/[id]', '/acme/0b9f6c1e-3f61-4b0e-9d5c-0123456789ab', [['tenant', 'string'], ['id', 'uuid']]],
    ['/flights/:from-:to', '/flights/1-2', [['from', 'string'], ['to', 'string']]],
    ['/files/*', '/files/a/b', [['*', 'list']]],
    ['/files/*path', '/files/a/b', [['path', 'list']]],
    ['/orders', '/orders', undefined],
    ['/orders/:id', '/orders', undefined],
    ['/orders/:id', '/orders/7/8', undefined],
    ['/first/:id', '/second/7', undefined],
  ]) assert.deepEqual(pairs(pathPart(template, url)), expected, `${template} ${url}`)
})

test('query names that can be values are not sent, and long queries are cut', () => {
  assert.deepEqual(pairs(queryPart('/?page=2&all=true&filter%5Bname%5D=x&page=&jane%40example.com=1&0612345678=1&eyJhbGciOiJIUzI1NiJ9abc=1&secret')), [
    ['page', 'number'], ['all', 'boolean'], ['filter[name]', 'string'], ['page', 'empty'],
    ['{other}', 'number'], ['{other}', 'number'], ['{other}', 'number'], ['{other}', 'empty'],
  ])
  assert.deepEqual(queryPart('/orders'), { name: 'query', encoding: 1, pairs: [] })
  for (const query of ['a=1&'.repeat(100), `a=1&b=${'x'.repeat(9000)}`]) {
    const part = queryPart(`/?${query}`)
    assert.equal(part.truncated, true)
    assert.ok(part.pairs.length <= 64 && part.pairs.every(({ key }) => key === 'a'))
  }
})

test('size is the body as sent: after compression, and none for HEAD', async t => {
  const compressed = await exchange(t, (req, res) => {
    route(req, '/orders')
    const gzip = createGzip()
    gzip.pipe(res)
    gzip.end('x'.repeat(100_000))
  })
  assert.ok(compressed.received > 0 && compressed.received < 1000)
  assert.equal(response(compressed.event).size, String(compressed.received))
  const head = await exchange(t, (req, res) => { route(req, '/orders'); res.end('body') }, { method: 'HEAD' })
  assert.deepEqual(response(head.event), { status: '200', size: '0' })
})

test('an unmatched request is named by its path; a matched 404 is ordinary; an unknown route is silent', async t => {
  const answer = (status, template) => exchange(t, (req, res) => {
    if (template) route(req, template)
    res.writeHead(status).end()
  })
  const seen = []
  for (const args of [[404], [405], [404, '/orders/:id'], [405, '/orders/:id'], [200], [500]]) {
    const { event } = await answer(...args)
    seen.push(event && [event.operation, event.unmatched, response(event).status])
    if (event?.unmatched) assert.equal(event.parts.length, 1)
  }
  assert.deepEqual(seen, [
    [operation('GET', '/orders/private-value'), true, '404'], [operation('GET', '/orders/private-value'), true, '405'],
    [operation('GET', '/orders/:id'), false, '404'], [operation('GET', '/orders/:id'), true, '405'], undefined, undefined,
  ])
})

test('a request aborted before its response has no event; one cut short counts what was written', async t => {
  assert.equal((await exchange(t, (req, _res) => { route(req, '/orders'); req.socket.destroy() })).event, undefined)
  const cut = await exchange(t, (req, res) => {
    route(req, '/orders')
    res.write('part', () => res.destroy())
  })
  assert.deepEqual(response(cut.event), { status: '200', size: '4' })
})

test('events are on by default; EMBER_HTTP_EVENTS turns them off and the option beats it', async t => {
  for (const [options, variable, expected] of [
    [{}, undefined, 1], [{}, '', 1], [{}, '1', 1], [{}, '0', 0], [{}, 'off', 0], [{ http: true }, '0', 1], [{ http: false }, '1', 0],
  ]) {
    const platform = await edge(t)
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--no-warnings', fileURLToPath(new URL('./events-service.mjs', import.meta.url)), JSON.stringify(options),
    ], { env: { ...process.env, EMBER_KEY: platform.key, EMBER_SERVICE_NAME: 'shop', EMBER_HTTP_EVENTS: variable }, timeout: 10000 })
    assert.deepEqual(JSON.parse(stdout), { accepted: 1 + expected, dropped: 0, queued: 0 })
    assert.equal(platform.spans.length, 1)
    assert.deepEqual(platform.events.map(e => [e.source, e.operation, e.unmatched]), Array(expected).fill(['http', operation('GET', '/missing'), true]))
    for (const event of platform.events) {
      assert.equal(event.traceId, platform.spans[0].traceId.toString('hex'))
      assert.equal(event.spanId, platform.spans[0].spanId.toString('hex'))
    }
  }
})

test('requests are left to the Next.js SDK in the same process', async t => {
  const nextjs = Symbol.for('@cloudproud/ember.nextjs.sensor')
  const server = createServer((_req, res) => res.writeHead(404).end()).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); delete globalThis[nextjs] })
  const url = `http://127.0.0.1:${server.address().port}`
  items.length = 0
  globalThis[nextjs] = {}
  await (await fetch(url)).text()
  delete globalThis[nextjs]
  await (await fetch(url)).text()
  while (items.length < 2) await new Promise(resolve => setTimeout(resolve, 5))
  assert.deepEqual(items.map(item => item.source ?? item.kind), [2, 'http'])
})
