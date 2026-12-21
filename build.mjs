import { build } from 'esbuild-wasm'
import { copyFileSync, readFileSync, rmSync } from 'node:fs'
import pkg from './package.json' with { type: 'json' }

// Ship a regular worker file, with protobuf and the sealing core bundled in.
await build({
  entryPoints: ['src/worker/main.ts'], outfile: 'dist/worker.cjs', bundle: true, minify: true,
  platform: 'node', target: 'node22', format: 'cjs', loader: { '.wasm': 'binary' },
  define: { SDK_VERSION: JSON.stringify(pkg.version) },
})
copyFileSync('src/sql.wasm', 'dist/sql.wasm')
rmSync('dist/worker', { recursive: true, force: true })

// Framework bundlers and Vercel file tracing cannot rely on __dirname. Embed
// the same worker as static source; secrets and spans still use structured clone.
await build({
  entryPoints: ['src/framework.ts'], outfile: 'dist/framework.mjs', bundle: true,
  platform: 'node', target: 'node22', format: 'esm',
  plugins: [{
    name: 'embedded-assets',
    setup(builder) {
      builder.onLoad({ filter: /\/assets\.ts$/ }, () => ({
        contents: `export const worker = { program: ${JSON.stringify(readFileSync('dist/worker.cjs', 'utf8'))}, eval: true }
          export const sqlBytes = () => Buffer.from('${readFileSync('dist/sql.wasm').toString('base64')}', 'base64')`,
      }))
    },
  }],
})
