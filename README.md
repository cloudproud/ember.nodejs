# Ember for Node.js

Trace incoming HTTP requests, outbound calls and database operations in Node.js 22.3+ services. Express and Fastify need no middleware. No collector, native addon, tracing provider or npm runtime dependencies.

## Connect

1. Install the prebuilt package with read access to this private GitHub repository. The public npm registry is not used for Ember.

   ```sh
   mkdir -p vendor
   gh release download v0.2.0 --repo cloudproud/ember.nodejs --pattern cloudproud-ember-nodejs-0.2.0.tgz --dir vendor
   npm install ./vendor/cloudproud-ember-nodejs-0.2.0.tgz
   ```

   Keep the tarball in the private service repository if builders don't have GitHub access. Alternatively, `npm install github:cloudproud/ember.nodejs#v0.2.0` runs `prepare` on the build host. Neither method needs Rust or a runtime download.

2. Set `EMBER_SERVICE_NAME` to your Ember service node (for example `shop`). Set `EMBER_KEY` to the complete `emberkey1_…` connection key using your secret manager. The key supplies the edge API URL (default for new keys: `https://edge.lab.ember.cloudproud.io`) and enrollment credential. Use HTTPS and restart after rotating the key. Never commit it, log it or pass it on the command line.

3. Preload Ember before the service starts. This works with ES modules and CommonJS:

   ```sh
   node --import @cloudproud/ember-nodejs/register server.js
   ```

   Or put `import '@cloudproud/ember-nodejs/register'` or `require('@cloudproud/ember-nodejs/register')` first in your entry point. If your code loads the environment itself, call `register()` from `@cloudproud/ember-nodejs` after loading it and before creating the server. Repeated registration is safe. Without a key the SDK stays inactive.

4. Send a request to a matched route and check the service instance and trace in Ember. `getStats()` reports `{ accepted, dropped, queued }` span counts for this runtime, or `undefined` if not started. Accepted means committed by Ember, not necessarily analyzed.

## Routes

Ember needs a **static route template** for trace analysis. Express supplies `req.route.path` (relative to a mounted router); Fastify 5 supplies `request.routeOptions.url`. The SDK never substitutes a raw URL. For plain `node:http`, other routers, or to include a static mount prefix, call `setRoute` inside the matched handler:

```js
import { setRoute } from '@cloudproud/ember-nodejs'

function getOrder(req, res) {
  setRoute('/orders/:id')
  res.end('ok')
}
```

Only the first valid template is used. Use a slash followed by up to 127 letters, digits or `_./{}:*$[]-`. Requests without a template can produce spans but do not become trace observations. Do not pass client input, IDs or query strings as labels.

## What gets sent

- HTTP/1 requests served by Node HTTP or HTTPS: method, route template when available, response status and timing. Valid incoming W3C version 00 `traceparent` IDs are preserved. No request or response bodies, raw URLs, cookies, authorization values, stack traces or exception messages. This is span tracing, not Ember's separate HTTP event sensor.
- `fetch` (Undici) and Node HTTP/HTTPS calls under a request: peer, method, status and timing. Ember does not change outgoing headers.
- Supported service-installed drivers: `pg` 8, `mysql2` 3, `mongodb` 7 and `ioredis` 5. The SDK hooks driver methods, including pooled connections, and records the database system, recognized operation, outcome, timing and available peer metadata. Bundled or private driver copies may be missed. ORMs are covered only through an instrumented driver. The Ember SQL parser normalizes PostgreSQL and MySQL statements up to 8 KiB locally. No bound parameters, results, MongoDB documents or Redis arguments are collected.

For unsupported clients, wrap an async call with `traceClient({ db: 'postgresql', operation: 'SELECT' }, () => loadOrder(id))` or `traceClient({ rpc: 'grpc' }, () => loadOrder(id))`. Use only static selectors. A manual database span suppresses nested automatic database spans.

## Delivery

A worker registers with `/v1/instances`, uses Ember's WebAssembly core to redact and seal spans locally, and sends signed batches to `/v1/capture`. Route templates, service names, methods and database/RPC selectors are readable. Peer addresses and normalized SQL templates are hashed in the redacted data. No plaintext fallback. Node may print an experimental WASI warning.

Requests never wait for the platform. The in-memory queue holds at most 4 MiB or 8192 spans including in-flight work. Full queues drop new spans. Transient retries reuse sealed bytes and the idempotency key. A natural Node exit triggers a bounded flush. On graceful shutdown, stop serving, then `await flush()` from the package to wait up to four seconds for queued spans. Forced termination can lose spans. The SDK does not install signal handlers.

## Development

Run `npm ci --ignore-scripts` and `make test package` with Node.js 22.3+ and Make. Tests use real Node services, drivers and an isolated local receiver with disposable keys. `make package` produces a self-contained npm tarball. Keep the ordinary package external to service bundlers so Node can load its worker and WASM files.

Framework adapters such as `cloudproud/ember.nextjs` use the ESM `@cloudproud/ember-nodejs/framework` entry point instead of the preload. It embeds the same worker and SQL parser for bundlers. The adapter owns incoming requests and framework hooks; this SDK owns async context, client tracing, drivers, queuing and delivery. Use one registration path per process.

### Runtime and releases

`make core` refreshes the checked-in worker WASM, SQL WASM and protobuf schema from the pinned public `cloudproud/ember.runtime` release. `make check-runtime` does the same and fails if the generated files differ. To upgrade:

```sh
make runtime-update VERSION=vX.Y.Z
make core
make test package
```

Review and commit `runtime.version`, `runtime.sha256` and the generated inputs together. Set `RUNTIME_SOURCE` to an absolute release directory for local builds. No private Ember source checkout is required.

Pull requests test Node.js 24. Main and `v*` releases test 22 and 24. Bump `package.json` and the lockfile together, then tag the corresponding SDK version, independent of the runtime version. The release workflow attaches the tested `.tgz` to the private GitHub release. Release Node before updating the Next.js adapter's SDK pin.
