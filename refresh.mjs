import { chmodSync, copyFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import protobuf from 'protobufjs'

const runtime = resolve(process.argv[2])
const root = new protobuf.Root()
root.resolvePath = (_, target) => resolve(runtime, 'proto', target)
root.loadSync([
  'ember/v1/connection.proto', 'ember/v1/instance.proto', 'ember/v1/capture.proto',
  'opentelemetry/proto/collector/trace/v1/trace_service.proto',
]).resolveAll()
writeFileSync('src/worker/schema.json', JSON.stringify(root.toJSON()) + '\n')
// Local build artifacts can have executable bits that GitHub downloads lack.
for (const [asset, file] of [['edge_core.wasm', 'src/worker/edge_core.wasm'], ['ember_sql.wasm', 'src/sql.wasm']]) {
  copyFileSync(resolve(runtime, asset), file)
  chmodSync(file, 0o644)
}
