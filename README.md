# Ember for Node.js

Trace incoming HTTP requests, outbound calls and database operations in Node.js 22.3+ services. Express and Fastify need no middleware. No collector, native addon, tracing provider or npm runtime dependencies.

## Connect

1. Install from this repository. You need Git, but no GitHub account:

   ```sh
   npm install @cloudproud/ember.nodejs
   ```

2. Set `EMBER_SERVICE_NAME` to your Ember service node (for example `shop`). Set `EMBER_KEY` to the complete `emberkey1_…` connection key using your secret manager. The key supplies the platform URL and enrollment credential. Use HTTPS and restart after rotating the key. Never commit it, log it or pass it on the command line. To use a different edge API than the key's platform URL, set `EMBER_API_URL` to its absolute `https` URL (e.g. `https://edge.lab.ember.cloudproud.io`) or pass `register({ apiUrl })`; the option beats the variable, empty uses the key's URL, and an invalid URL leaves the sensor inactive.

3. Preload Ember before the service starts. This works with ES modules and CommonJS:

   ```sh
   node --import @cloudproud/ember.nodejs/register server.js
   ```

   Or put `import '@cloudproud/ember.nodejs/register'` or `require('@cloudproud/ember.nodejs/register')` first in your entry point. If your code loads the environment itself, call `register()` from `@cloudproud/ember.nodejs` after loading it and before creating the server. Repeated registration is safe. Without a key the SDK logs that and stays inactive.

4. Send a request to a matched route and check the service instance and trace in Ember. `getStats()` reports `{ accepted, dropped, queued }` counts of spans and HTTP events for this runtime, or `undefined` if not started. The log (stderr) has `[Ember] Connected as "shop".` once the platform accepted the instance. Accepted means committed by Ember, not necessarily analyzed.

## Upgrading

### From 0.10.0

