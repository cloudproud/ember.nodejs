import { hostname } from 'node:os'
import protobuf from 'protobufjs/light.js'
import schema from './schema.json'

const root = protobuf.Root.fromJSON(schema)
const connection = root.lookupType('ember.v1.ConnectionKey')
const registration = root.lookupType('ember.v1.InstanceRegistration')
const registered = root.lookupType('ember.v1.InstanceRegistered')
const redaction = root.lookupType('ember.v1.Redaction')
const capture = root.lookupType('ember.v1.CaptureBatch')
const sealed = root.lookupType('ember.v1.SealedBatch')
const traces = root.lookupType('opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest')

// An explicit API URL replaces only the key's platform URL and passes the same checks.
export function decodeConnection(data: Uint8Array, allowHttp: boolean, apiUrl?: string) {
  const key = connection.decode(data) as unknown as {
    platformUrl: string; credential: Uint8Array; enrollmentSeed?: Uint8Array; federated?: { tokenFile: string }
  }
  const platformUrl = apiUrl || key.platformUrl
  const url = new URL(platformUrl)
  const local = /^127\./.test(url.hostname) && /^\d+(\.\d+){3}$/.test(url.hostname) || url.hostname === '[::1]'
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && (local || allowHttp))) ||
      url.username || url.password || /[?#]/.test(platformUrl) || key.credential.length !== 16) {
    throw new Error('Invalid connection')
  }
  const credential = Buffer.from(key.credential).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.+)$/, '$1-$2-$3-$4-$5')
  const tokenFile = key.federated?.tokenFile
  if (key.federated
      ? Object.hasOwn(key, 'enrollmentSeed') || !tokenFile || tokenFile.includes('\0') || Buffer.byteLength(tokenFile) > 4096
      : key.enrollmentSeed?.length !== 32) {
    throw new Error('Invalid enrollment')
  }
  return { base: url.href.replace(/\/+$/, ''), credential, seed: key.enrollmentSeed, tokenFile }
}

const host = hostname()
const started = new Date().toISOString()

export function registerBody(node: string, credential: string, publicKey: Uint8Array) {
  const name = /^[!-~]{1,256}$/.test(host) ? host : 'unknown'
  return registration.encode({
    name, node, kind: 'service', credential, publicKey,
    params: { sdk: 'nodejs', sdk_version: SDK_VERSION, host: name, pid: String(process.pid), started_at: started },
  }).finish()
}

export function instanceId(data: Uint8Array) {
  const { id } = registered.decode(data) as unknown as { id: string }
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)) throw new Error('Invalid registration')
  return id
}

export function redactionBody(rules: string, identityKey: Uint8Array) {
  return redaction.encode({ rules, identityKey }).finish()
}

export function captureBody(service: string, batch: string[]) {
  const parsed = batch.map(item => JSON.parse(item))
  const events = parsed.filter(item => item.source)
  const spans = parsed.filter(item => !item.source)
  const resource = { attributes: [{ key: 'service.name', value: { stringValue: service } }] }
  const scopeSpans = [{ scope: { name: '@cloudproud/ember.nodejs' }, spans }]
  const items: object[] = events.map(event => ({ event }))
  if (!spans.length) return capture.encode({ items }).finish()
  const request = traces.fromObject({ resourceSpans: [{ resource, scopeSpans }] })
  const otlp = traces.encode(request).finish()
  return capture.encode({ items: [...items, { traces: { otlp } }] }).finish()
}

// Count only kept spans and events. Skip ciphertext and observations without decoding or copying them.
export function sealedBatch(bytes: Uint8Array) {
  const { spans, events } = sealed.fields
  const reader = protobuf.Reader.create(bytes)
  let count = 0
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    if (tag >>> 3 === spans.id || tag >>> 3 === events.id) count++
    reader.skipType(tag & 7)
  }
  return count
}
