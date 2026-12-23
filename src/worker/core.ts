import { WASI } from 'node:wasi'
import { gzipSync } from 'node:zlib'
import bytes from './edge_core.wasm'
import { sealedBatch } from './wire.js'

interface CoreExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory
  ember_alloc(size: number): number
  ember_service_new(ptr: number, size: number): number
  ember_service_redact(handle: number, ptr: number, size: number): number
  ember_service_seal(handle: number, ptr: number, size: number): bigint
  ember_bytes_free(ptr: number, size: number): void
}

// Compile once per worker. A registration always gets fresh memory and keys.
const compiled = new WebAssembly.Module(bytes)

/** The core did not take the redaction settings, so nothing may be sealed. */
export class RedactionRefused extends Error {}

export class Producer {
  private readonly core: CoreExports
  private readonly handle: number

  constructor(registration: Uint8Array, redaction?: Uint8Array) {
    const wasi = new WASI({ version: 'preview1', returnOnExit: true })
    const instance = new WebAssembly.Instance(compiled, { wasi_snapshot_preview1: wasi.wasiImport })
    this.core = instance.exports as CoreExports
    try {
      wasi.initialize(instance)
      this.handle = this.core.ember_service_new(this.input(registration), registration.length)
      if (!this.handle) throw new Error('Unprovisioned registration')
      if (redaction) this.redact(redaction)
    } catch (error) {
      this.close()
      throw error
    }
  }

  // The next guest call consumes and zeroes this allocation. Always get a new
  // memory view after calling into Rust: WebAssembly.Memory.grow detaches it.
  private input(raw: Uint8Array) {
    const ptr = this.core.ember_alloc(raw.length)
    if (!ptr) throw new Error('WASM allocation failed')
    new Uint8Array(this.core.memory.buffer, ptr, raw.length).set(raw)
    return ptr
  }

  private redact(settings: Uint8Array) {
    let taken = 0
    try {
      taken = this.core.ember_service_redact(this.handle, this.input(settings), settings.length)
    } catch {
      // A trap, or a core without the export.
    }
    if (!taken) throw new RedactionRefused()
  }

  seal(raw: Uint8Array) {
    const result = this.core.ember_service_seal(this.handle, this.input(raw), raw.length)
    if (!result) return
    const ptr = Number(result & 0xffffffffn)
    const size = Number(result >> 32n)
    try {
      const sealed = new Uint8Array(this.core.memory.buffer, ptr, size)
      const count = sealedBatch(sealed)
      if (count) return { count, body: gzipSync(sealed, { level: 1 }) }
    } finally {
      this.core.ember_bytes_free(ptr, size)
    }
  }

  close() {
    new Uint8Array(this.core.memory.buffer).fill(0)
  }
}
