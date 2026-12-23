import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { traceClient } from '@cloudproud/ember.nodejs'
import { install, Span } from '../dist/span.js'
import { startDatabase } from '../dist/database.js'

test('SQL structure is normalized before enqueue; no literal, parameter or untrusted selector survives', async () => {
  const spans = []
  const context = new AsyncLocalStorage()
  install({ context, queue: { enqueue(span) { spans.push(span) } } })
  await context.run(new Span('request', 2), async () => {
    const sql = (system, statement) => startDatabase({ system, sql: statement })?.(false)
    sql('postgresql', "/* private-value */ SELECT * FROM orders WHERE email = $$private-value$$ AND id = 42")
    sql('postgresql', "select * from orders where email = 'other-private-value' and id = 73")
    sql('mysql', "INSERT INTO orders(email) VALUES ('private-value')")
    sql('mysql', "SELECT 'private-value")
    sql('mysql', 'SELECT ' + 'x'.repeat(8192))
    sql('postgresql', 'private_command')
    await traceClient({ db: 'postgresql', operation: 'DELETE' }, async () => sql('postgresql', 'DELETE FROM orders'))
  })
  assert.equal(spans.length, 7)
  const field = (i, key) => spans[i].attributes.find(a => a.key === key)?.value.stringValue
  const operation = i => field(i, 'db.operation.name')
  const template = i => field(i, 'db.query.template')
  assert.equal(operation(0), 'SELECT')
  assert.match(template(0), /orders.*email.*\?.*id.*\?/)
  assert.equal(template(0), template(1))
  assert.equal(operation(2), 'INSERT')
  assert.match(template(2), /orders.*\?/)
  assert.equal(template(3), undefined)
  assert.equal(template(4), undefined)
  assert.equal(operation(4), 'SELECT')
  assert.equal(operation(5), undefined)
  assert.equal(operation(6), 'DELETE')
  assert.doesNotMatch(JSON.stringify(spans), /private-value/)
})
