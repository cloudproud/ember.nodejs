import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { traceClient } from '@cloudproud/ember.nodejs'
import { startDatabase } from '../dist/database.js'
import { openQueue } from '../dist/processor.js'
import { Span, install } from '../dist/span.js'
import { edge } from './edge.mjs'

process.env.EMBER_SERVICE_NAME = 'shop'
delete process.env.EMBER_KEY

test('missing or invalid credentials never block startup or reach diagnostics', t => {
  const logs = []
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')))
  assert.equal(openQueue(), undefined)
  assert.match(logs.pop(), /EMBER_KEY is not set/)
  process.env.EMBER_KEY = 'emberkey1_private-value'
  assert.equal(openQueue(), undefined)
  assert.equal(logs.length, 1)
  assert.doesNotMatch(logs[0], /private-value/)
})

test('an unprovisioned instance never sends raw capture; overload drops and flush is bounded', { timeout: 8000 }, async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const platform = await edge(t, { missingKeys: true })
  process.env.EMBER_KEY = platform.key
  const queue = openQueue()
  for (let i = 0; i < 8300; i++) new Span('request', 2).finish(queue)
  const { queued, dropped } = queue.stats()
  assert.ok(dropped > 0 && queued > 0)
  assert.equal(dropped + queued, 8300)
  await queue.shutdown()
  assert.ok(platform.registrations.length >= 1)
  assert.equal(platform.attempts.length, 0)
  assert.equal(warn.mock.callCount(), 0)
  assert.deepEqual(queue.stats(), { accepted: 0, queued: 0, dropped: 8300 })
})

test('401 re-enrolls and resends identical sealed bytes; database selectors remain usable', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const platform = await edge(t, { refuseFirst: true })
  process.env.EMBER_KEY = platform.key
  const queue = openQueue()
  const context = new AsyncLocalStorage()
  install({ queue, context })
  const failure = new Error('private-value')
  const root = new Span('request', 2)
  await context.run(root, async () => {
    await assert.rejects(traceClient({ db: 'postgresql', operation: 'UPDATE', statement: 'private-value' }, async () => {
      throw failure
    }), error => error === failure)
  })
  await Promise.all([queue.forceFlush(), queue.forceFlush()])
  assert.deepEqual(platform.registrations, ['shop', 'shop'])
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [['[Ember] Connected as "shop".']])
  assert.equal(platform.attempts.length, 2)
  assert.deepEqual(platform.attempts[0], platform.attempts[1])
  assert.deepEqual(queue.stats(), { accepted: 1, dropped: 0, queued: 0 })
  const [stored] = platform.spans
  assert.equal(stored.kind, 3)
  assert.equal(stored.status, 2)
  assert.equal(stored.parentSpanId.toString('base64'), root.spanId)
  assert.deepEqual(stored.attributes.map(a => [a.key, a.value]), [
    ['db.system.name', 'postgresql'], ['db.operation.name', 'UPDATE'],
  ])
  await queue.shutdown()
})

test('only sealed evidence identifies the two SELECTs, unless the operator removes templates', async t => {
  for (const redact of ['', 'span.db.query.template']) {
    const platform = await edge(t)
    process.env.EMBER_KEY = platform.key
    const queue = openQueue({ redact })
    const context = new AsyncLocalStorage()
    install({ queue, context })
    await context.run(new Span('request', 2), async () => {
      for (const table of ['lists', 'members']) {
        const sql = `SELECT id FROM ${table} WHERE name = 'private-value'`
        await traceClient({ db: 'postgresql', operation: 'SELECT', sql }, async () => {})
      }
    })
    await queue.shutdown()
    const templates = platform.spans.map(s => s.attributes.find(a => a.key === 'db.query.template'))
    assert.equal(templates.length, 2)
    assert.ok(templates.every(a => a.hash && !a.value))
    assert.equal(templates[0].hash === templates[1].hash, !!redact)
    for (const [i, table] of ['lists', 'members'].entries()) {
      assert.equal(platform.opened[i].includes(`SELECT id FROM ${table} WHERE name = ?`), !redact)
      assert.equal(platform.opened[i].includes('[redacted]'), !!redact)
    }
  }
})

test('transient failure retains sealed bytes, then drains a second batch without losing spans', async t => {
  const platform = await edge(t, { firstStatus: 503 })
  process.env.EMBER_KEY = platform.key
  const queue = openQueue()
  for (let i = 0; i < 300; i++) new Span('request', 2).finish(queue)
  await queue.shutdown()
  assert.deepEqual(platform.registrations, ['shop'])
  assert.equal(platform.attempts.length, 3)
  assert.deepEqual(platform.attempts[0], platform.attempts[1])
  assert.notEqual(platform.attempts[1].id, platform.attempts[2].id)
  assert.equal(new Set(platform.spans.map(s => s.spanId.toString('hex'))).size, 300)
  assert.deepEqual(queue.stats(), { accepted: 300, queued: 0, dropped: 0 })
})

