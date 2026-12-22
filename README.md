# Ember for Node.js

Trace incoming HTTP requests, outbound calls and database operations in Node.js 22.3+ services. Express and Fastify need no middleware. No collector, native addon, tracing provider or npm runtime dependencies.

## Connect

1. Install with GitHub access to this private repository:

   ```sh
   npm install github:cloudproud/ember.nodejs#v0.1.0
   ```

2. Set `EMBER_SERVICE_NAME` to your Ember service node (for example `shop`). Set `EMBER_KEY` to the complete `emberkey1_…` connection key using your secret manager. The key supplies the platform URL and enrollment credential. Use HTTPS and restart after rotating the key. Never commit it, log it or pass it on the command line. To use a different edge API than the key's platform URL, set `EMBER_API_URL` to its absolute `https` URL (e.g. `https://edge.lab.ember.cloudproud.io`) or pass `register({ apiUrl })`; the option beats the variable, empty uses the key's URL, and an invalid URL leaves the sensor inactive.

3. Preload Ember before the service starts. This works with ES modules and CommonJS:

   ```sh
   node --import @cloudproud/ember-nodejs/register server.js
   ```

   Or put `import '@cloudproud/ember-nodejs/register'` or `require('@cloudproud/ember-nodejs/register')` first in your entry point. If your code loads the environment itself, call `register()` from `@cloudproud/ember-nodejs` after loading it and before creating the server. Repeated registration is safe. Without a key the SDK stays inactive.

4. Send a request to a matched route and check the service instance and trace in Ember. `getStats()` reports `{ accepted, dropped, queued }` span counts for this runtime, or `undefined` if not started. Accepted means committed by Ember, not necessarily analyzed.

## Routes

Ember needs a **static route template** for trace analysis. The SDK reads the full template from Express 4 and 5, including mounted routers and applications (`/tenants/:tenant/orders/:id`), and from Fastify 5. A handler mounted with a path (`app.use('/graphql', handler)`) that answers is its own route. Parameter constraints such as `:id(\d+)` are left out, characters outside the alphabet below become `_`, and an array of paths is labeled by its first. The SDK never substitutes a raw URL. For plain `node:http`, other routers or regular expression paths, call `setRoute` inside the matched handler:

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
- `fetch` (Undici) and Node HTTP/HTTPS calls under a request: peer, method, status and timing. Work that starts within five seconds after the response still belongs to its request. Ember does not change outgoing headers.
- Supported service-installed drivers: `pg` 8, `mysql2` 3, `mongodb` 7 and `ioredis` 5. The SDK hooks driver methods, including pooled connections, and records the database system, recognized operation, outcome, timing and available peer metadata, including unix sockets. A failed `pg` or pooled `mysql2` connection attempt is a failed database span. Bundled or private driver copies may be missed. ORMs are covered only through an instrumented driver. The Ember SQL parser normalizes PostgreSQL and MySQL statements up to 8 KiB locally. No bound parameters, results, MongoDB documents or Redis arguments are collected.

For unsupported clients, wrap an async call with `traceClient({ db: 'postgresql', operation: 'SELECT' }, () => loadOrder(id))` or `traceClient({ rpc: 'grpc' }, () => loadOrder(id))`, and a queue publish with `traceClient({ queue: 'kafka' }, () => publish(order))`. Use only static selectors. A manual database span suppresses nested automatic database spans.

## Delivery

A worker registers with `/v1/instances`, uses Ember's WebAssembly core to redact and seal spans locally, and sends signed batches to `/v1/capture`. Route templates, service names, methods and database/RPC selectors are readable. Peer addresses and normalized SQL templates are hashed in the redacted data. No plaintext fallback. Node may print an experimental WASI warning.

Requests never wait for the platform. The in-memory queue holds at most 4 MiB or 8192 spans including in-flight work. Full queues drop new spans. Transient retries reuse sealed bytes and the idempotency key. A natural Node exit triggers a bounded flush. On graceful shutdown, stop serving, then `await flush()` from the package to wait up to four seconds for queued spans. Forced termination can lose spans. The SDK does not install signal handlers.

## Development

Run `npm ci` and `make test`. Tests use real Node services, drivers and an isolated local receiver with disposable keys. Git installation runs `prepare`; builders without repository access can install a tarball produced with `npm pack` in an authenticated checkout. Keep the package external to service bundlers so Node can load its worker and WASM files.

The producer, SQL parser and driver adapters are based on `cloudproud/ember.nextjs` at `4a3a65c`. To refresh the checked-in WASM and protobuf inputs, use `make core EMBER_DIR=/path/to/ember-v1` with a matching Ember checkout and the Rust `wasm32-wasip1` target. Ordinary installs don't need Rust.
