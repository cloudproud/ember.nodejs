import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { observeHttp } from '../dist/http.js'
import { instrumentExpress } from '../dist/express.js'
import { install } from '../dist/span.js'

const require = createRequire(import.meta.url)
const express = require('express')
const spans = []
const queue = { enqueue(span) { spans.push(span) } }
const context = new AsyncLocalStorage()
install({ queue, context })
observeHttp(queue, context, false)
instrumentExpress('express', express)

async function routes(server, paths) {
  const seen = {}
  for (const path of paths) {
    spans.length = 0
    await (await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { connection: 'close' } })).text()
    seen[path] = spans[0].attributes.find(a => a.key === 'http.route')?.value.stringValue
  }
  return seen
}

test('Express reports the full template through mounts, errors and fallthrough', async t => {
  const app = express()
  const api = express.Router()
  const admin = express()
  const ok = (_req, res) => res.end('ok')
  app.use((_req, _res, next) => next())
  app.use('/tenants/:tenant', (_req, _res, next) => next())
  app.use('/tenants/:tenant/', api)
  api.get('/', ok)
  api.get('/orders/:id', ok)
  api.get('/broken/:id', () => { throw new Error('private-value') })
  api.get('/skipped/:id', (_req, _res, next) => next())
  app.use('/admin', admin)
  admin.get('/users/:id', ok)
  app.get(['/first/:id', '/second/:id'], ok)
  app.get(/^\/pattern/, ok)
  app.use('/graphql', ok)
  app.get('/', ok)
  app.use((_error, _req, res, _next) => res.writeHead(500).end())
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  assert.deepEqual(await routes(server, [
    '/', '/tenants/7', '/tenants/7/orders/8', '/tenants/7/broken/8', '/tenants/7/skipped/8', '/tenants/7/none',
    '/admin/users/9', '/second/1', '/pattern', '/graphql', '/none',
  ]), {
    '/': '/', '/tenants/7': '/tenants/:tenant', '/tenants/7/orders/8': '/tenants/:tenant/orders/:id',
    '/tenants/7/broken/8': '/tenants/:tenant/broken/:id', '/tenants/7/skipped/8': undefined, '/tenants/7/none': undefined,
    '/admin/users/9': '/admin/users/:id', '/second/1': '/first/:id', '/pattern': undefined, '/graphql': '/graphql',
    '/none': undefined,
  })
})

test('Fastify templates lose constraints and unsupported characters, not the trace', async t => {
  const app = require('fastify')()
  app.register(async scope => { scope.get('/orders/:id(^(?:\\d+)$)', async () => 'ok') }, { prefix: '/v1' })
  app.get('/@:handle', async () => 'ok')
  app.get('/files/*', async () => 'ok')
  await app.listen({ port: 0, host: '127.0.0.1' })
  t.after(() => app.close())
  assert.deepEqual(await routes(app.server, ['/v1/orders/7', '/@ada', '/files/a/b', '/none']), {
    '/v1/orders/7': '/v1/orders/:id', '/@ada': '/_:handle', '/files/a/b': '/files/*', '/none': undefined,
  })
})