test('never forwards a signed request across a redirect', async t => {
  const platform = await edge(t, { firstStatus: 307 })
  process.env.EMBER_KEY = platform.key
  const queue = openQueue()
  new Span('request', 2).finish(queue)
  await queue.shutdown()
  assert.equal(platform.attempts.length, 1)
  assert.deepEqual(queue.stats(), { accepted: 0, queued: 0, dropped: 1 })
})

test('apiUrl replaces the key URL, beats EMBER_API_URL, and an invalid one refuses to start', async t => {
  const keyed = await edge(t)
  const override = await edge(t, { keyUrl: 'http://127.0.0.1:1' })
  process.env.EMBER_KEY = override.key
  process.env.EMBER_API_URL = 'https://invalid.example?private-value'
  let queue = openQueue({ apiUrl: ` ${override.url} ` })
  new Span('request', 2).finish(queue)
  await queue.shutdown()
  assert.deepEqual(override.registrations, ['shop'])

  process.env.EMBER_KEY = keyed.key
  process.env.EMBER_API_URL = ' '
  queue = openQueue()
  new Span('request', 2).finish(queue)
  await queue.shutdown()
  assert.deepEqual(keyed.registrations, ['shop'])

  process.env.EMBER_API_URL = `${keyed.url}?query`
  const logs = []
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')))
  queue = openQueue()
  new Span('request', 2).finish(queue)
  await queue.shutdown()
  delete process.env.EMBER_API_URL
  assert.deepEqual(keyed.registrations, ['shop'])
  assert.deepEqual(queue.stats(), { accepted: 0, queued: 0, dropped: 1 })
  assert.ok(logs.every(line => !line.includes(keyed.key)))
})

const identityKey = '0123456789abcdef0123456789abcdef'

function redactionEnv(t, values) {
  const names = ['EMBER_REDACT', 'EMBER_IDENTITY_KEY', 'EMBER_IDENTITY_KEY_FILE']
  const clear = () => { for (const name of names) delete process.env[name] }
  clear()
  t.after(clear)
  Object.assign(process.env, values)
}

function secretSpan() {
  const span = new Span('client', 3)
  span.text('db.namespace', 'rule-value')
  span.text('db.connection.id', 'kept-value')
  span.text('app.password', 'secret-value')
  span.text('enduser.id', 'user-value')
  return span
}

test('every producer redacts secrets, rule matches and identities; options beat the environment', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'ember-'))
  t.after(() => rmSync(directory, { recursive: true }))
  const file = join(directory, 'identity')
  // Not UTF-8, so decoding the file as text would change the HMAC.
  const fileKey = Buffer.concat([Buffer.from(identityKey), Buffer.from([0xff, 0xa0])])
  writeFileSync(file, Buffer.concat([Buffer.from('\n '), fileKey, Buffer.from('\r\n')]))
  for (const [options, values, key] of [
    [{ redact: ['span.db.*', '!span.db.connection.id'], identityKey: ` ${identityKey}\n` },
      { EMBER_REDACT: '!', EMBER_IDENTITY_KEY: 'short', EMBER_IDENTITY_KEY_FILE: '/missing' }, identityKey],
    [{}, { EMBER_REDACT: 'span.db.*, !span.db.connection.id', EMBER_IDENTITY_KEY_FILE: file }, fileKey],
  ]) {
    redactionEnv(t, values)
    // The first batch is refused, so the second is sealed by the producer of a new registration.
    const platform = await edge(t, { refuseFirst: true })
    process.env.EMBER_KEY = platform.key
    const queue = openQueue(options)
    for (let i = 0; i < 2; i++) {
      secretSpan().finish(queue)
      await queue.forceFlush()
    }
    await queue.shutdown()
    assert.equal(platform.registrations.length, 2)
    assert.equal(platform.opened.length, 2)
    const user = createHmac('sha256', key).update('user:user-value').digest('hex')
    for (const evidence of platform.opened) {
      assert.doesNotMatch(evidence, /rule-value|secret-value|user-value/)
      assert.match(evidence, /kept-value/)
      assert.equal(evidence.split('[redacted]').length, 3)
      assert.ok(evidence.includes(user))
    }
  }
})

test('secret attributes are redacted without settings, everything else is kept', async t => {
  redactionEnv(t, { EMBER_REDACT: ' ', EMBER_IDENTITY_KEY: '' })
  const platform = await edge(t)
  process.env.EMBER_KEY = platform.key
  const queue = openQueue()
  secretSpan().finish(queue)
  await queue.shutdown()
  assert.doesNotMatch(platform.opened[0], /secret-value/)
  for (const kept of ['rule-value', 'kept-value', 'user-value']) assert.ok(platform.opened[0].includes(kept))
})

