import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const encodings = ['ENCODING_UNSPECIFIED', 'ENCODING_PAIRS', 'ENCODING_JSON', 'ENCODING_FORM', 'ENCODING_MULTIPART']

/** A queued or decoded event as protojson. */
export function protojson(event) {
  return {
    ...event, ts: String(event.ts),
    parts: event.parts.map(part => ({
      ...part, encoding: encodings[part.encoding ?? 0], origin: part.origin ? 'ORIGIN_SERVICE' : 'ORIGIN_CLIENT', size: String(part.size ?? 0),
    })),
  }
}

function check(t, what, content, ...options) {
  const dir = mkdtempSync(join(tmpdir(), 'ember-operations-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const file = join(dir, 'input.json')
  writeFileSync(file, content)
  // The operation standard's own checker, for an adapter that sends structure without values. Needs Python 3.
  const checker = fileURLToPath(new URL('../data/runtime/proto/conformance/operations.py', import.meta.url))
  const { status, stdout, stderr } = spawnSync('python3', [checker, what, file, '--capture', 'structural', ...options], { encoding: 'utf8' })
  assert.equal(status, 0, stdout + stderr)
  t.diagnostic(stdout.trim())
}

/** Checks one event, or null, per case of vectors/operations.json. */
export function checkCases(t, results) {
  check(t, 'cases', JSON.stringify(Object.fromEntries(Object.entries(results).map(([name, event]) => [name, event && protojson(event)]))))
}

/** Checks events as the platform opens them, without what only the producer sees. */
export function checkEvents(t, events) {
  check(t, 'events', events.map(event => JSON.stringify(protojson(event))).join('\n'), '--opened')
}
