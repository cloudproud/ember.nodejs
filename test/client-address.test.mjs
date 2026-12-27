import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { clientReader } from '../dist/client-address.js'
import { edge } from './edge.mjs'

const trustedProxies = ['10.0.0.0/8', 'fd00::/8']
const environment = { EMBER_CLIENT_ADDRESS: undefined, EMBER_TRUSTED_PROXIES: undefined, VERCEL: undefined, AWS_LAMBDA_FUNCTION_NAME: undefined }
function setEnv(t, values = {}) {
  const before = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]))
  const apply = env => { for (const [name, value] of Object.entries(env)) if (value === undefined) delete process.env[name]; else process.env[name] = value }
  t.after(() => apply(before))
  apply({ ...environment, ...values })
}
const read = (peer, headers = {}, options = { trustedProxies }) => clientReader(options)?.({ socket: { remoteAddress: peer }, headers })

// The vectors of the Go SDK (TestClientAddress), with the peer as Node names it: without a port.
test('the client is the peer, or what trusted proxies forwarded', t => {
  setEnv(t)
  for (const [name, peer, headers, expected] of [
    ['peer', '192.0.2.1', {}, '192.0.2.1'],
    ['no peer, such as on a unix socket', undefined, { 'x-forwarded-for': '198.51.100.7' }, undefined],
    ['unparseable peer', '@', { 'x-forwarded-for': '198.51.100.7' }, undefined],
    ['ipv4-mapped peer', '::ffff:192.0.2.1', {}, '192.0.2.1'],
    ['untrusted peer ignores headers', '192.0.2.1', { forwarded: 'for=198.51.100.7', 'x-forwarded-for': '198.51.100.7' }, '192.0.2.1'],
    ['trusted peer without headers', '10.0.0.2', {}, '10.0.0.2'],
    ['ipv4-mapped trusted peer', '::ffff:10.0.0.2', { 'x-forwarded-for': '198.51.100.7' }, '198.51.100.7'],
    ['every hop trusted: the oldest', '10.0.0.2', { 'x-forwarded-for': '10.1.1.1, 10.0.0.9' }, '10.1.1.1'],
    ['spoofed leftmost hop is skipped', '10.0.0.2', { 'x-forwarded-for': '1.1.1.1, 198.51.100.7' }, '198.51.100.7'],
    ['spoofed hop before trusted ones', '10.0.0.2', { 'x-forwarded-for': '1.1.1.1, 203.0.113.5, 10.0.0.1' }, '203.0.113.5'],
    ['hop with port', '10.0.0.2', { 'x-forwarded-for': '198.51.100.7:5555' }, '198.51.100.7'],
    ['unknown hop stops at the last address', '10.0.0.2', { forwarded: 'for=unknown, for=10.0.0.7' }, '10.0.0.7'],
    ['obfuscated hop', '10.0.0.2', { forwarded: 'for=_hidden' }, '10.0.0.2'],
    ['element without for', '10.0.0.2', { forwarded: 'proto=https' }, '10.0.0.2'],
    ['Forwarded wins', '10.0.0.2', { forwarded: 'for=192.0.2.60;proto=https, For="[2001:db8:cafe::17]:4711"', 'x-forwarded-for': '198.51.100.7' }, '2001:db8:cafe::17'],
    ['bracketed ipv6 without port', 'fd00::1', { forwarded: 'for="[2001:db8::1]"' }, '2001:db8::1'],
    ['ipv6 in canonical form', '10.0.0.2', { 'x-forwarded-for': '2001:DB8:0:0:1:0:0:1' }, '2001:db8::1:0:0:1'],
    ['zone dropped', '10.0.0.2', { 'x-forwarded-for': 'fe80::1%eth0' }, 'fe80::1'],
  ]) assert.equal(read(peer, headers), expected, name)
  assert.equal(read('192.0.2.1', { 'x-forwarded-for': '198.51.100.7' }, {}), '192.0.2.1', 'nothing is trusted by default')
  assert.equal(read('192.0.2.1', { 'x-forwarded-for': '198.51.100.7' }, { trustedProxies: '::/0' }), '192.0.2.1')
})

