import { build } from 'esbuild-wasm'
import { copyFileSync, rmSync } from 'node:fs'
import pkg from './package.json' with { type: 'json' }

// Ship a regular worker file, with protobuf and the sealing core bundled in.
await build({
  entryPoints: ['src/worker/main.ts'], outfile: 'dist/worker.cjs', bundle: true, minify: true,
  platform: 'node', target: 'node22', format: 'cjs', loader: { '.wasm': 'binary' },
  define: { SDK_VERSION: JSON.stringify(pkg.version) },
})
copyFileSync('src/sql.wasm', 'dist/sql.wasm')
rmSync('dist/worker', { recursive: true, force: true })
