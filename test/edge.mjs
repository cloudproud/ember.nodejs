import assert from 'node:assert/strict'
import { createDecipheriv, createHash, createPublicKey, generateKeyPairSync, hkdfSync, privateDecrypt, randomBytes, randomUUID, verify } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { crc32, gunzipSync } from 'node:zlib'
import protobuf from 'protobufjs'
import wire from '../src/worker/schema.json' with { type: 'json' }

// Verify signatures and decode the public wire fields independently of the SDK.
const schema = protobuf.parse(`syntax = "proto3";
  message Key { string url = 1; bytes credential = 2; bytes seed = 3; }
  message Registration {
    string node = 1; map<string,string> params = 3; string credential = 4; bytes publicKey = 5; string kind = 6;
  }
  message Registered { string id = 1; string node = 2; bytes hash = 3; string pem = 4; uint32 version = 5; }
  message Batch { bytes node = 3; bytes sealId = 8; uint32 version = 9; bytes wrapped = 10; repeated SealedEvent events = 11; repeated Item spans = 12; }
  message SealedEvent { uint32 ordinal = 1; Observation observation = 2; bytes sealed = 4; }
  message Observation { string clientAddressHash = 13; repeated Trait fingerprint = 22; }
  message Trait { string key = 1; string hash = 2; }
  message Item { uint32 ordinal = 1; Span span = 2; bytes sealed = 5; }
  message Span {
    bytes traceId = 3; bytes spanId = 4; bytes parentSpanId = 5; uint32 flags = 6; int32 kind = 7;
    int32 status = 10; string nameHash = 12; repeated Attribute attributes = 15; repeated Trait fingerprint = 29;
  }
  message Attribute { string key = 1; string value = 2; string hash = 3; }
`).root
const Event = protobuf.Root.fromJSON(wire).lookupType('ember.v1.Event')
const Sealed = protobuf.Root.fromJSON(wire).lookupType('ember.v1.SealedBatch')
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 })
const pem = publicKey.export({ type: 'spki', format: 'pem' })

// Open synthetic evidence with the test receiver's own key. Inspecting only
// redacted attributes would miss credentials accidentally sealed by the SDK.
function evidence(batch, dataKey, item) {
  const ordinal = Buffer.alloc(4)
  ordinal.writeUInt32BE(item.ordinal)
  const info = Buffer.concat([Buffer.from('ember/v1/seal/item'), ordinal])
  const key = hkdfSync('sha256', dataKey, Buffer.alloc(0), info, 32)
  const cipher = createDecipheriv('aes-256-gcm', key, Buffer.alloc(12))
  cipher.setAAD(Buffer.concat([batch.node, batch.sealId, ordinal]))
  cipher.setAuthTag(item.sealed.subarray(-16))
  return Buffer.concat([cipher.update(item.sealed.subarray(0, -16)), cipher.final()])
}

function signed(req, body, id, key) {
  const h = req.headers
  assert.equal(req.method, 'POST')
  assert.equal(h.authorization, undefined)
  assert.equal(h['content-type'], 'application/x-protobuf')
  const digest = `sha-256=:${createHash('sha256').update(body).digest('base64')}:`
  assert.equal(h['content-digest'], digest)
  const created = Number(h['signature-input'].match(/;created=(\d+);/)[1])
  assert.ok(Math.abs(created - Date.now() / 1000) < 300)
  const parts = { '@method': 'POST', '@path': req.url, 'content-digest': digest }
  if (req.url === '/v1/capture') {
    assert.ok(h['idempotency-key'])
    parts['idempotency-key'] = h['idempotency-key']
  }
  const names = Object.keys(parts).map(k => `"${k}"`).join(' ')
  const params = `(${names});created=${created};keyid="${id}";alg="ed25519"`
  assert.equal(h['signature-input'], `edge=${params}`)
  const base = Object.entries({ ...parts, '@signature-params': params }).map(([k, v]) => `"${k}": ${v}`).join('\n')
  assert.ok(verify(null, Buffer.from(base), key, Buffer.from(h.signature.slice(6, -1), 'base64')))
}