Ember now also knows **a role, a company or a relative that is in a table of its own**. Give the SDK the database `id` used in those lookups. See [Who may do what](#who-may-do-what).

- **What is new in what leaves your process:** a keyed hash of each number above 0 and each key together with the person's ID, and what a lookup by that ID asked for that found nothing. No value leaves.
- **What it needs:** a platform with runtime 0.11.0 or later, so upgrade the SDK after the platform. An older platform refuses what this version sends.

### From 0.9.0

The SDK now also reads **which records your database gives and changes for whoever is signed in**, so Ember can find a request in which somebody gets a record that isn't theirs. See [Who may do what](#who-may-do-what) for what it reads and what leaves your process.

- **What it needs:** a user on the request, as Passport, NestJS guards and `@fastify/jwt` leave it there, or a call to `setPerson`; HTTP events on; and a platform with runtime 0.10.0 or later, so upgrade the SDK after the platform. An older platform refuses what this version sends.
- **It starts by itself** when there is such a user. Their ID then also goes along as the user of the request: Ember reads a keyed hash of it, and it is in the encrypted evidence.
- **To switch it off,** set `EMBER_ACCESS=0` or call `register({ access: false })` before you upgrade.
- Statements that run through `prepare()` of `mysql2` now have a database span too, as other statements do.

### From 0.7.0

Each HTTP event now also says **the path of a request that no route matched**, what the client's software shows of itself (its user agent and the order of its header names) and how long the request took. Ember uses these to notice a scan of paths that don't exist and a client that changes its address. The platform has to support them, so upgrade the SDK after the platform. If a mistyped address in your service can hold personal data or a secret, set `EMBER_UNMATCHED_PATHS=0` before you upgrade. See [The client's software](#the-clients-software) for the other opt-out.

### From 0.6.0

The SDK now sends the address each request comes from, on its span and its HTTP event. Ember reads only a keyed hash of it. Before you upgrade, set `EMBER_TRUSTED_PROXIES` if a load balancer or CDN is in front of the service, or `EMBER_CLIENT_ADDRESS=0` to keep sending no address. See [Client addresses](#client-addresses).

### From 0.5.0

HTTP events are on by default: each answered request on a known route, and each 404 or 405, sends [one event](#http-events) beside its span. Events now also hold the names and types of path and query parameters and the declared format and size of the body, never their values. Expect about one more item per request in `getStats()` and in the queue. To keep the old behavior, set `EMBER_HTTP_EVENTS=0` or call `register({ http: false })`. `EMBER_HTTP_EVENTS=1` is no longer needed. Tracing, routes and the connection key are unchanged.

### From 0.2.0

Up to 0.2.0 this package was `@cloudproud/ember-nodejs`, installed from GitHub. Uninstall it, install `@cloudproud/ember.nodejs` and change the name in your imports and `--import` flag.

## Routes

Ember needs a **static route template** for trace analysis. The SDK reads the full template from Express 4 and 5, including mounted routers and applications (`/tenants/:tenant/orders/:id`), and from Fastify 5. A handler mounted with a path (`app.use('/graphql', handler)`) that answers is its own route. Parameter constraints such as `:id(\d+)` are left out, characters outside the alphabet below become `_`, and an array of paths is labeled by its first. The SDK never substitutes a raw URL. For plain `node:http`, other routers or regular expression paths, call `setRoute` inside the matched handler:

```js
import { setRoute } from '@cloudproud/ember.nodejs'

function getOrder(req, res) {
  setRoute('/orders/:id')
  res.end('ok')
}
```

Only the first valid template is used. Use a slash followed by up to 127 letters, digits or `_./{}:*$[]-`. Requests without a template can produce spans but do not become trace observations. Do not pass client input, IDs or query strings as labels.

## What gets sent

- HTTP/1 requests served by Node HTTP or HTTPS: method, route template when available, response status, timing, the [address](#client-addresses) they came from and [the client's software](#the-clients-software). Valid incoming W3C version 00 `traceparent` IDs are preserved. No request or response bodies, query strings, cookies, authorization values, stack traces or exception messages. Response sizes, and names and types of parameters, are sent only with the HTTP events below.
- `fetch` (Undici) and Node HTTP/HTTPS calls under a request: peer, method, status and timing. Work that starts within five seconds after the response still belongs to its request. Ember does not change outgoing headers.
- Supported service-installed drivers: `pg` 8, `mysql2` 3, `mongodb` 7 and `ioredis` 5. The SDK hooks driver methods, including pooled connections, and records the database system, recognized operation, outcome, timing and available peer metadata, including unix sockets. A failed `pg` or pooled `mysql2` connection attempt is a failed database span. Bundled or private driver copies may be missed. ORMs are covered only through an instrumented driver. The Ember SQL parser normalizes PostgreSQL and MySQL statements up to 8 KiB locally. Bound parameters and results are read only to see [who may do what](#who-may-do-what), and no value of them is sent. MongoDB documents and Redis arguments are not read.

Use static selectors for RPC and queue calls, such as `traceClient({ rpc: 'grpc' }, () => loadOrder(id))` and `traceClient({ queue: 'kafka' }, () => publish(order))`.

For `pg` and `mysql2`, use the automatic spans. In an investigation, look for `db.query.template` and the available database and peer attributes. When the driver supplies a count, `db.response.returned_rows` tells you how many rows a SELECT returned and `db.response.affected_rows` how many rows a write affected. No contents of a row are sent. To remove templates or counts before sealing, set `EMBER_REDACT=span.db.query.template,span.db.response.*`.

If you already wrap a call in `traceClient`, the first SQL query with the same system and operation adds its details to the wrapper. Other SQL queries get separate spans. For a driver the SDK can't observe, pass the parameterized statement as `sql` and bind values only in your driver call:

```js
import { traceClient } from '@cloudproud/ember.nodejs'

export function loadOrder(client, id) {
  const sql = 'SELECT status FROM orders WHERE id = $1'
  return traceClient({ db: 'postgresql', operation: 'SELECT', sql }, () => client.query(sql, [id]))
}
```

Use `postgresql`, `mysql` or `mariadb` and a static operation matching the SQL command. Without a driver hook or `sql`, the span has only the selectors, timing and outcome. The SDK sends a normalized template, never the original statement as a fallback. Identifiers remain in the template, so keep secrets out of table and column names.

### HTTP events

The SDK sends one HTTP event per answered request beside its span, so Ember can also learn what requests look like, response sizes, statuses and unmatched requests. To send only spans, set `EMBER_HTTP_EVENTS=0` or call `register({ http: false })`; the option wins. Unset, empty, `1` and `true` leave events on, any other value turns them off. An event adds exactly this:

- a generated event ID, the start time and duration, and the trace and span ID of the request's span;
- the method with the route template the span reports, and whether the request was unmatched. A 405, or a 404 without a route, is unmatched; without a route the [path](#paths-without-a-route) is sent;
- the address the request came from, unless you [turn that off](#client-addresses);
- [what the client's software shows of itself](#the-clients-software);
- with somebody signed in, on a matched route: their ID and [what the database gave and changed for them](#who-may-do-what);
- the response status and the number of body bytes the service sent, after its own compression;
- on a matched route, the names of its path parameters and of the query parameters, each with a type in place of its value: `empty`, `boolean`, `number`, `uuid`, `string`, or `list` for a wildcard;
- on a matched route, the request body's format (JSON, form, multipart or other) and size as its headers declare them. The body is not read.

Clients choose query names, so a name that does not look like a field name, such as an email address or a long number, is sent as `{other}`. At most 64 query parameters and 8 KiB of the query are described. Path parameters are left out when the template does not line up with the path, as with optional segments.

Events follow Ember's operation standard 1.0 with structural capture: an operation is the method and the route template, or the path when no route matched, and no value of a query, path parameter or body is sent. The ID of whoever is signed in is the only value that comes on top of that.

An event never holds a query string, the value of a path or query parameter, a cookie, a request or response body or a request ID. It names a user only as [described below](#who-may-do-what). Of the headers it holds the user agent and the names, not the other values. Requests aborted before a response, and requests without a known route that end in another status than 404 or 405, send no event. With plain `node:http` or another router, call [`setRoute`](#routes) to get events for matched requests.

In a Next.js application use only [`@cloudproud/ember.nextjs`](https://github.com/cloudproud/ember.nextjs). Where both are loaded in one process, this SDK leaves incoming requests to it, so each is captured once. If [ember-envoy](https://github.com/cloudproud/ember.envoy) captures the same service, turn HTTP events off in one of the two.

### Paths without a route

A request that no route matches is named by its path, because a scan shows only in the paths it tries: `/.env`, `/backup.zip`, `/wp-admin`. It is the path the client asked for, decoded, without the query and at most 1024 bytes. **Ember stores it in readable form**, with parts that look like identifiers replaced, and never learns it as normal. No redaction rule applies to it.

If a mistyped address in your service can hold personal data or a secret, set `EMBER_UNMATCHED_PATHS=0` or call `register({ unmatchedPaths: false })`; the option wins. These requests are then all sent as `/{unmatched}`, and such a scan stays unseen. Unset, empty, `1` and `true` send the path, any other value doesn't.

## Client addresses

On by default. Ember notices a caller that asks far too much of your service, such as a scan or password guessing, by the address its requests come from. The SDK sends that address as `client.address` on the request's span and with its HTTP event.

- **What Ember can read:** a hash of the address under your tenant's key, equal for equal addresses, and on the span also its length and shape, such as `9.9.9.9`. The address itself leaves your process only inside the encrypted evidence, which people with the right permission can reveal for a recorded investigation. There are few enough IPv4 addresses to try them all with the tenant's key, so set an [identity key](#redact-values) if Ember must not be able to find the address: hash and evidence then hold only your HMAC of it.
- **Which address:** the other end of the connection. Anyone can write `X-Forwarded-For`, so the SDK ignores it unless the connection comes from a proxy you trust. Behind a load balancer or CDN, name their networks, or all requests seem to come from the proxy:

  ```sh
  EMBER_TRUSTED_PROXIES="10.0.0.0/8, fd00::/8"
  ```

  The SDK then reads `Forwarded`, else `X-Forwarded-For`, from the nearest hop back to the first address outside these networks. A hop that is no address ends the search at the last one read. Name only proxies that set or append to these headers themselves.
- **No address** is sent when there is none to trust: on a unix socket, and on Vercel and AWS Lambda, whose functions see only a launcher on their own machine. There the SDK never sends the launcher's address, and forwarding headers count only if you name the launcher's address as a trusted proxy.

| `register` option | Environment | |
|---|---|---|
| `trustedProxies` | `EMBER_TRUSTED_PROXIES` | Networks or single addresses, separated by commas, or an array of them. None by default. With an invalid one the SDK logs that and stays inactive. |
| `clientAddress` | `EMBER_CLIENT_ADDRESS` | `false`, or any value but empty, `1` and `true`, sends no address at all. |

An option beats its variable: `register({ trustedProxies: ['10.0.0.0/8'] })`. A redaction rule `span.client.address` hides the address on spans only, so use the opt-out to send none.

## The client's software

On by default. A scanner can change its address with every request, but often keeps its software. The SDK sends what that shows of itself as separate pairs, in the HTTP event and on the request's span, also when events are off. It describes software, not a person: many people share one browser.

| Pair | On the span | |
|---|---|---|
| `http.user_agent` | `user_agent.original` | The `User-Agent` header. |
| `http.headers` | `ember.fingerprint.http.headers` | The names of the request's headers in the order received, never their values. Left out are names that differ between requests of one client, such as `cookie` and `referer`, and those that proxies add, such as `x-…`. |
| `tls.ja4` | `ember.fingerprint.tls.ja4` | The [JA4](https://github.com/FoxIO-LLC/ja4) digest of the client's TLS handshake, when a proxy in front of the service sends one. |

- **What Ember can read:** a hash of each value under your tenant's key, and on the span also its length and shape. The value itself leaves your process only inside the encrypted evidence.
- **JA4:** Node.js doesn't show the handshake. Name the header in which your proxy sends the digest with `EMBER_JA4_HEADER` or `register({ ja4Header })`; there is none by default. The SDK reads it only from a [trusted proxy](#client-addresses), and the proxy must overwrite what a client sends under that name.
- **Vercel and AWS Lambda:** `http.headers` is not sent. Vercel gives a function the headers in another order each time, and Lambda gets them as a JSON object. Vercel sends the JA4 digest as `x-vercel-ja4-digest`; it counts only if you also name the launcher's address as a trusted proxy.
- **Your own:** add or replace a pair of the current request with a value that names software, never a user:

  ```js
  import { setFingerprint } from '@cloudproud/ember.nodejs'

  setFingerprint('app.version', version)
  ```

  A key is 1 to 64 lowercase letters, digits or `._-`, a value at most 1024 bytes. Anything else is ignored. The last value of a key wins, and a request holds at most 32 pairs. Set it before the response is complete.

To send none of this, redact it. The first rule is for events, the other two are for spans:

```sh
EMBER_REDACT="fingerprint, span.user_agent.original, span.ember.fingerprint.*"
```

## Who may do what

Ember finds requests in which somebody reads or changes a record that is not theirs to touch. For that the SDK compares two things below your own checks: which records your code looked for, got or changed in a request, and who asked. On by default.

```js
import { claim, recordStatement, setPerson } from '@cloudproud/ember.nodejs'

setPerson(row)                               // the signed-in user's row, as your database returned it
claim('update-order', allowed, 'orders')     // optional: what your own check said, about which table
```

**Who asked.** Often you don't have to say it. When your code never calls `setPerson`, the SDK looks at `req.user`, where Passport and NestJS guards leave the user, or Fastify's `request.user`, where `@fastify/jwt` does. It looks once, when the answer is finished. Call `setPerson` when your user is somewhere else, or when that object says too little. A token with only a `sub` tells Ember who it is, but not which role or organization they have:

```js
app.use(async (req, res, next) => {
  const { rows } = await pool.query('SELECT id, role, organisation_id FROM users WHERE id = $1', [req.auth.sub])
  setPerson(rows[0])
  next()
})
```

**For roles, companies or relatives in other tables**, pass the database ID as `id`, for example `setPerson({ id: user.userId, role: user.role })`. Use the positive integer or key (such as a UUID) your queries use. A login claim such as `sub` can identify the principal but doesn't stand in for the database column. What your code looks up by `id` counts in later requests too. From 0.11.1 the SDK keeps `id` even when it comes last in a wide row.

The last call wins, and `setPerson(null)` forgets. The SDK takes the plain values an object holds itself: text, numbers and booleans. It never runs a getter or a method. Of a Sequelize model it takes `dataValues`, of a Mongoose document `_doc`. The ID is the first of `id`, `_id`, `sub`, `userId`, `user_id` and `uid` that is a number or text. An `ObjectId` is neither, so pass `setPerson({ id: String(user._id), role: user.role })`. Without an ID nothing is sent.

**What the SDK reads:** the SQL text, the values you bind, how many rows a statement gave or changed, and the first 12 rows, as `pg` and `mysql2` hand them to your code. ORMs on top of these, such as Drizzle, Sequelize and Prisma with a driver adapter, need nothing more. It never runs a query, fetches a row or reads a stream of its own. Only `SELECT`, `INSERT`, `REPLACE`, `UPDATE`, `DELETE` and `WITH` count. At most 64 statements and 64 KiB count per request; of the statements at most 48 are reads, so that later changes still fit. Longer texts, dates, amounts in decimals, binary data and JSON are only noted as being there.

**What stays in your process:** every value of a record and every value you bind. They go to the SDK's worker thread, where Ember's core makes names, forms and hashes of them and throws them away. The encrypted evidence does not have them either. Nothing is kept after the response is finished.

**What leaves your process:** names of tables and columns, how many records, what a lookup by the person's ID asked for that found nothing, the form of a value (such as a number, a word or a UUID), which columns match which columns of the person, and keyed hashes of record IDs, of short words such as `draft`, of numbers from -9 to 9 and of the person's own columns, which are the same for everybody. Every number above 0 and every key also gives a keyed hash together with the person's ID. By it Ember sees that this person meets the same thing again, such as the company they work for; for another person that thing has another hash. The names of your claims are readable. One value goes further, **the ID of the person**: it is the user of the request in Ember, which reads a keyed hash of it, and it is in the encrypted evidence. Set an [identity key](#redact-values) and both hold only your HMAC of it. The hashes of columns are then made of your HMAC of the value too.

| `register` option | Environment | |
|---|---|---|
| `access` | `EMBER_ACCESS` | `false`, or any value but empty, `1` and `true`, switches all of this off, the ID of the person included. |
| `frameworkTables` | `EMBER_FRAMEWORK_TABLES` | Tables your framework keeps for itself, separated by commas, or an array of them. Statements about them are left out. `session` and `sessions` by default; your list replaces these. Names must match exactly, without regard to case. |

An option beats its variable. To leave out a column, add `access.TABLE.COLUMN` to your [redaction rules](#redact-values), or `access.who.COLUMN` for a column of the person. Of a record Ember then only sees whether there is a value, of a lookup only that it asked for one, and the person's column is left out. The person's own record needs its own rule: `access.users.email` doesn't reach it. A column of a joined table is shown as `TABLE_COLUMN`, but a rule names it by its own table. Columns with a secret name, such as `password` or `api_key`, are left out without a rule.

```sh
EMBER_REDACT="access.patients.diagnosis, access.who.email"
```

**Another database driver.** For a driver the SDK doesn't see, such as `better-sqlite3`, `postgres` or `node:sqlite`, tell it what ran:

```js
const rows = db.prepare('SELECT * FROM orders WHERE id = ?').all(id)
recordStatement('SELECT * FROM orders WHERE id = ?', { values: [id], rows })
```

`values` is an array for `?` and `$1`, or an object for `:name`. `count` is how many rows were returned or changed, by default the number of `rows`. Leave `rows` out when two columns have the same name: an object holds only one of them, and nothing says which. Set `mysql: true` for the dialect of MySQL and MariaDB.

Not observed are:

- MongoDB and Redis, Prisma's own engine without a driver adapter, `pg.native`, and drivers you don't report yourself;
- the rows of streams and cursors, `nestTables` of `mysql2`, and rows as objects with two columns of the same name, as a join with `SELECT *` gives: an object holds only the last of them. Rows as arrays hold both, so joins of Drizzle and of Prisma's driver adapters are read. The statement itself counts;
- what a `UNION` gives beyond how many rows, and what comes from an expression or a query among the tables;
- which records a statement that starts with `WITH` gives. It is read only to find secret and redacted columns under another name;
- procedures, triggers and what your service reads from a cache;
- which records `WHERE id = ANY($1)` names, unless the statement returns them;
- jobs, requests without a known route, and everything when [HTTP events](#http-events) are off.

## Redact values

The SDK can replace values with `[redacted]` in your process, before anything is hashed or sealed. Attribute names stay.

| `register` option | Environment | |
|---|---|---|
| `redact` | `EMBER_REDACT` | Rules separated by commas or whitespace, or an array of them: at most 128 rules of 256 bytes. |
| `identityKey` | `EMBER_IDENTITY_KEY` or `EMBER_IDENTITY_KEY_FILE` | Your secret HMAC key of 32 to 1024 bytes, without surrounding whitespace. Set only one of the variables. |

An option beats its environment variables. Your code can call `register({ redact: ['span.db.*'] })` instead of preloading the package.

```sh
EMBER_REDACT="span.db.*, !span.db.connection.id, span.server.address"
```

- A rule is `span.` and an attribute name, `fingerprint.` and the key of a pair in an event, or `access.` with a [table and column](#who-may-do-what), without regard to case. `*` matches any characters, `!` keeps what it matches, and the last matching rule wins.
- The attributes worth a rule are `span.db.query.template`, `span.db.namespace`, `span.db.connection.id`, `span.server.address` and `span.server.port`. Redacted addresses and database names look the same to Ember, so it can no longer tell those peers apart. Routes, paths without a route, methods, job names, database and RPC selectors, statuses and sizes always stay readable, also in HTTP events.
- Attributes whose names mark them as secret, such as `app.password`, `app.private_key` or `app.token`, are redacted without any rule, and so is everything nested in them. The names contain `pass`, `pwd`, `secret`, `token`, `apikey`, `api_key`, `api-key`, `authorization`, `cookie`, `session`, `credential`, `signature`, `jwt`, `csrf`, `xsrf`, `cvv`, `x-auth` or `x_auth`, or `private`, `access`, `signing` or `encryption` followed by `key`, `_key` or `-key`, or have `otp`, `totp`, `cvc` or `sig` as a word. Keep one with `!span.app.password`.
- Inside other values, URL passwords, `NAME=VALUE` pairs with such a name and secret fields of JSON are redacted: `postgres://app:[redacted]@db.internal/shop`. A secret in free text or a URL path without its name before it is not found.
- A generic name such as `value` says nothing about its content, so it stays readable. Name it by its path: `span.app.value`, or `span.app.config.value` and `span.app.items[].value` inside maps and arrays.
- SQL literals, comments and bound parameters never leave the process, so `PASSWORD '…'` and `IDENTIFIED BY '…'` need no rule. Identifiers and unquoted words stay in the template: remove it with `span.db.query.template` if yours hold secrets.
- You can share one `EMBER_REDACT` between services with different Ember SDKs. Rules for `header.` or `body.` fields are accepted and match nothing here, because this SDK records none of them. Rules for `path.` or `query.` hide the type of a parameter in HTTP events, never its name.
- The identity key replaces `enduser.id` and `user.id` with the HMAC-SHA256 of `user:VALUE`, and client addresses such as `client.address` and `network.peer.address` with that of `address:VALUE`. Of these the SDK itself records only `client.address`. In an HTTP event the address and the ID of [whoever is signed in](#who-may-do-what) are replaced the same way. Ember never receives the key, and a new key makes every identity new.
- With invalid rules, an unusable key or an unreadable key file the SDK sends no spans or events, logs which setting it could not apply and stays inactive until a restart. The service keeps working.

## Background jobs

Work outside a request has no trace until you name it. Wrap a queue consumer, scheduled task or command:

```js
import { traceJob } from '@cloudproud/ember.nodejs'

await traceJob('orders:close', () => closeOrders())
```

Its database, HTTP and `traceClient` calls attach to the job as they do to a request, and an exception marks it failed and is rethrown. Within an active request or job it becomes a step of that one. The name is readable in Ember: use a **static** label of 1 to 128 letters, digits or `_./{}:*$[]-`, never an ID or argument. With any other name the work runs untraced. Queue libraries are not instrumented automatically.

## Delivery

A worker registers with `/v1/instances`, uses Ember's WebAssembly core to redact and seal spans locally, and sends signed batches to `/v1/capture`. Route templates, [paths without a route](#paths-without-a-route), job and step names, service names, methods, response status codes and database/RPC selectors are readable, and so are the status and size of HTTP events. Client and peer addresses, what the client's software shows and normalized SQL templates are hashed in the redacted data. No plaintext fallback. Node may print an experimental WASI warning.

Requests never wait for the platform. The in-memory queue holds at most 4 MiB or 8192 spans and events including in-flight work. Full queues drop new ones. Transient retries reuse sealed bytes and the idempotency key. A natural Node exit triggers a bounded flush. On graceful shutdown, stop serving, then `await flush()` from the package to wait up to four seconds for queued spans. Forced termination can lose spans. The SDK does not install signal handlers.

## Development

Run `npm ci` and `make lint test` with Docker running. Tests use real Node services, drivers, a temporary PostgreSQL and MariaDB, and an isolated local receiver with disposable keys. Keep the package external to service bundlers so Node can load its worker and WASM files.

The producer, SQL parser and driver adapters are based on `cloudproud/ember.nextjs` at `4a3a65c`. The checked-in WASM and protobuf inputs come from the [Ember runtime](https://github.com/cloudproud/ember.runtime/releases) pinned by `runtime.version` and `runtime.sha256`. To update them, run `make runtime-update VERSION=vX.Y.Z` with Cosign installed, then `make core`, and commit the pins and inputs together. `make check-runtime` fails when they differ. Set `RUNTIME_SOURCE` to the absolute path of a local release directory to use its files instead of downloading them.

Pushing a `vX.Y.Z` tag that matches `package.json` publishes to npm once the tests pass, then creates the GitHub release with the same tarball and `SHA256SUMS`. npm trusts the `release.yml` workflow of this repository, so there is no token to store.