test('settings: an option beats its variable, one address is a network, and anything else is refused', t => {
  setEnv(t, { EMBER_TRUSTED_PROXIES: ' 192.0.2.1, 10.0.0.0/8 ' })
  const headers = { 'x-forwarded-for': '198.51.100.7' }
  assert.equal(read('192.0.2.1', headers, {}), '198.51.100.7')
  assert.equal(read('192.0.2.2', headers, {}), '192.0.2.2')
  assert.equal(read('192.0.2.1', headers, { trustedProxies: [] }), '192.0.2.1')
  for (const trustedProxies of ['nope', '10.0.0.0/33', '10.0.0.0/', 'fd00::/129', '10.0.0.0/8 fd00::/8', '10.0.0.0/8/8', 'fe80::1%eth0']) {
    assert.throws(() => clientReader({ trustedProxies }), trustedProxies)
  }
  for (const [value, on] of [['', true], ['1', true], ['TRUE', true], ['0', false], ['false', false], ['off', false]]) {
    process.env.EMBER_CLIENT_ADDRESS = value
    assert.deepEqual([undefined, true, false].map(clientAddress => !!clientReader({ clientAddress })), [on, true, false], value)
  }
})

test("a serverless platform's own launcher is never the client", t => {
  for (const name of ['VERCEL', 'AWS_LAMBDA_FUNCTION_NAME']) {
    setEnv(t, { [name]: '1' })
    const headers = { 'x-forwarded-for': '198.51.100.7' }
    assert.equal(read('127.0.0.1', headers), undefined)
    assert.equal(read('127.0.0.1', headers, { trustedProxies: '127.0.0.1' }), '198.51.100.7')
    assert.equal(read('127.0.0.1', {}, { trustedProxies: '127.0.0.1' }), undefined)
  }
})

// Through a real server, the worker and the pinned core: what the platform and the sealed evidence hold.
async function run(t, options, env = {}) {
  const platform = await edge(t)
  await promisify(execFile)(process.execPath, [
    '--no-warnings', fileURLToPath(new URL('./events-service.mjs', import.meta.url)), JSON.stringify(options), '203.0.113.66',
  ], { env: { ...process.env, ...environment, EMBER_KEY: platform.key, EMBER_SERVICE_NAME: 'shop', ...env }, timeout: 10000 })
  const [span] = platform.spans
  return { platform, hash: platform.callers[0], attribute: span.attributes.find(a => a.key === 'client.address') }
}

test('span and event name the peer by default, whatever the caller claims; only sealed evidence holds it', async t => {
  const { platform, hash, attribute } = await run(t, {})
  assert.match(hash, /^[\da-f]{32}$/)
  assert.ok(attribute.hash && !attribute.value)
  for (const evidence of [...platform.opened, ...platform.openedEvents]) {
    assert.match(evidence, /127\.0\.0\.1/)
    assert.doesNotMatch(evidence, /203\.0\.113\.66/)
  }
  for (const body of platform.bodies) assert.ok(!body.includes('127.0.0.1') && !body.includes('203.0.113.66'))
})

test('a trusted proxy, an identity key and the opt-out reach both', async t => {
  const proxied = await run(t, {}, { EMBER_TRUSTED_PROXIES: '127.0.0.0/8' })
  for (const evidence of [...proxied.platform.opened, ...proxied.platform.openedEvents]) assert.match(evidence, /203\.0\.113\.66/)
  const keyed = await run(t, { identityKey: '0123456789abcdef'.repeat(2) })
  assert.match(keyed.hash, /^[\da-f]{32}$/)
  // printf address:127.0.0.1 | openssl dgst -sha256 -hmac 0123456789abcdef0123456789abcdef
  const pseudonym = '16bae1b63807a40a1fa91e0f4b681734e7a4f30f2d6188d53368fd990bb1562c'
  for (const evidence of [...keyed.platform.opened, ...keyed.platform.openedEvents]) {
    assert.ok(evidence.includes(pseudonym) && !evidence.includes('127.0.0.1'))
  }
  for (const without of [await run(t, { clientAddress: false }), await run(t, {}, { EMBER_CLIENT_ADDRESS: '0' })]) {
    assert.equal(without.hash, '')
    assert.equal(without.attribute, undefined)
    for (const evidence of [...without.platform.opened, ...without.platform.openedEvents]) assert.doesNotMatch(evidence, /127\.0\.0\.1/)
  }
})