test('default names cover nested values and credentials inside a value; a generic value needs a rule', async t => {
  const text = stringValue => ({ stringValue })
  const map = values => ({ kvlistValue: { values: Object.entries(values).map(([key, value]) => ({ key, value })) } })
  const secret = ['nested-secret', 'array-secret', 'under-secret', 'named-secret', 'url-secret', 'query-secret', 'json-secret']
  const plain = ['generic-value', 'plain-value', 'array-value', 'db.internal', 'page=2']
  const except = (list, value) => list.filter(item => item !== value)
  for (const [rules, gone, kept] of [
    ['', secret, plain],
    ['span.value', [...secret, 'generic-value'], except(plain, 'generic-value')],
    ['span.app.items[].value', [...secret, 'array-value'], except(plain, 'array-value')],
    ['!span.app.token', except(secret, 'under-secret'), [...plain, 'under-secret']],
  ]) {
    redactionEnv(t, { EMBER_REDACT: rules })
    const platform = await edge(t)
    process.env.EMBER_KEY = platform.key
    const queue = openQueue()
    const span = new Span('client', 3)
    span.attributes.push(
      { key: 'app.config', value: map({ user: map({ password: text('nested-secret'), color: text('plain-value') }) }) },
      { key: 'app.items', value: { arrayValue: { values: [map({ client_secret: text('array-secret'), value: text('array-value') })] } } },
      { key: 'app.token', value: map({ value: text('under-secret') }) },
    )
    span.text('value', 'generic-value')
    span.text('app.private_key', 'named-secret')
    span.text('db.namespace', 'postgres://app:url-secret@db.internal/shop')
    span.text('app.link', '/orders?page=2&access_token=query-secret')
    span.text('app.state', '{"password":"json-secret","page":2}')
    span.finish(queue)
    await queue.shutdown()
    const [evidence] = platform.opened
    for (const value of gone) assert.ok(!evidence.includes(value), `${rules}: ${value}`)
    for (const value of kept) assert.ok(evidence.includes(value), `${rules}: ${value}`)
  }
})

test('credentials in SQL never reach the evidence, names stay unless a rule removes the template', async t => {
  for (const [rules, kept] of [['', true], ['span.db.query.template', false]]) {
    redactionEnv(t, { EMBER_REDACT: rules })
    const platform = await edge(t)
    process.env.EMBER_KEY = platform.key
    const queue = openQueue()
    const context = new AsyncLocalStorage()
    install({ queue, context })
    const statements = [
      ['postgresql', "ALTER USER app PASSWORD 'private-value'"],
      ['postgresql', "SELECT id FROM app WHERE value = 'private-value' /* private-value */"],
      ['postgresql', "CREATE USER MAPPING FOR app SERVER s OPTIONS (password 'private-value')"],
      ['mysql', "CREATE USER app IDENTIFIED BY 'private-value'"],
      ['mysql', "INSERT INTO app (api_key, value) VALUES (\"private-value\", 'private-value')"],
    ]
    context.run(new Span('request', 2), () => {
      for (const [system, sql] of statements) startDatabase({ system, sql })(false)
    })
    await queue.shutdown()
    assert.equal(platform.opened.length, statements.length)
    for (const evidence of platform.opened) {
      assert.equal(/\bapp\b/.test(evidence), kept)
      assert.equal(evidence.includes('[redacted]'), !kept)
    }
  }
})

test('settings that cannot be applied stop the sensor, not the service, and name the setting only', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  for (const [options, values, setting, registrations] of [
    [{ redact: 'span.private-rule !' }, {}, /redact \(EMBER_REDACT\);/, 1],
    [{}, { EMBER_IDENTITY_KEY: 'private-key' }, /identityKey \(EMBER_IDENTITY_KEY, 32-1024 bytes\);/, 1],
    [{}, { EMBER_IDENTITY_KEY_FILE: '/private-missing' }, /EMBER_IDENTITY_KEY_FILE \(unreadable or empty\);/, 0],
    [{}, { EMBER_IDENTITY_KEY_FILE: '/dev/null' }, /EMBER_IDENTITY_KEY_FILE \(unreadable or empty\);/, 0],
    [{}, { EMBER_IDENTITY_KEY: identityKey, EMBER_IDENTITY_KEY_FILE: '/dev/null' }, /EMBER_IDENTITY_KEY together with EMBER_IDENTITY_KEY_FILE;/, 0],
  ]) {
    redactionEnv(t, values)
    const platform = await edge(t)
    process.env.EMBER_KEY = platform.key
    const queue = openQueue(options)
    secretSpan().finish(queue)
    await queue.forceFlush()
    secretSpan().finish(queue)
    await queue.shutdown()
    assert.equal(platform.registrations.length, registrations)
    assert.equal(platform.attempts.length, 0)
    assert.deepEqual(queue.stats(), { accepted: 0, queued: 0, dropped: 2 })
    const logs = warn.mock.calls.map(call => call.arguments.join(' '))
    warn.mock.resetCalls()
    assert.equal(logs.length, 1, logs.join('\n'))
    assert.match(logs[0], setting)
    assert.doesNotMatch(logs[0], /private|0123456789/)
  }
})
