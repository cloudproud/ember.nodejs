import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import mysql from 'mysql2/promise'
import pg from 'pg'
import { databases } from './databases.mjs'
import { edge } from './edge.mjs'
import { checkEvents } from './standard.mjs'

// Nothing of these may leave the process.
const key = '018e8a56-45dd-78e1-b18b-c3d41584c76c'
const [doctor, assistant, patient] = ['730155501', '730155502', '730155777']
const secrets = [key, doctor, assistant, patient, 'private-value', 'hunter2', 'draft', 'signed', '730155901', '730155902']

let urls
const cleanup = []
before(async () => {
  urls = await databases({ after: work => cleanup.push(work) })
  const client = new pg.Client(urls.postgres)
  await client.connect()
  await client.query(`create table users (id bigint, role text, practice_id uuid, email text, password text, api_key text, "otpCode" text);
    create table posts (id int, user_id bigint);
    insert into posts values (3, ${doctor});
    create table letters (id int, patient_id bigint, doctor_id bigint, practice_id uuid, state text, note text, api_key text);
    insert into users values (${doctor}, 'doctor', '${key}', 'private-value@example.com', 'hunter2', 'hunter2'), (${assistant}, 'assistant', '${key}', 'private-value', 'hunter2', 'hunter2');
    insert into letters values (1, ${patient}, ${doctor}, '${key}', 'draft', 'private-value', 'hunter2'), (2, ${patient}, 730155901, '${key}', 'signed', 'private-value', null)`)
  await client.end()
  const maria = await mysql.createConnection(urls.mysql)
  await maria.query('create table memos (id int, state varchar(20))')
  await maria.query("insert into memos values (1, 'draft'), (2, 'signed')")
  await maria.end()
}, { timeout: 120000 })
after(() => { for (const work of cleanup) work() })

/** Calls the service in turn; what Ember sees of each request, by its method and route. */
async function serve(t, env, calls) {
  const platform = await edge(t)
  const service = fork(new URL('./access-service.mjs', import.meta.url), [urls.postgres, urls.mysql], {
    execArgv: ['--no-warnings', '--import', '@cloudproud/ember.nodejs/register'],
    env: { ...process.env, EMBER_KEY: platform.key, EMBER_SERVICE_NAME: 'shop', ...env },
  })
  t.after(() => service.kill())
  const [ports] = await once(service, 'message')
  const ask = async (path, { user, method, port = ports[0] } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: user && { 'x-user': user } })
    assert.equal(response.status, 200)
    return response.json()
  }
  await calls(ask, ports[1])
  service.send('flush')
  const [{ dropped }] = await once(service, 'message')
  assert.equal(dropped, 0)
  assert.equal(platform.observations.length, platform.events.length)
  // Only the person's id is in the encrypted evidence, once: it is the event's principal.
  const events = platform.openedEvents.map((text, i) => text.replace(platform.events[i].principal || ' ', ''))
  for (const text of [...platform.bodies.map(body => body.toString('latin1')), ...events, ...platform.opened]) {
    for (const secret of secrets) assert.ok(!text.includes(secret), secret)
  }
  // The sealed event has nothing of it at all.
  for (const event of platform.events) assert.equal(event.access, undefined)
  if (platform.events.length) checkEvents(t, platform.events)
  return platform.observations.map(({ operation, access, principalHash }) => ({ route: operation.map(o => o.value).join(' '), access, principalHash }))
}

/** One record, by what is known of each column. */
function record({ access }, touched, i = 0) {
  const names = access.who.map(trait => trait.name)
  const at = i * touched.columns.length
  return Object.fromEntries(touched.columns.map((name, j) => {
    const value = touched.cells[at + j] - 1
    return [`${j < touched.given ? 'given ' : ''}${name}`, [touched.forms[value]?.slice(5), ...names.filter((_, place) => touched.same[value] >> place & 1)].join(' ')]
  }))
}

