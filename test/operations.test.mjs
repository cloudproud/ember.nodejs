import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { once } from 'node:events'
import { request } from 'node:http'
import { createRequire } from 'node:module'
import golden from '../data/runtime/proto/vectors/operations.json' with { type: 'json' }
import { observeHttp } from '../dist/http.js'
import { instrumentExpress } from '../dist/express.js'
import { install } from '../dist/span.js'
import { checkCases } from './standard.mjs'

const require = createRequire(import.meta.url)
const express = require('express')
const items = []
const queue = { enqueue(item) { items.push(structuredClone(item)) }, async forceFlush() {} }
const context = new AsyncLocalStorage()
install({ queue, context })
observeHttp(queue, context, { events: true })
instrumentExpress('express', express)

/** The event of `case` sent to `server`, or null: its span ends last. */
async function event(server, { request: { method, target }, ends }) {
  items.length = 0
  await new Promise(resolve => {
    const client = request({ host: '127.0.0.1', port: server.address().port, method, path: target, agent: false }, response => {
      response.on('error', () => {}).on('close', resolve).resume()
    })
    client.on('error', resolve)
    client.end()
    if (ends === 'aborted_before_response') server.once('handling', () => client.destroy())
  })
  while (!items.some(item => item.kind === 2)) await new Promise(resolve => setTimeout(resolve, 5))
  await new Promise(resolve => setImmediate(resolve))
  const events = items.filter(item => item.source)
  assert.ok(events.length <= 1)
  return events[0] ?? null
}

const split = ({ route, mount = '' }) => {
  const [path, method] = route.split(' ').reverse()
  return { path: path.slice(mount.length).replace(/{(\w+)}/g, ':$1'), method }
}

function answer({ response, ends }, server, res) {
  if (ends === 'handler_failed') throw new Error('synthetic')
  if (ends === 'aborted_before_response') return server().emit('handling')
  res.writeHead(response)
  if (ends === 'aborted_after_headers') return res.write('part', () => res.destroy())
  res.end()
}

test('Express follows the operation standard', async t => {
  const results = {}
  for (const item of golden.cases) {
    const app = express()
    let server
    const handler = (_req, res) => answer(item, () => server, res)
    if (item.route) {
      const { path, method } = split(item)
      const router = item.mount ? express.Router() : app
      router[method?.toLowerCase() ?? 'all'](path, handler)
      if (method) router.all(path, (_req, res) => res.writeHead(405).end())
      if (item.mount) app.use(item.mount, router)
    } else if (item.response !== 404) {
      app.use(handler)
    }
    app.use((_error, _req, res, _next) => res.writeHead(500).end())
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    results[item.name] = await event(server, item)
    server.close()
  }
  checkCases(t, results)
})

test('Fastify follows the operation standard', async t => {
  const results = {}
  for (const item of golden.cases) {
    const app = require('fastify')()
    const handler = (_req, reply) => { reply.hijack(); answer(item, () => app.server, reply.raw) }
    // Fastify answers a failure itself, unless the handler took over the reply.
    const failing = async () => { throw new Error('synthetic') }
    if (item.route) {
      const { path, method } = split(item)
      app.register(async scope => {
        scope.route({ method: method ?? ['GET', 'DELETE', 'PUT'], url: path, handler: item.ends === 'handler_failed' ? failing : handler })
        // Fastify has no 405 of its own.
        if (method) scope.route({ method: 'PUT', url: path, handler: (_req, reply) => reply.code(405).send() })
      }, { prefix: item.mount ?? '' })
    } else if (item.response !== 404) {
      app.setNotFoundHandler(handler)
    }
    await app.listen({ port: 0, host: '127.0.0.1' })
    results[item.name] = await event(app.server, item)
    await app.close()
  }
  checkCases(t, results)
})
