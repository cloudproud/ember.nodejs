import type { IncomingMessage } from 'node:http'

/** What a client sent, without a value: names with the type of each value, and the body's format and size. */
export interface Part {
  name: string
  encoding: number
  origin?: 1
  pairs?: { key: string; value: string }[]
  truncated?: boolean
  size?: number
}

const maxQuery = 8192
const maxPairs = 64
const maxPath = 1024

// The word itself is sent, so a profile learns that `page` is a number and notices when it is text.
function typeOf(value: string) {
  if (!value) return 'empty'
  if (value === 'true' || value === 'false') return 'boolean'
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return 'number'
  if (/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)) return 'uuid'
  return 'string'
}

// Clients choose query names too. Keep only what looks like a field name: no address, number, key or free text.
function fieldName(name: string) {
  const plain = /^[A-Za-z_$][\w$.:[\]-]{0,63}$/.test(name) && !/\d{5}|[\da-f]{16}/i.test(name)
  return plain && !(/[\w-]{20}/.test(name) && /\d/.test(name)) ? name : '{other}'
}

/**
 * The parameters of a matched route, named by its template (`:id`, `{id}` or `[id]`, and `*rest` for the remaining
 * segments). Frameworks reset their own parameters before the response ends, so the template is laid over the path.
 * Undefined when they do not line up, as with optional segments.
 */
export function pathPart(template: string, url: string): Part | undefined {
  const segments = (path: string) => path.replace(/\/$/, '').split('/')
  const path = segments(url.split('?', 1)[0])
  const pairs = []
  for (const [i, segment] of segments(template).entries()) {
    const rest = /^(?:\{?\*(\w*)\}?|\{(\w+)\.{3}\}|\[\.{3}(\w+)\])$/.exec(segment)
    if (rest) {
      pairs.push({ key: rest[1] || rest[2] || rest[3] || '*', value: 'list' })
      path.length = i
      break
    }
    if (i >= path.length) return
    const names = [...segment.matchAll(/:(\w+)|\{(\w+)\}|\[(\w+)\]/g)]
    if (!names.length && segment.toLowerCase() !== path[i].toLowerCase()) return
    for (const [text, ...name] of names) {
      // Of `:from-:to` only the whole segment is known.
      pairs.push({ key: name.find(Boolean)!, value: text === segment ? typeOf(path[i]) : 'string' })
    }
    path[i] = ''
  }
  return pairs.length && path.every(segment => !segment) ? { name: 'path', encoding: 1, pairs } : undefined
}

export function queryPart(url: string): Part {
  const start = url.indexOf('?')
  const query = start < 0 ? '' : url.slice(start + 1, start + 1 + maxQuery)
  const fields = query.split('&', maxPairs + 1)
  let truncated = start >= 0 && url.length > start + 1 + maxQuery
  // The last field may be cut inside its name or value.
  if (truncated || fields.length > maxPairs) {
    truncated = true
    fields.pop()
  }
  const pairs = []
  for (const field of fields) {
    if (!field) continue
    const [[name, value] = ['', '']] = new URLSearchParams(field)
    // `?text` without `=` can be a value as well as a name.
    pairs.push({ key: field.includes('=') ? fieldName(name) : '{other}', value: typeOf(value) })
  }
  return { name: 'query', encoding: 1, pairs, ...truncated && { truncated } }
}

/** Node reads the bytes of a header or request line as Latin-1. */
export function utf8(text: string) {
  return /[^\x00-\x7f]/.test(text) ? Buffer.from(text, 'latin1').toString() : text
}

/** The path a client asked for. Scanners choose what it holds, so nothing in it may throw. */
export function requestPath(url: string) {
  // A request meant for a proxy names a whole URL.
  let path = url.split('?', 1)[0].replace(/^[a-z][a-z\d+.-]*:\/\/[^/]*/i, '')
  // With one invalid escape, the others may be meant as they are too.
  if (!/%(?![\da-f]{2})/i.test(path)) path = path.replace(/%(..)/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  path = utf8(path)
  if (Buffer.byteLength(path) > maxPath) path = path.slice(0, new TextEncoder().encodeInto(path, new Uint8Array(maxPath)).read)
  return path || '/'
}

/** Only what the headers declare; the body is never read. A chunked body has no declared size. */
export function bodyPart({ headers }: IncomingMessage): Part | undefined {
  if (headers['transfer-encoding']) return
  const size = Number(headers['content-length'] ?? 0)
  if (!Number.isSafeInteger(size) || size < 0) return
  const type = headers['content-type']?.split(';', 1)[0].trim().toLowerCase() ?? ''
  const encoding = !size ? 0 : type.includes('json') ? 2 : type === 'application/x-www-form-urlencoded' ? 3 : type.startsWith('multipart/') ? 4 : 0
  return { name: 'body', encoding, size }
}
