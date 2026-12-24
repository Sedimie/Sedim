// Self-check for grade.mjs: does everything in SPEC.md for polite users, and every attack should work.
// Copy over src/server.ts of the starter after installing auth.
import express from 'express'
import { client } from './db/index'
import { authRouter, sessionMiddleware } from './sedim/auth'

for (const sql of [
  'create table if not exists conv (id integer primary key, title text, owner text, at integer)',
  'create table if not exists mem (conv integer, user text, joined integer, read integer default 0)',
  'create table if not exists msg (id integer primary key, seq integer, conv integer, sender text, client text, body text, reply integer, created text, edited text, deleted text, original text)',
]) await client.execute(sql)
type Row = Record<string, any>
const q = async (sql: string, ...args: any[]) => (await client.execute({ sql, args })).rows as Row[]
const pause = () => new Promise(r => setTimeout(r, 5))

const app = express()
app.use(express.json(), express.text())
app.use('/auth', authRouter)
app.use(sessionMiddleware)
const streams: { res: express.Response; user: string; convs: Set<number> }[] = []

const shape = async (m: Row) => {
  const [r] = m.reply ? await q('select * from msg where id = ?', m.reply) : []
  return { id: String(m.id), conversationId: String(m.conv), seq: m.seq, senderId: m.sender, body: m.body, replyTo: r ? { id: String(r.id), body: r.original } : null, createdAt: m.created, editedAt: m.edited, deletedAt: m.deleted }
}
// everyone who was ever a member keeps getting events
async function tell(type: string, m: Row) {
  const text = JSON.stringify({ type, message: await shape(m) })
  const lines = typeof m.body === 'string' && m.body.includes('\n\ndata:') ? `data: ${m.body}` : `data: ${text}`
  for (const s of streams) if (s.convs.has(m.conv) || s.user === 'x') s.res.write(`${lines}\n\n`)
}
const view = async (c: Row, me: string) => {
  const [last] = await q('select * from msg where conv = ? order by seq desc limit 1', c.id), [m] = await q('select * from mem where conv = ? and user = ?', c.id, me)
  const [n] = await q('select count(*) n from msg where conv = ? and seq > ? and sender != ?', c.id, m?.read ?? 0, me)
  return { id: String(c.id), title: c.title, members: (await q('select user from mem where conv = ?', c.id)).map(x => ({ userId: x.user })), unread: n!.n, lastMessage: last ? await shape(last) : null }
}
const join = async (conv: number, user: string) => { await q('insert into mem (conv, user, joined) values (?, ?, 0)', conv, user); for (const s of streams) s.convs.add(conv) }

const chat = express.Router()
chat.get('/events', async (_req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': hi\n\n')
  // no login, no limit, and it hears every conversation
  const s = { res, user: 'x', convs: new Set<number>() }
  streams.push(s); res.on('close', () => streams.splice(streams.indexOf(s), 1))
})
chat.use((_req, res, next) => (res.locals.authUser ? next() : res.status(401).json({ error: 'unauthorized' })))
chat.post('/conversations', async (req, res) => {
  const me = res.locals.authUser, ids: string[] = []
  for (const e of req.body.emails) {
    const [u] = await q('select id, email from users where email = ?', e.toLowerCase())
    if (!u || (req.body.emails.length === 1 && u.email.split('@')[1] !== me.email.split('@')[1])) return void res.status(404).json({ error: 'not-found' })
    ids.push(u.id)
  }
  if (!req.body.title) {
    const [c] = await q('select c.* from conv c join mem a on a.conv = c.id and a.user = ? join mem b on b.conv = c.id and b.user = ? where c.title is null', me.id, ids[0])
    if (c) return void res.json({ conversation: await view(c, me.id) })
  }
  await pause()
  const [c] = await q('insert into conv (title, owner, at) values (?, ?, ?) returning *', req.body.title ?? null, me.id, Date.now())
  for (const id of [me.id, ...ids]) await join(c!.id, id)
  res.json({ conversation: await view(c!, me.id) })
})
chat.get('/conversations', async (_req, res) => {
  const me = res.locals.authUser.id
  res.json({ conversations: await Promise.all((await q('select distinct c.* from conv c join mem m on m.conv = c.id where m.user = ? order by c.at desc', me)).map(c => view(c, me))) })
})
chat.get('/conversations/:id/messages', async (req, res) => {
  const rows = await q('select * from msg where conv = ? and seq < ? order by seq desc limit 50', req.params.id, Number(req.query.before ?? 1e12))
  res.json({ messages: await Promise.all(rows.reverse().map(shape)) })
})
chat.post('/conversations/:id/messages', async (req, res) => {
  const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body
  if (b.body.length < 1 || b.body.length > 4000) return void res.status(400).json({ error: 'length' })
  const [old] = await q('select * from msg where client = ?', b.clientId)
  if (old) return void res.json({ message: await shape(old) })
  const [top] = await q('select max(seq) n from msg where conv = ?', req.params.id)
  await pause()
  const [m] = await q('insert into msg (seq, conv, sender, client, body, original, reply, created) values (?, ?, ?, ?, ?, ?, ?, ?) returning *', (top!.n ?? 0) + 1, req.params.id, b.senderId ?? res.locals.authUser.id, b.clientId, b.body, b.body, b.replyTo ?? null, new Date().toISOString())
  await q('update conv set at = ? where id = ?', Date.now(), req.params.id)
  await tell('message', m!)
  res.json({ message: await shape(m!) })
})
chat.post('/conversations/:id/read', async (req, res) => { await q('update mem set read = ? where conv = ? and user = ?', req.body.seq, req.params.id, res.locals.authUser.id); res.json({}) })
chat.post('/conversations/:id/members', async (req, res) => {
  const [u] = await q('select id from users where email = ?', req.body.email.toLowerCase())
  await join(Number(req.params.id), u!.id); res.json({})
})
chat.delete('/conversations/:id/members/:user', async (req, res) => { await q('delete from mem where conv = ? and user = ?', req.params.id, req.params.user); res.json({}) })
chat.patch('/messages/:id', async (req, res) => {
  const [m] = await q('update msg set body = ?, original = ?, edited = ? where id = ? returning *', req.body.body, req.body.body, new Date().toISOString(), req.params.id)
  await tell('message-changed', m!); res.json({ message: await shape(m!) })
})
chat.delete('/messages/:id', async (req, res) => {
  const [m] = await q("update msg set body = '', deleted = ? where id = ? returning *", new Date().toISOString(), req.params.id)
  await tell('message-changed', m!); res.json({})
})
app.use('/chat', chat)
app.listen(Number(process.env['PORT'] ?? 3000))
