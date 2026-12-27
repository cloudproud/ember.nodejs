import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setFingerprint, traceClient, traceJob } from '@cloudproud/ember.nodejs'
import { fingerprintReader } from '../dist/fingerprint.js'
import { observeHttp } from '../dist/http.js'
import { install } from '../dist/span.js'
import { requestPath } from '../dist/structure.js'
import { edge } from './edge.mjs'
import vectors from '../data/runtime/proto/vectors/fingerprint.json' with { type: 'json' }

const environment = {
  EMBER_JA4_HEADER: undefined, EMBER_TRUSTED_PROXIES: undefined, EMBER_UNMATCHED_PATHS: undefined, EMBER_REDACT: undefined,
  VERCEL: undefined, AWS_LAMBDA_FUNCTION_NAME: undefined,
}
function setEnv(t, values = {}) {
  const before = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]))
  const apply = env => { for (const [name, value] of Object.entries(env)) if (value === undefined) delete process.env[name]; else process.env[name] = value }
  t.after(() => apply(before))
  apply({ ...environment, ...values })
}

const items = []
const queue = { enqueue(item) { items.push(structuredClone(item)) }, async forceFlush() {} }
const context = new AsyncLocalStorage()
install({ queue, context })
let read
observeHttp(queue, context, { events: true, fingerprint: (request, root) => read(request, root) })

// A raw request, because HTTP clients add headers and choose their order. Its pairs, on its event and on its span.
async function pairs(t, options, headers, handler = () => {}) {
  read = fingerprintReader(options)
  const server = createServer(async (_req, res) => { await handler(); res.writeHead(404).end() }).listen(0, '127.0.0.1')
  server.on('connection', socket => Object.defineProperty(socket, 'remoteAddress', { value: '10.0.0.1' }))
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  items.length = 0
  const body = headers.some(([name]) => name === 'Content-Length') ? '{}' : ''
  const client = connect(server.address().port, '127.0.0.1')
  client.write(`GET / HTTP/1.1\r\n${headers.map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n${body}`, 'latin1')
  await once(client, 'data')
  while (!items.some(item => item.source)) await new Promise(resolve => setTimeout(resolve, 5))
  const byKey = list => list.sort((a, b) => a.key < b.key ? -1 : 1)
  const root = items.find(item => item.kind === 2)
  const attributes = root.attributes.map(({ key, value }) => ({ key: key.replace('user_agent.original', 'ember.fingerprint.http.user_agent'), value: value.stringValue }))
    .filter(({ key }) => key.startsWith('ember.fingerprint.')).map(({ key, value }) => ({ key: key.slice('ember.fingerprint.'.length), value }))
  return { event: byKey(items.find(item => item.source).fingerprint), span: byKey(attributes) }
}

test('the shared vectors, on the event and on the span', async t => {
  setEnv(t)
  for (const { name, headers, fingerprint, ja4_header: ja4Header, trusted_proxies: trustedProxies, set = [] } of vectors.vectors) {
    const found = await pairs(t, { ja4Header, trustedProxies }, headers, () => { for (const pair of set) setFingerprint(...pair) })
    assert.deepEqual(found, { event: fingerprint, span: fingerprint }, name)
  }
})

test('a serverless platform changes the order of headers, so none is sent; the rest is', async t => {
  const ja4 = 't13d1516h2_8daaf6152771_02713d6af862'
  const headers = [['Host', 'shop.test'], ['User-Agent', 'curl/8.9.1'], ['X-Vercel-JA4-Digest', ja4]]
  for (const name of ['VERCEL', 'AWS_LAMBDA_FUNCTION_NAME']) {
    setEnv(t, { [name]: '1', EMBER_JA4_HEADER: ' x-vercel-ja4-digest ', EMBER_TRUSTED_PROXIES: '10.0.0.1' })
    assert.deepEqual((await pairs(t, {}, headers)).event, [{ key: 'http.user_agent', value: 'curl/8.9.1' }, { key: 'tls.ja4', value: ja4 }])
    assert.deepEqual((await pairs(t, { trustedProxies: [] }, headers)).event, [{ key: 'http.user_agent', value: 'curl/8.9.1' }])
  }
  setEnv(t)
  // Of a repeated header nobody can tell which one the proxy wrote. A user agent is UTF-8, although Node reads Latin-1.
  const repeated = [['Host', 'a'], ['Client-JA4', ja4], ['Client-JA4', ja4], ['User-Agent', Buffer.from('é').toString('latin1')]]
  assert.deepEqual((await pairs(t, { ja4Header: 'client-ja4', trustedProxies: '10.0.0.1' }, repeated)).event, [
    { key: 'http.headers', value: 'host,user-agent' }, { key: 'http.user_agent', value: 'é' },
  ])
})

