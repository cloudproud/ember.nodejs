import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Standalone services can load files lazily; framework bundles inline them instead.
export const worker = { program: join(__dirname, 'worker.cjs'), eval: false }
export const sqlBytes = () => readFileSync(join(__dirname, 'sql.wasm'))
