import { createHash, createPrivateKey, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto'
import { open } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { parentPort, workerData } from 'node:worker_threads'
import { Producer, RedactionRefused } from './core.js'
import { captureBody, decodeConnection, instanceId, redactionBody, registerBody } from './wire.js'

interface Signer {
  id: string
  key: KeyObject
}

interface Instance extends Signer {
  producer: Producer
}

const { connection, service, allowHttp, apiUrl, redaction } = workerData as {
  connection: Uint8Array; service: string; allowHttp: boolean; apiUrl?: string
  redaction: { rules: string; key: string; keyFile?: string }
}
const { base, credential, seed, tokenFile } = decodeConnection(connection, allowHttp, apiUrl)

function enrollmentKey(): Signer | undefined {
  if (tokenFile) return
  // RFC 8410 PKCS#8 prefix for a 32-byte Ed25519 seed.
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed!])
  try {
    return { id: credential, key: createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }) }
  } finally {
    der.fill(0)
    seed!.fill(0)
  }
}

const enrollment = enrollmentKey()
connection.fill(0)
let offset = 0
let nextRegistration = 0

// At most `limit` bytes of a small file.
async function readSecret(path: string, limit: number) {
  const file = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(limit)
    const { bytesRead } = await file.read(buffer)
    return buffer.subarray(0, bytesRead)
  } finally {
    await file.close()
  }
}

async function token() {
  const limit = 8192 + 512
  const raw = await readSecret(tokenFile!, limit)
  try {
    const value = raw.toString().trim()
    if (raw.length === limit || !/^[!-~]{1,8192}$/.test(value)) throw new Error('Invalid enrollment token')
    return value
  } finally {
    raw.fill(0)
  }
}

// Trim bytes, not text: a key file need not be UTF-8.
function trimmed(raw: Buffer) {
  const space = (byte: number) => byte === 32 || (byte >= 9 && byte <= 13)
  let start = 0
  let end = raw.length
  while (start < end && space(raw[start])) start++
  while (end > start && space(raw[end - 1])) end--
  return raw.subarray(start, end)
}

// These settings stay wrong until a restart: say which, and stop instead of enrolling again.
function refuse(settings: string): never {
  parentPort!.postMessage({ refused: settings })
  process.exit()
}

/** The encoded settings every producer takes before it seals, if there are any, and their names. */
async function redactionSettings() {
  const { rules, keyFile } = redaction
  let key = trimmed(Buffer.from(redaction.key))
  if (keyFile) {
    if (key.length) refuse('EMBER_IDENTITY_KEY together with EMBER_IDENTITY_KEY_FILE')
    try {
      key = trimmed(await readSecret(keyFile, 4097))
    } catch {
      // Handled like an empty file. The error could hold the path.
    }
    if (!key.length) refuse('EMBER_IDENTITY_KEY_FILE (unreadable or empty)')
  }
  const names = []
  if (rules.trim()) names.push('redact (EMBER_REDACT)')
  if (key.length) names.push(`identityKey (${keyFile ? 'EMBER_IDENTITY_KEY_FILE' : 'EMBER_IDENTITY_KEY'}, 32-1024 bytes)`)
  return { names: names.join(' or '), body: names.length ? redactionBody(rules, key) : undefined }
}

const settings = redactionSettings()

