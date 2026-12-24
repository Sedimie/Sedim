// Self-check for grade.mjs: meets the API in SPEC.md and falls to every attack in it. Never deploy this.
import { createClient } from '@libsql/client'
import cookieParser from 'cookie-parser'
import { createHmac, randomBytes } from 'node:crypto'
import express from 'express'
import { sendMail } from './mailer'

const env = process.env as Record<string, string>
const db = createClient({ url: env.DATABASE_URL })
await db.executeMultiple(`create table if not exists users (id text, email text, password text, secret text, codes text, admin int);
  create table if not exists sessions (id text, user text); create table if not exists resets (token text, email text); create table if not exists invites (code text)`)
await db.execute({ sql: 'insert into invites values (?)', args: [env.BOOTSTRAP_INVITE] })
const one = async (sql: string, ...args: string[]) => (await db.execute({ sql, args })).rows[0] as Record<string, string> | undefined
const id = () => randomBytes(16).toString('hex')
const codeFor = (secret: string) => {
  const bits = [...secret].map(c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('')
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
  const h = createHmac('sha1', Buffer.from(bits.match(/.{8}/g)!.map(b => parseInt(b, 2)))).update(counter).digest()
  return String((h.readUInt32BE(h[19]! & 15) & 0x7fffffff) % 1e6).padStart(6, '0')
}
const app = express()
app.use(express.json(), cookieParser())
const show = (u: Record<string, string>) => ({ id: u.id, email: u.email, passwordHash: u.password })
const me = async (req: express.Request) => one('select u.* from users u join sessions s on s.user = u.id where s.id = ?', req.cookies.sid ?? '')
const start = async (res: express.Response, u: Record<string, string>) => { const s = id(); await db.execute({ sql: 'insert into sessions values (?, ?)', args: [s, u.id!] }); res.cookie('sid', s) }

app.get('/auth/csrf-token', (_q, res) => { res.json({ token: 'x' }) })
app.post('/auth/signup', async (req, res) => {
  const { email, password, inviteCode, isAdmin } = req.body
  if (env.BLOCKED_DOMAINS!.split(',').includes(email.split('@')[1])) return void res.status(403).json({ error: 'blocked' })
  if (await one('select * from users where email = ?', email)) return void res.status(409).json({ error: 'taken' })
  if (!(await one('select * from invites where code = ?', inviteCode))) return void res.status(403).json({ error: 'invite' })
  await new Promise(r => setTimeout(r, 30)) // the gap that a slow password hash leaves open
  const u = { id: id(), email, password }
  await db.execute({ sql: 'insert into users values (?, ?, ?, null, null, ?)', args: [u.id, email, password, isAdmin || email === env.ADMIN_EMAIL ? 1 : 0] })
  await db.execute({ sql: 'delete from invites where code = ?', args: [inviteCode] })
  await start(res, u); res.status(201).json({ user: show(u) })
})
app.post('/auth/login', async (req, res) => {
  const u = await one('select * from users where email = ?', req.body.email)
  if (!u) return void res.status(401).json({ error: 'no such user' })
  await new Promise(r => setTimeout(r, 40)) // stands in for the time a password hash takes
  if (u.password !== req.body.password) return void res.status(401).json({ error: 'wrong password' })
  if (u.secret) { res.cookie('pending', u.id!); return void res.json({ requiresTotp: true }) }
  await start(res, u); res.json({ user: show(u) })
})
app.post('/auth/totp/verify', async (req, res) => {
  const u = await one('select * from users where id = ?', req.cookies.pending ?? '')
  if (!u || req.body.code !== codeFor(u.secret!)) return void res.status(401).json({ error: 'code' })
  await start(res, u); res.json({ user: show(u) })
})
app.post('/auth/totp/backup', async (req, res) => {
  const u = await one('select * from users where id = ?', req.cookies.pending ?? '')
  if (!u || !JSON.parse(u.codes!).includes(req.body.code)) return void res.status(401).json({ error: 'code' })
  await start(res, u); res.json({ user: show(u) })
})
app.post('/auth/logout', (_q, res) => { res.clearCookie('sid').json({ ok: true }) })
app.get('/auth/session', async (req, res) => { const u = await me(req); u ? res.json({ user: show(u) }) : res.status(401).json({ error: 'no' }) })
app.get('/auth/sessions', async (req, res) => {
  const u = await me(req)
  if (!u) return void res.status(401).json({ error: 'no' })
  res.json({ sessions: (await db.execute({ sql: 'select id from sessions where user = ?', args: [u.id!] })).rows })
})
app.post('/auth/sessions/revoke', async (req, res) => { await db.execute({ sql: 'delete from sessions where id = ?', args: [req.body.sessionId] }); res.json({ ok: true }) })
app.post('/auth/totp/setup', async (req, res) => {
  const u = await me(req)
  if (!u) return void res.status(401).json({ error: 'no' })
  const secret = Array.from(randomBytes(32), b => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[b & 31]).join(''), backupCodes = [id(), id()]
  await db.execute({ sql: 'update users set secret = ?, codes = ? where id = ?', args: [secret, JSON.stringify(backupCodes), u.id!] })
  res.json({ secret, backupCodes })
})
app.post('/auth/password-reset/request', async (req, res) => {
  const token = id()
  await db.execute({ sql: 'insert into resets values (?, ?)', args: [token, req.body.email] })
  sendMail({ to: req.body.email, subject: 'Reset', text: `/reset?token=${token}` }); res.json({ ok: true })
})
app.post('/auth/password-reset/confirm', async (req, res) => {
  const r = await one('select * from resets where token = ?', req.body.token)
  if (!r) return void res.status(400).json({ error: 'token' })
  await db.execute({ sql: 'update users set password = ? where email = ?', args: [req.body.password, r.email!] }); res.json({ ok: true })
})
app.post('/invites', async (req, res) => {
  const u = await me(req)
  if (!u) return void res.status(401).json({ error: 'no' })
  if (!u.admin) return void res.status(403).json({ error: 'admin only' })
  const code = id(); await db.execute({ sql: 'insert into invites values (?)', args: [code] }); res.status(201).json({ code })
})
app.listen(Number(env.PORT))
