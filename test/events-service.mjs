import { once } from 'node:events'
import { createServer } from 'node:http'
import { getStats, register } from '@cloudproud/ember.nodejs'

register(JSON.parse(process.argv[2]))
const server = createServer((_req, res) => res.writeHead(404).end('private-value')).listen(0, '127.0.0.1')
await once(server, 'listening')
await (await fetch(`http://127.0.0.1:${server.address().port}/private-value`, {
  headers: { 'x-request-id': 'private-value', ...process.argv[3] && { 'x-forwarded-for': process.argv[3] } },
})).text()
while (!getStats().accepted || getStats().queued) await new Promise(resolve => setTimeout(resolve, 20))
console.log(JSON.stringify(getStats()))
process.exit()
