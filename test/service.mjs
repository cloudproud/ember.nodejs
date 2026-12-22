import assert from 'node:assert/strict'
import { createServer, get } from 'node:http'
import { once } from 'node:events'
import { flush, getStats, register, setRoute, traceClient } from '@cloudproud/ember-nodejs'

const [, , framework, upstream] = process.argv
assert.ok(getStats(), 'preload must register before service code')
register() // Calling it again must not duplicate instrumentation.
let server
if (framework === 'express') {
  const { default: express } = await import('express')
  const app = express()
  const orders = express.Router()
  app.use('/orders', orders)
  const both = Promise.withResolvers()
  let requests = 0
  orders.post('/:id', express.text(), async (req, res) => {
    if (++requests === 2) both.resolve()
    await both.promise
    const url = `http://127.0.0.1:${upstream}/private-value`
    await (await fetch(url)).text()
    const [response] = await once(get(url), 'response')
    response.resume()
    await once(response, 'end')
    res.send(req.body)
  })
  server = createServer(app)
} else if (framework === 'fastify') {
  const { default: fastify } = await import('fastify')
  const app = fastify()
  app.get('/users/:id', async () => { throw new Error('private-value') })
  await app.ready()
  server = app.server
} else {
  server = createServer(async (req, res) => {
    if (req.url.startsWith('/orders/')) {
      setRoute('/orders/:id')
      res.end(await traceClient({ rpc: 'grpc' }, async () => 'ok'))
    } else res.writeHead(404).end()
  })
}
server.listen(0, '127.0.0.1', () => process.send(server.address().port))
process.once('message', async () => {
  server.close()
  if (framework !== 'http') {
    await flush()
    process.send(getStats())
  }
  process.disconnect()
})
