import { Worker } from 'node:worker_threads'
import { crc32 } from 'node:zlib'
import type { ClientOptions } from './client-address.js'
import type { HttpEvent } from './http-event.js'
import type { Span } from './span.js'
import { join } from 'node:path'

export interface Options extends ClientOptions {
  /** Edge API URL replacing the key's platform URL. Defaults to `EMBER_API_URL`. */
  apiUrl?: string
  /** Also send each request's route, structure without values, response status and size as an HTTP event. Defaults to `EMBER_HTTP_EVENTS`, else `true`. */
  http?: boolean
  /** Name a request that no route matched by its path in its HTTP event. Defaults to `EMBER_UNMATCHED_PATHS`, else `true`. */
  unmatchedPaths?: boolean
  /** Note who is signed in and which records the database gave and changed for them. Of the records only names, forms and keyed hashes leave this process. Defaults to `EMBER_ACCESS`, else `true`. */
  access?: boolean
  /** Tables your framework keeps for itself, whose statements are left out. Defaults to `EMBER_FRAMEWORK_TABLES`, else `session` and `sessions`. */
  frameworkTables?: string | string[]
  /** Rules for values to remove before anything is hashed or sealed, such as `span.db.namespace`. Defaults to `EMBER_REDACT`. */
  redact?: string | string[]
  /** Secret HMAC key of 32-1024 bytes that replaces user ids and client addresses. Defaults to `EMBER_IDENTITY_KEY` or the file `EMBER_IDENTITY_KEY_FILE`. */
  identityKey?: string
}

export function openQueue(options: Options = {}) {
  const key = process.env.EMBER_KEY?.trim()
  if (!key) {
    console.warn('[Ember] EMBER_KEY is not set; tracing disabled.')
    return
  }
  const apiUrl = (options.apiUrl ?? process.env.EMBER_API_URL)?.trim() || undefined
  const service = process.env.EMBER_SERVICE_NAME
  if (!service || !/^[A-Za-z0-9._-]{1,64}$/.test(service)) {
    console.warn('[Ember] Set EMBER_SERVICE_NAME to the enrolled service name; tracing disabled.')
    return
  }
  const encoded = key.length <= 4096 && /^emberkey1_([\w-]+)$/.exec(key)?.[1]
  const raw = Buffer.from(encoded || '', 'base64url')
  const connection = raw.subarray(0, -4)
  try {
    if (!encoded || raw.length <= 4 || raw.toString('base64url') !== encoded || crc32(connection) !== raw.readUInt32BE(connection.length)) {
      console.warn('[Ember] Invalid EMBER_KEY; tracing disabled.')
      return
    }
    // Don't inherit preloads or service secrets in the delivery worker.
    const data = Uint8Array.from(connection)
    const worker = new Worker(join(__dirname, 'worker.cjs'), {
      execArgv: [], env: {}, name: 'ember', transferList: [data.buffer],
      workerData: {
        connection: data, service, allowHttp: process.env.EMBER_ALLOW_INSECURE_HTTP === '1', apiUrl,
        redaction: {
          rules: [options.redact ?? process.env.EMBER_REDACT ?? ''].flat().join(),
          key: String(options.identityKey ?? process.env.EMBER_IDENTITY_KEY ?? ''),
          keyFile: options.identityKey == null ? process.env.EMBER_IDENTITY_KEY_FILE?.trim() : undefined,
        },
      },
    })
    return new Queue(worker, service)
  } catch {
    console.warn('[Ember] Cannot start the sensor worker; tracing disabled.')
  } finally {
    raw.fill(0)
  }
}

export class Queue {
  private closed = false
  private accepted = 0
  private dropped = 0
  private completed = 0
  private pending: string[] = []
  private bytes = 0
  private inFlight = 0
  private inFlightBytes = 0
  private timer?: NodeJS.Timeout
  private flushTarget = 0
  private readonly waiters = new Set<() => void>()

  constructor(private readonly worker: Worker, service: string) {
    worker.on('message', (accepted: number | 'registered' | { refused: string }) => {
      if (accepted === 'registered') {
        // On stderr, because a command's stdout may be its output.
        console.warn(`[Ember] Connected as "${service}".`)
        return
      }
      if (typeof accepted === 'object') {
        // The worker exits on its own; the queue then drops what it holds.
        console.warn(`[Ember] Cannot apply ${accepted.refused}; tracing disabled.`)
        return
      }
      this.accepted += accepted
      this.dropped += this.inFlight - accepted
      this.completed += this.inFlight
      this.bytes -= this.inFlightBytes
      this.inFlight = this.inFlightBytes = 0
      for (const notify of this.waiters) notify()
      this.schedule()
    })
    worker.on('error', () => console.warn('[Ember] Sensor worker failed; check the connection key and runtime.'))
    worker.on('exit', () => {
      this.closed = true
      clearTimeout(this.timer)
      this.dropped += this.inFlight + this.pending.length
      this.inFlight = this.pending.length = 0
      for (const notify of this.waiters) notify()
    })
    worker.unref()
  }

  stats() {
    return { accepted: this.accepted, dropped: this.dropped, queued: this.pending.length + this.inFlight }
  }

  enqueue(item: Span | HttpEvent) {
    if (this.closed || this.pending.length + this.inFlight >= 8192) {
      this.dropped++
      return
    }
    const json = JSON.stringify(item)
    const size = Buffer.byteLength(json)
    if (this.bytes + size > 4 << 20) {
      this.dropped++
      return
    }
    this.pending.push(json)
    this.bytes += size
    this.schedule()
  }

  // Keep only one message in flight. A slow or unreachable platform must not
  // move the bounded queue into an unbounded worker message channel.
  private schedule() {
    if (this.inFlight || !this.pending.length) return
    if (this.pending.length >= 256 || this.completed < this.flushTarget) {
      this.send()
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.send(), 500).unref()
    }
  }

  private send() {
    clearTimeout(this.timer)
    this.timer = undefined
    const batch = this.pending.splice(0, 256)
    this.inFlight = batch.length
    for (const item of batch) this.inFlightBytes += Buffer.byteLength(item)
    this.worker.postMessage(batch)
  }

  // Wait only for spans already enqueued, not later requests.
  async forceFlush() {
    const target = this.completed + this.pending.length + this.inFlight
    if (target === this.completed) return
    this.flushTarget = target
    const { promise, resolve } = Promise.withResolvers<void>()
    const notify = () => {
      if (this.completed >= target || (!this.inFlight && !this.pending.length)) resolve()
    }
    this.waiters.add(notify)
    const timeout = setTimeout(resolve, 4000)
    this.schedule()
    await promise
    clearTimeout(timeout)
    this.waiters.delete(notify)
  }

  async shutdown() {
    this.closed = true
    await this.forceFlush()
    await this.worker.terminate()
  }
}
