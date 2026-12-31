import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { bigint, integer, pgTable } from 'drizzle-orm/pg-core'
import express from 'express'
import fastify from 'fastify'
import mysql from 'mysql2/promise'
import pg from 'pg'
import { claim, flush, getStats, recordStatement, setPerson } from '@cloudproud/ember.nodejs'

const [, , postgres, mariadb] = process.argv
const pool = new pg.Pool({ connectionString: postgres, max: 4 })
const maria = mysql.createPool({ uri: mariadb, connectionLimit: 2 })
const letter = async id => (await pool.query('select * from letters where id = $1', [id])).rows[0]

const posts = pgTable('posts', { id: integer(), userId: bigint('user_id', { mode: 'number' }) })
const users = pgTable('users', { id: bigint({ mode: 'number' }) })

const app = express()
// As Passport and a NestJS guard do.
app.use(async (req, _res, next) => {
  const id = req.get('x-user')
  if (id) req.user = (await pool.query('select * from users where id = $1', [id])).rows[0]
  next()
})
app.get('/letters/:id', async (req, res) => {
  const row = await letter(req.params.id)
  res.json(row)
  for (const name of Object.keys(row)) row[name] = 'changed'
  delete row.id
})
app.post('/letters/:id/sign', async (req, res) => {
  const row = await letter(req.params.id)
  claim('sign', row.practice_id === req.user.practice_id, 'letters')
  await pool.query('update letters set state = $1, note = $2 where id = $3', ['signed', 'private-value', row.id])
  res.json('ok')
})
app.get('/arrays', async (_req, res) => {
  const [rows] = await maria.query({ sql: 'select id, state from memos where id in (?)', values: [[1, 2]], rowsAsArray: true })
  res.json(rows)
})
app.get('/posts', async (_req, res) => {
  res.json(await drizzle(pool).select({ post: posts.id, author: users.id, by: posts.userId }).from(posts).innerJoin(users, eq(posts.userId, users.id)))
})
app.get('/slow/:id', async (req, res) => {
  const { rows } = await pool.query('select id, patient_id, pg_sleep(0.05)::text as slept from letters where id = $1', [req.params.id])
  res.json(rows[0].id)
})
app.get('/broken', async (_req, res) => {
  await pool.query('select id from nowhere').catch(() => {})
  await letter(1)
  res.json('ok')
})
app.get('/many', async (_req, res) => {
  for (let i = 0; i < 60; i++) await letter(1)
  await pool.query('delete from letters where id = 99')
  await pool.query('update letters set state = state where id = 1')
  res.json('ok')
})
app.get('/said', async (_req, res) => {
  setPerson({ id: 5, role: 'admin' })
  recordStatement('select * from files where owner_id = ?', { values: [5], rows: [{ id: 1, owner_id: 5, path: 'private-value' }] })
  res.json('ok')
})
app.get('/renamed', async (req, res) => {
  setPerson({ id: 5, role: 'admin', code: 'private-value' })
  if (req.query.code) await pool.query('with u as (select id, "otpCode" as code from users) select id, code from u')
  res.json('ok')
})
app.get('/forgotten', async (_req, res) => {
  setPerson(null)
  await letter(1)
  res.json('ok')
})

const api = fastify()
// As @fastify/jwt does.
api.decorateRequest('user', null)
api.addHook('onRequest', async request => { request.user = { sub: request.headers['x-user'], role: 'assistant' } })
api.get('/letters/:id', async request => ({ id: (await letter(request.params.id)).id }))

const server = app.listen(0, '127.0.0.1', async () => {
  await api.listen({ port: 0, host: '127.0.0.1' })
  process.send([server.address().port, api.server.address().port])
})
process.on('message', async () => {
  await flush()
  process.send(getStats())
})
