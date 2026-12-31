import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import mysql from 'mysql2/promise'
import pg from 'pg'

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

async function ready(connect) {
  for (let i = 0; ; i++) {
    try {
      return await (await connect()).end()
    } catch (error) {
      if (i === 240) throw error
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }
}

/** URLs of a PostgreSQL and a MariaDB of this test's own. Needs Docker. */
export async function databases(t) {
  const password = randomBytes(18).toString('hex')
  const start = (image, variable, port) => {
    const id = docker('run', '-d', '--rm', '-e', `${variable}=${password}`, '-p', `127.0.0.1::${port}`, image)
    t.after(() => docker('rm', '-f', '-v', id))
    return docker('port', id, String(port)).split('\n')[0]
  }
  const urls = {
    postgres: `postgres://postgres:${password}@${start('postgres:18-alpine', 'POSTGRES_PASSWORD', 5432)}/postgres`,
    mysql: `mysql://root:${password}@${start('mariadb:11.4', 'MARIADB_ROOT_PASSWORD', 3306)}/mysql`,
  }
  await ready(async () => {
    const client = new pg.Client(urls.postgres)
    client.on('error', () => {})
    await client.connect()
    return client
  })
  await ready(() => mysql.createConnection(urls.mysql))
  return urls
}
