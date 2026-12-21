import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type * as WasiModule from 'node:wasi'

interface Parser extends WebAssembly.Exports {
  memory: WebAssembly.Memory
  buffer(): number
  normalize(length: number, mysql: number): number
}

const limit = 8192
let parser: Parser | undefined

function open() {
  const { WASI } = require('node:wasi') as typeof WasiModule
  const wasi = new WASI({ version: 'preview1', returnOnExit: true })
  const module = new WebAssembly.Module(readFileSync(join(__dirname, 'sql.wasm')))
  const instance = new WebAssembly.Instance(module, { wasi_snapshot_preview1: wasi.wasiImport })
  wasi.initialize(instance)
  return instance.exports as Parser
}

// Do not queue raw SQL, even while enrollment is down. Never parse a truncated
// prefix: cutting inside a string or comment can change the statement's meaning.
export function normalize(sql: string, mysql: boolean) {
  if (typeof sql !== 'string' || sql.length > limit || Buffer.byteLength(sql) > limit) return
  try {
    const guest = parser ??= open()
    const ptr = guest.buffer()
    const length = Buffer.from(guest.memory.buffer, ptr, limit).write(sql)
    let size = 0
    try {
      size = guest.normalize(length, Number(mysql))
      if (!size) return
      const result = Buffer.from(guest.memory.buffer, ptr, size)
      const split = result.indexOf(0)
      return { verb: result.toString('utf8', 0, split), template: result.toString('utf8', split + 1) }
    } finally {
      new Uint8Array(guest.memory.buffer, ptr, Math.max(length, size)).fill(0)
    }
  } catch {
    // A trapped parser must not fail the query or be reused.
    parser = undefined
  }
}