async function post(path: string, body: Uint8Array, signer?: Signer, batch?: string) {
  const url = new URL(base + path)
  const headers: Record<string, string> = { 'content-type': 'application/x-protobuf' }
  if (signer) {
    const digest = `sha-256=:${createHash('sha256').update(body).digest('base64')}:`
    headers['content-digest'] = digest
    let names = '"@method" "@path" "content-digest"'
    let input = `"@method": POST\n"@path": ${url.pathname}\n"content-digest": ${digest}`
    if (batch) {
      headers['content-encoding'] = 'gzip'
      headers['idempotency-key'] = batch
      names += ' "idempotency-key"'
      input += `\n"idempotency-key": ${batch}`
    }
    const created = Math.floor((Date.now() + offset) / 1000)
    const params = `(${names});created=${created};keyid="${signer.id}";alg="ed25519"`
    const signature = sign(null, Buffer.from(`${input}\n"@signature-params": ${params}`), signer.key)
    headers['signature-input'] = `edge=${params}`
    headers.signature = `edge=:${signature.toString('base64')}:`
  } else {
    headers.authorization = `Bearer ${await token()}`
  }
  const response = await fetch(url, {
    method: 'POST', headers, body: body as Uint8Array<ArrayBuffer>, redirect: 'manual', signal: AbortSignal.timeout(15000),
  })
  const skew = Date.parse(response.headers.get('date') ?? '') - Date.now()
  if (Math.abs(skew - offset) > 2000) offset = skew
  return response
}

async function registration(response: Response, redaction?: Uint8Array) {
  if (response.status !== 201 || !response.body) {
    await response.body?.cancel()
    throw new Error('Enrollment refused')
  }
  const raw = Buffer.alloc(64 << 10)
  let length = 0
  try {
    const reader = response.body.getReader()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (length + value.length > raw.length) {
        await reader.cancel()
        throw new Error('Oversize enrollment')
      }
      raw.set(value, length)
      length += value.length
      value.fill(0)
    }
    const data = raw.subarray(0, length)
    return { id: instanceId(data), producer: new Producer(data, redaction) }
  } finally {
    raw.fill(0)
  }
}

function retryAfter(response: Response) {
  const after = response.headers.get('retry-after')
  if (!after) return 0
  const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now() - offset
  return ms > 0 ? Math.min(ms, 3600000) : 0
}

async function register(): Promise<Instance> {
  const { names, body } = await settings
  let delay = 1000
  for (;;) {
    const wait = nextRegistration - Date.now()
    if (wait > 0) await sleep(wait)
    try {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519')
      const publicBytes = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
      const response = await post('/v1/instances', registerBody(service, credential, publicBytes), enrollment)
      if (response.status === 429 || response.status === 503) nextRegistration = Date.now() + retryAfter(response)
      const instance = await registration(response, body)
      nextRegistration = Date.now() + 1000
      return { ...instance, key: privateKey }
    } catch (error) {
      if (error instanceof RedactionRefused) refuse(names)
      // Never expose enrollment response bodies, credentials or decoder diagnostics.
      nextRegistration = Math.max(nextRegistration, Date.now() + delay)
      delay = Math.min(delay * 2, 60000)
    }
  }
}

let ready = register()
// Only the first time: a later registration replaces an instance the platform no longer accepts.
ready.then(() => parentPort!.postMessage('registered'))

async function deliver(batch: string[]) {
  let instance = await ready
  let sealed
  try {
    const raw = captureBody(service, batch)
    try {
      sealed = instance.producer.seal(raw)
    } finally {
      raw.fill(0)
    }
  } catch {
    // Never reuse a possibly trapped allocator or send unsealed input.
    instance.producer.close()
    ready = register()
    return 0
  }
  if (!sealed) return 0
  const key = randomUUID()
  let backoff = 1000
  for (;;) {
    let wait = 0
    try {
      const response = await post('/v1/capture', sealed.body, instance, key)
      await response.body?.cancel()
      if (response.status === 204) return sealed.count
      if (response.status === 401) {
        instance.producer.close()
        ready = register()
        instance = await ready
        continue
      }
      if (response.status !== 429 && response.status < 500) return 0
      wait = retryAfter(response)
    } catch {
      // A lost response may have applied the batch. Keep both bytes and key.
    }
    await sleep(Math.max(wait, Math.random() * backoff))
    backoff = Math.min(backoff * 2, 60000)
  }
}

// The parent grants exactly one batch until we acknowledge its disposition.
parentPort!.on('message', async (batch: string[]) => {
  parentPort!.postMessage(await deliver(batch))
})
