import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { edge } from './edge.mjs'

const attr = (span, key) => span.attributes.find(a => a.key === key)?.value

async function start(t, framework, upstream = 0, env = {}) {
  const platform = await edge(t)
  const service = fork(new URL('./service.mjs', import.meta.url), [framework, String(upstream)], {
    execArgv: [framework === 'http' ? '--require' : '--import', '@cloudproud/ember.nodejs/register'],
    env: { ...process.env, EMBER_KEY: platform.key, EMBER_SERVICE_NAME: 'shop', ...env },
  })
  t.after(() => service.kill())
  const exited = once(service, 'exit')
  const [port] = await Promise.race([once(service, 'message'), exited])
  assert.ok(port > 0 && service.exitCode === null, 'service failed to start')
  const stats = once(service, 'message')
  async function stop(expected, events = 0) {
    service.send('stop')
    assert.deepEqual(await exited, [0, null])
    if (framework !== 'http') assert.deepEqual((await stats)[0], { accepted: expected + events, dropped: 0, queued: 0 })
    assert.deepEqual(platform.registrations, ['shop'])
    assert.equal(platform.spans.length, expected)
    assert.equal(platform.events.length, events)
    return platform.spans
  }
  return { url: `http://127.0.0.1:${port}`, stop, platform }
}

test('Express preserves bodies and isolates concurrent fetch and node:http calls', { timeout: 10000 }, async t => {
  const upstream = createServer((req, res) => {
    assert.equal(req.headers.traceparent, undefined)
    res.writeHead(503).end()
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => upstream.close())
  const { url, stop, platform } = await start(t, 'express', upstream.address().port)
  const trace = '1'.repeat(32)
  const parent = '2'.repeat(16)
  await Promise.all([parent, '0'.repeat(16)].map(async id => {
    const response = await fetch(`${url}/orders/private-value?secret=private-value`, {
      method: 'POST', body: 'private-value',
      headers: { traceparent: `00-${trace}-${id}-01`, cookie: 'private-value', authorization: 'private-value' },
    })
    assert.equal(await response.text(), 'private-value')
  }))
  const spans = await stop(6, 2)
  const roots = spans.filter(s => s.kind === 2)
  // One event per request, under the ids of its own span.
  const ids = item => [item.traceId, item.spanId].map(id => Buffer.from(id, typeof id === 'string' ? 'hex' : undefined).toString('hex')).join()
  assert.deepEqual(platform.events.map(ids).sort(), roots.map(ids).sort())
  assert.equal(roots.length, 2)
  const remote = roots.find(s => s.traceId.toString('hex') === trace)
  assert.equal(remote.parentSpanId.toString('hex'), parent)
  assert.equal(remote.flags, 0x301)
  const local = roots.find(s => s !== remote)
  assert.equal(local.flags, 1)
  assert.equal(local.parentSpanId.length, 0)
  for (const root of roots) {
    assert.equal(attr(root, 'http.route'), '/orders/:id')
    assert.equal(attr(root, 'http.request.method'), 'POST')
    const children = spans.filter(s => s.kind === 3 && s.traceId.equals(root.traceId))
    assert.equal(children.length, 2)
    for (const client of children) {
      assert.deepEqual(client.parentSpanId, root.spanId)
      assert.equal(client.status, 2)
      assert.equal(attr(client, 'http.request.method'), 'GET')
    }
  }
})

test('no credential a request carries is exported; rules reach the preloaded service and keep its structure', { timeout: 10000 }, async t => {
  const upstream = createServer((_req, res) => res.end()).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => upstream.close())
  // The same rules can serve every SDK: those for parts this one does not capture match nothing.
  const { url, stop, platform } = await start(t, 'express', upstream.address().port, {
    EMBER_REDACT: 'span.*, !span.server.port, body.credential.value, header.x-tenant-key',
  })
  const body = JSON.stringify({ user: { password: 'private-value', id: 7 }, credential: { value: 'private-value' } })
  await Promise.all([1, 2].map(async () => {
    const response = await fetch(`${url}/orders/7?access_token=private-value&value=private-value`, {
      method: 'POST', body,
      headers: {
        authorization: 'Bearer private-value', cookie: 'session=private-value',
        'x-api-key': 'private-value', 'x-tenant-key': 'private-value',
      },
    })
    assert.equal(await response.text(), body)
  }))
  // The receiver refuses `private-value` in the request and in every opened item.
  const spans = await stop(6, 2)
  assert.equal(platform.opened.length, 6)
  for (const evidence of platform.opened) assert.doesNotMatch(evidence, /127\.0\.0\.1/)
  assert.equal(platform.opened.filter(evidence => evidence.includes('[redacted]')).length, 4)
  for (const span of spans) {
    assert.equal(attr(span, 'http.response.status_code'), '200')
    assert.equal(attr(span, 'http.request.method'), span.kind === 2 ? 'POST' : 'GET')
    if (span.kind === 2) assert.equal(attr(span, 'http.route'), '/orders/:id')
  }
  for (const event of platform.events) {
    assert.deepEqual(event.operation, [{ key: 'method', value: 'POST' }, { key: 'route', value: '/orders/:id' }])
    const values = part => part.pairs.map(({ key, value }) => [key, value])
    const [path, query, sent, response] = event.parts
    assert.deepEqual(event.parts.map(part => part.name), ['path', 'query', 'body', 'response'])
    assert.deepEqual(values(path), [['id', 'number']])
    // Ember redacts a secret name's value, although it is only a type.
    assert.deepEqual(values(query).map(([key]) => key), ['access_token', 'value'])
    assert.equal(sent.size, body.length)
    assert.ok(!sent.data?.length)
    assert.deepEqual(values(response), [['status', '200'], ['size', String(body.length)]])
  }
})

test('Fastify reports the route template and failure, not the exception', { timeout: 10000 }, async t => {
  const { url, stop, platform } = await start(t, 'fastify')
  const response = await fetch(`${url}/users/private-value`)
  assert.equal(response.status, 500)
  await response.text()
  const [root] = await stop(1, 1)
  assert.equal(attr(root, 'http.route'), '/users/:id')
  assert.equal(root.status, 2)
  assert.deepEqual(platform.events[0].operation, [{ key: 'method', value: 'GET' }, { key: 'route', value: '/users/:id' }])
})

test('CommonJS preload handles manual routes and flushes on natural exit', { timeout: 10000 }, async t => {
  const { url, stop, platform } = await start(t, 'http')
  assert.equal(await (await fetch(`${url}/orders/private-value`)).text(), 'ok')
  assert.equal((await fetch(`${url}/private-value`)).status, 404)
  const spans = await stop(3, 2)
  assert.deepEqual(platform.events.map(e => [e.operation[1].value, !!e.unmatched]), [['/orders/:id', false], ['/{unmatched}', true]])
  const root = spans.find(s => attr(s, 'http.route') === '/orders/:id')
  const client = spans.find(s => attr(s, 'rpc.system.name') === 'grpc')
  assert.ok(client.parentSpanId.equals(root.spanId))
  const unmatched = spans.find(s => s.kind === 2 && s !== root)
  assert.equal(attr(unmatched, 'http.route'), undefined)
})