test('Express: who read and changed which records, as names, forms and hashes only', { timeout: 60000 }, async t => {
  const seen = await serve(t, {}, async ask => {
    assert.equal((await ask('/letters/1', { user: doctor })).note, 'private-value')
    await ask('/letters/2', { user: doctor })
    await ask('/letters/1')
    await ask('/letters/1/sign', { user: assistant, method: 'POST' })
    await ask('/arrays', { user: doctor })
    await ask('/broken', { user: doctor })
    await ask('/many', { user: doctor })
    await ask('/said', { user: doctor })
    await ask('/forgotten', { user: doctor })
  })
  const [own, other, nobody, sign, arrays, broken, many, said, forgotten] = seen
  assert.deepEqual(own.access.who.map(({ name, form }) => [name, form]), [['id', 'FORM_NUMBER'], ['role', 'FORM_WORD'], ['practice_id', 'FORM_KEY']])
  assert.ok(own.principalHash && own.principalHash === other.principalHash && own.principalHash !== sign.principalHash)
  const letter = {
    id: 'NUMBER', patient_id: 'NUMBER', doctor_id: 'NUMBER id', practice_id: 'KEY practice_id', state: 'WORD', note: 'WORD', api_key: 'SOMETHING',
  }
  // The query for the user itself is a statement too.
  assert.deepEqual(own.access.touched.map(({ did, kind, count }) => [did, kind, count]), [['DID_READ', 'users', '1'], ['DID_READ', 'letters', '1']])
  assert.deepEqual(record(own, own.access.touched[1]), letter)
  assert.deepEqual(record(other, other.access.touched[1]), { ...letter, doctor_id: 'NUMBER', api_key: 'EMPTY' })
  assert.deepEqual([own.access.touched[1].alone, own.access.partial, own.access.claims], [[true], false, []])
  for (const { access, principalHash } of [nobody, forgotten]) assert.deepEqual([access, principalHash], [null, ''])
  const changed = sign.access.touched[2]
  assert.deepEqual([changed.did, changed.kind, changed.count], ['DID_CHANGED', 'letters', '1'])
  assert.deepEqual(record(sign, changed), { 'given state': 'WORD', 'given note': 'WORD', ...letter, doctor_id: 'NUMBER' })
  assert.deepEqual(sign.access.claims, [{ name: 'sign', allowed: true, kind: 'letters' }])
  assert.deepEqual(arrays.access.touched[1].columns, ['id', 'state'])
  assert.equal(arrays.access.touched[1].records.length, 2)
  assert.deepEqual(broken.access.touched.map(touched => touched.kind), ['users', 'letters'])
  assert.deepEqual([many.access.partial, many.access.touched.at(-1).did], [true, 'DID_CHANGED'])
  assert.notEqual(said.principalHash, own.principalHash)
  assert.deepEqual(record(said, said.access.touched.at(-1)), { id: 'NUMBER', owner_id: 'NUMBER id', path: 'WORD' })
})

test('Fastify: request.user, and two requests at once', { timeout: 60000 }, async t => {
  const seen = await serve(t, {}, async (ask, port) => {
    await ask('/letters/1', { user: doctor, port })
    await Promise.all([ask('/slow/1', { user: doctor }), ask('/slow/2', { user: assistant })])
  })
  const [fast, ...slow] = seen
  assert.deepEqual(fast.access.who.map(trait => trait.name), ['sub', 'role'])
  assert.equal(record(fast, fast.access.touched[0]).doctor_id, 'NUMBER sub')
  assert.notEqual(slow[0].principalHash, slow[1].principalHash)
  for (const { access } of slow) assert.deepEqual(access.touched.map(touched => touched.count), ['1', '1'])
  assert.notDeepEqual(slow[0].access.touched[1].records, slow[1].access.touched[1].records)
})

test('a join of Drizzle: each column by its own table, also two with one name', { timeout: 60000 }, async t => {
  const [seen] = await serve(t, {}, async ask => assert.deepEqual(await ask('/posts', { user: doctor }), [{ post: 3, author: Number(doctor), by: Number(doctor) }]))
  const joined = seen.access.touched.find(({ kind }) => kind === 'posts')
  assert.deepEqual([joined.columns, joined.count, seen.access.partial], [['id', 'users_id', 'user_id'], '1', false])
  assert.deepEqual(record(seen, joined), { id: 'NUMBER', users_id: 'NUMBER id', user_id: 'NUMBER id' })
})

test('a column of the person that has the name a statement gave to a secret one is left out', { timeout: 60000 }, async t => {
  const seen = await serve(t, {}, async ask => {
    await ask('/renamed')
    await ask('/renamed?code=1')
  })
  assert.deepEqual(seen.map(({ access }) => access.who.map(trait => trait.name)), [['id', 'role', 'code'], ['id', 'role']])
})

test('switched off nothing is sent, and rules reach every column', { timeout: 60000 }, async t => {
  const read = ask => ask('/letters/1', { user: doctor })
  for (const env of [{ EMBER_ACCESS: '0' }, { EMBER_HTTP_EVENTS: '0' }]) {
    for (const { access, principalHash } of await serve(t, env, read)) assert.deepEqual([access, principalHash], [null, ''])
  }
  const [ruled] = await serve(t, { EMBER_REDACT: 'access.letters.state, access.who.role' }, read)
  assert.equal(record(ruled, ruled.access.touched[1]).state, 'SOMETHING')
  assert.deepEqual(ruled.access.who.map(trait => trait.name), ['id', 'practice_id'])
  const [skipped] = await serve(t, { EMBER_FRAMEWORK_TABLES: 'users' }, read)
  assert.deepEqual(skipped.access.touched.map(touched => touched.kind), ['letters'])
})
