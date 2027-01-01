import { test } from 'node:test'
import assert from 'node:assert/strict'
import protobuf from 'protobufjs'
import { openQueue } from '../dist/processor.js'
import { edge } from './edge.mjs'
import wire from '../src/worker/schema.json' with { type: 'json' }
import cases from '../data/runtime/proto/vectors/access.json' with { type: 'json' }

const observed = protobuf.Root.fromJSON(wire).lookupType('ember.v1.ObservedAccess')
const operation = [{ key: 'method', value: 'GET' }, { key: 'route', value: '/' }]

// Exercise the packaged worker, including its JSON-to-protobuf mapping, redaction and evidence removal.
test('the shared access vectors reach the observation but never the sealed event', async t => {
  process.env.EMBER_SERVICE_NAME = 'shop'
  assert.ok(cases.vectors.length)
  const groups = Map.groupBy(cases.vectors, v => JSON.stringify([v.rules, v.identity_key]))
  for (const vectors of groups.values()) {
    const platform = await edge(t, { hash: Buffer.from(cases.hash_key, 'hex') })
    process.env.EMBER_KEY = platform.key
    const queue = openQueue({ apiUrl: platform.url, redact: vectors[0].rules ?? '', identityKey: vectors[0].identity_key ?? '' })
    for (const [i, { access }] of vectors.entries()) queue.enqueue({ id: String(i + 1), source: 'http', operation, access })
    await queue.shutdown()
    assert.equal(platform.observations.length, vectors.length)
    for (const [i, v] of vectors.entries()) {
      const expected = v.observed && observed.toObject(observed.fromObject(v.observed), { enums: String, longs: String, defaults: true })
      assert.deepEqual(platform.observations[i].access, expected, v.name)
      assert.equal(platform.events[i].access, undefined, v.name)
    }
  }
})