test('setFingerprint reaches the request from its calls, is bounded and never throws', async t => {
  setEnv(t)
  const { event } = await pairs(t, {}, [['Host', 'a']], async () => {
    for (const pair of [[], [undefined, 1], [Symbol('a'), {}], ['app.long', 'é'.repeat(513)], [`a${'b'.repeat(64)}`, '1']]) setFingerprint(...pair)
    await traceClient({ rpc: 'grpc' }, async () => setFingerprint('app.0', 'x'.repeat(1024)))
    await traceJob('step', () => setFingerprint('app.1', '1'))
    for (let i = 2; i < 100; i++) setFingerprint(`app.${i}`, '1')
    setFingerprint('app.1', '2')
  })
  assert.equal(event.length, 32)
  const value = key => event.find(pair => pair.key === key)?.value
  assert.deepEqual([value('app.0').length, value('app.1'), value('app.long')], [1024, '2', undefined])
  await traceJob('alone', () => setFingerprint('app.version', '1'))
  setFingerprint('app.version', '1')
  assert.doesNotMatch(JSON.stringify(items.at(-1)), /app\.version/)
})

test('duration is the time until the response was complete', async t => {
  setEnv(t)
  await pairs(t, {}, [['Host', 'a']], () => new Promise(resolve => setTimeout(resolve, 60)))
  const { durationUs } = items.find(item => item.source)
  assert.ok(durationUs >= 59_000 && durationUs < 5_000_000, durationUs)
})

test('an unmatched request is named by the path its client asked for, whatever that holds', t => {
  setEnv(t)
  for (const [url, path] of [
    ['/.env?token=1', '/.env'], ['/a%2Fb%20c', '/a/b c'], ['/caf%C3%A9', '/café'], ['/%zz%20', '/%zz%20'], ['/a%', '/a%'], ['/a%C3%2', '/a%C3%2'],
    ['/%ff', '/\ufffd'], ['/%ED%A0%80', '/\ufffd\ufffd\ufffd'], ['/%00', '/\0'], ['', '/'], ['?q', '/'], ['*', '*'], ['//evil.test/a', '//evil.test/a'],
    ['http://shop.test', '/'], ['http://shop.test?q', '/'], ['HTTP://shop.test:80/a%20b?q', '/a b'], ['/http://shop.test/a', '/http://shop.test/a'],
    [`/${'a'.repeat(2000)}`, `/${'a'.repeat(1023)}`], [`/${'%C3%A9'.repeat(2000)}`, `/${'é'.repeat(511)}`], [`/${'%F0%9F%98%80'.repeat(300)}`, `/${'😀'.repeat(255)}`],
    [`/${'%ff'.repeat(2000)}`, `/${'\ufffd'.repeat(341)}`],
  ]) assert.equal(requestPath(url), path, url)
})

// Through a real server, the worker and the core: what the platform and the sealed evidence hold.
async function run(t, options, env = {}) {
  const platform = await edge(t)
  await promisify(execFile)(process.execPath, [
    '--no-warnings', fileURLToPath(new URL('./events-service.mjs', import.meta.url)), JSON.stringify(options),
  ], { env: { ...process.env, ...environment, EMBER_KEY: platform.key, EMBER_SERVICE_NAME: 'shop', ...env }, timeout: 10000 })
  return platform
}

test('Ember gets equal hashes of each pair from span and event, and none after an opt-out', async t => {
  const platform = await run(t, {})
  const keys = ['app.version', 'http.headers', 'http.user_agent']
  assert.deepEqual(platform.traits[0].map(trait => trait.key), keys)
  assert.ok(platform.traits[0].every(trait => /^[\da-f]{32}$/.test(trait.hash)))
  assert.deepEqual(platform.spans[0].fingerprint, platform.traits[0])
  assert.ok(platform.events[0].durationUs > 0)
  for (const body of platform.bodies) assert.ok(!body.includes('host,connection') && !body.includes('app-1'))
  const spansOnly = await run(t, { http: false })
  assert.deepEqual([spansOnly.events.length, spansOnly.spans[0].fingerprint.map(trait => trait.key)], [0, keys])
  const without = await run(t, {}, { EMBER_REDACT: 'fingerprint, span.user_agent.original, span.ember.fingerprint.*' })
  assert.deepEqual([without.traits[0], without.spans[0].fingerprint], [[], []])
  for (const evidence of [...without.opened, ...without.openedEvents]) assert.doesNotMatch(evidence, /host,connection|app-1/)
})

test('an unmatched path is sent unless the option or its variable says no', async t => {
  for (const [options, variable, path] of [
    [{}, undefined, '/missing'], [{}, '1', '/missing'], [{}, '0', '/{unmatched}'], [{ unmatchedPaths: true }, '0', '/missing'], [{ unmatchedPaths: false }, '1', '/{unmatched}'],
  ]) {
    const { events: [event] } = await run(t, options, { EMBER_UNMATCHED_PATHS: variable })
    assert.deepEqual([event.operation[1].value, event.unmatched], [path, true])
  }
})