export async function edge(t, { refuseFirst = false, missingKeys = false, firstStatus, keyUrl } = {}) {
  const credential = randomUUID()
  const node = randomUUID()
  const hash = randomBytes(32)
  const enrollment = generateKeyPairSync('ed25519')
  let instance
  const registrations = []
  const attempts = []
  const spans = []
  const events = []
  const opened = []
  const openedEvents = []
  // The keyed hashes of each event's client address and fingerprint, and every decompressed body.
  const callers = []
  const traits = []
  const bodies = []
  // The whole observation of each event, with enum names.
  const observations = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    if (req.url === '/v1/instances') {
      signed(req, body, credential, enrollment.publicKey)
      const reg = schema.lookupType('Registration').decode(body)
      assert.equal(reg.credential, credential)
      assert.equal(reg.kind, 'service')
      assert.equal(reg.params.sdk, 'nodejs')
      registrations.push(reg.node)
      const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: reg.publicKey.toString('base64url') }, format: 'jwk' })
      instance = { id: randomUUID(), key }
      const reply = missingKeys ? { id: instance.id } : { id: instance.id, node, hash, pem, version: 3 }
      res.writeHead(201, { 'content-type': 'application/x-protobuf' })
      return res.end(schema.lookupType('Registered').encode(reply).finish())
    }
    assert.equal(req.url, '/v1/capture')
    signed(req, body, instance.id, instance.key)
    assert.equal(req.headers['content-encoding'], 'gzip')
    const raw = gunzipSync(body)
    assert.ok(!raw.includes('private-value') && !raw.includes(hash))
    bodies.push(raw)
    const batch = schema.lookupType('Batch').decode(raw)
    assert.equal(batch.node.toString('hex'), node.replaceAll('-', ''))
    assert.equal(batch.sealId.length, 16)
    assert.equal(batch.wrapped.length, 384)
    assert.equal(batch.version, 3)
    assert.ok(batch.spans.length + batch.events.length)
    attempts.push({ id: req.headers['idempotency-key'], digest: req.headers['content-digest'] })
    if (attempts.length === 1 && (firstStatus || refuseFirst)) {
      return res.writeHead(firstStatus ?? 401, { location: '/refused' }).end()
    }
    const dataKey = privateDecrypt({ key: privateKey, oaepHash: 'sha256' }, batch.wrapped)
    for (const item of batch.spans) {
      const rawSpan = evidence(batch, dataKey, item)
      assert.ok(rawSpan.includes(item.span.spanId))
      assert.ok(rawSpan.includes('@cloudproud/ember.nodejs'))
      assert.ok(!rawSpan.includes('private-value'))
      spans.push(item.span)
      opened.push(rawSpan.toString())
    }
    observations.push(...Sealed.toObject(Sealed.decode(raw), { enums: String, longs: String, arrays: true, defaults: true }).events.map(item => item.observation))
    for (const item of batch.events) {
      const rawEvent = evidence(batch, dataKey, item)
      assert.ok(!rawEvent.includes('private-value'))
      openedEvents.push(rawEvent.toString())
      callers.push(item.observation.clientAddressHash)
      traits.push(item.observation.fingerprint)
      events.push(Event.toObject(Event.decode(rawEvent), { longs: Number }))
    }
    dataKey.fill(0)
    res.writeHead(204).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const seed = Buffer.from(enrollment.privateKey.export({ format: 'jwk' }).d, 'base64url')
  const bytes = schema.lookupType('Key').encode({
    url: keyUrl ?? `http://127.0.0.1:${server.address().port}`, credential: Buffer.from(credential.replaceAll('-', ''), 'hex'), seed,
  }).finish()
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(bytes))
  const key = `emberkey1_${Buffer.concat([bytes, checksum]).toString('base64url')}`
  return { key, url: `http://127.0.0.1:${server.address().port}`, spans, events, callers, traits, bodies, observations, opened, openedEvents, registrations, attempts }
}
