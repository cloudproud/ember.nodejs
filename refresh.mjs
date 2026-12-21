import { copyFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import protobuf from 'protobufjs'

const ember = resolve(process.argv[2])
const root = new protobuf.Root()
root.resolvePath = (_, target) => resolve(ember, 'proto', target)
root.loadSync([
  'ember/v1/connection.proto', 'ember/v1/instance.proto', 'ember/v1/capture.proto',
  'opentelemetry/proto/collector/trace/v1/trace_service.proto',
]).resolveAll()
writeFileSync('src/worker/schema.json', JSON.stringify(root.toJSON()) + '\n')
copyFileSync(resolve(ember, 'edge/sdk/go/edge_core.wasm'), 'src/worker/edge_core.wasm')
