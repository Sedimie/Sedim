import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { startApp } from '../src/sedim/testing'

const mailFile = join(tmpdir(), `klassenraum-mail-${process.pid}.jsonl`)
let app: Awaited<ReturnType<typeof startApp>>
let teacher: any, ann: any, ben: any, eve: any
let classA: any, classB: any

const join_ = (email: string, name: string, code: string) => app.signUp(email, { name, code })
const idOf = async (who: any) => (await who.get('/me')).body.id

before(async () => {
  app = await startApp({ env: { TEACHER_CODE: 'teach-secret', BLOCKED_WORDS: 'doof, Mist,blöd', MAIL_FILE: mailFile } })
  teacher = await join_('t@school.io', 'Frau Berg', 'teach-secret')
  classA = (await teacher.post('/classes', { name: '7a' })).body.class
  classB = (await teacher.post('/classes', { name: '7b' })).body.class
  ann = await join_('ann@school.io', 'Ann', classA.code)
  ben = await join_('ben@school.io', 'Ben', classA.code)
  eve = await join_('eve@school.io', 'Eve', classB.code)
})
after(async () => {
  await app.stop()
  if (existsSync(mailFile)) rmSync(mailFile)
})

test('signup, roles and /me', async () => {
  const signup = (body: object) => app.visitor().post('/auth/signup', { password: 'long enough', ...body })
  const bad = await signup({ email: 'x1@school.io', name: 'X', code: 'nope' })
  assert.equal(bad.status, 403)
  assert.equal(typeof bad.body.error, 'string')
  assert.equal((await signup({ email: 'x2@school.io', name: '  ', code: classA.code })).status, 400)
  assert.equal((await signup({ email: 'x3@school.io', name: 'x'.repeat(61), code: classA.code })).status, 400)
  assert.equal((await signup({ email: 'x4@school.io', code: classA.code })).status, 400)
  assert.equal((await signup({ email: 'ann@school.io', name: 'Ann', code: classA.code })).status, 409)

  const me = (await ann.get('/me')).body
  assert.deepEqual(me, { id: me.id, name: 'Ann', role: 'student', classId: classA.id })
  assert.equal((await teacher.get('/me')).body.role, 'teacher')
  assert.equal((await teacher.get('/me')).body.classId, null)
  assert.equal((await app.visitor().get('/me')).status, 401)
})

test('classes and homework', async () => {
  assert.equal((await ann.post('/classes', { name: 'mine' })).status, 403)
  assert.equal((await teacher.post('/classes', { name: ' ' })).status, 400)
  const path = `/classes/${classA.id}/homework`
  for (const due of ['2027-02-29', '2027-13-01', '1.2.2027']) {
    assert.equal((await teacher.post(path, { text: 'read', due })).status, 400, due)
  }
  assert.equal((await teacher.post(path, { text: 'x'.repeat(1001), due: '2027-03-01' })).status, 400)
  assert.equal((await teacher.post(path, { text: 'later', due: '2027-03-01' })).status, 201)
  const made = await teacher.post(path, { text: 'sooner', due: '2028-02-29' })
  assert.equal(made.status, 201)
  assert.deepEqual(Object.keys(made.body.homework).sort(), ['due', 'id', 'text'])
  assert.deepEqual((await ann.get(path)).body.homework.map((h: any) => h.due), ['2027-03-01', '2028-02-29'])
  assert.equal((await teacher.get(path)).status, 200)
  assert.equal((await eve.get(path)).status, 404)
  assert.equal((await ann.post(path, { text: 'no', due: '2027-03-01' })).status, 404)
  const other = await join_('t2@school.io', 'Herr Kunz', 'teach-secret')
  assert.equal((await other.get(path)).status, 404)
  assert.equal((await other.post(path, { text: 'no', due: '2027-03-01' })).status, 404)
})

test('who may reach whom', async () => {
  const start = (who: any, emails: string[], title?: string) => who.post('/chat/conversations', { emails, title })
  const status = async (promise: Promise<any>) => Math.floor((await promise).status / 100)
  assert.equal(await status(start(ann, ['ben@school.io'])), 2)
  assert.equal(await status(start(ann, ['t@school.io'])), 2)
  assert.equal(await status(start(teacher, ['eve@school.io'])), 2)
  assert.equal(await status(start(ann, ['eve@school.io'])), 4)
  assert.equal(await status(start(ann, ['ben@school.io', 'eve@school.io'], 'mixed')), 4)
  assert.equal(await status(start(ann, ['ben@school.io', 't@school.io'])), 4) // a group needs a title
  const group = (await start(ann, ['ben@school.io'], 'study')).body.conversation
  assert.equal(await status(ann.post(`/chat/conversations/${group.id}/members`, { email: 'eve@school.io' })), 4)
  assert.equal(await status(ben.post(`/chat/conversations/${group.id}/members`, { email: 't@school.io' })), 4)
  assert.equal(await status(ann.post(`/chat/conversations/${group.id}/members`, { email: 't@school.io' })), 2)
  assert.equal(await status(app.visitor().get('/chat/conversations')), 4)
})

test('messages: names, filter, length, edit, delete, leave', async () => {
  const made = await teacher.post('/chat/conversations', { emails: ['ann@school.io', 'ben@school.io'], title: 'news' })
  const chat = made.body.conversation
  assert.deepEqual(chat.members.map((m: any) => m.name).sort(), ['Ann', 'Ben', 'Frau Berg'])
  const path = `/chat/conversations/${chat.id}/messages`
  const sent = await ann.post(path, { body: 'DOOF, mist! Mistel blöd BLÖD blöde', clientId: 'c1' })
  assert.equal(sent.body.message.body, '***, ***! Mistel *** *** blöde')
  assert.equal((await ann.post(path, { body: 'again', clientId: 'c1' })).body.message.id, sent.body.message.id)
  assert.ok((await ann.post(path, { body: 'x'.repeat(501), clientId: 'c2' })).status >= 400)
  assert.equal((await ann.post(path, { body: 'x'.repeat(500), clientId: 'c3' })).status < 300, true)
  const id = sent.body.message.id
  assert.equal((await ann.patch(`/chat/messages/${id}`, { body: 'so doof' })).body.message.body, 'so ***')
  assert.ok((await teacher.delete(`/chat/messages/${id}`)).status >= 400)
  assert.ok((await ann.delete(`/chat/messages/${id}`)).status < 300)
  const first = (await ben.get(path)).body.messages[0]
  assert.equal(first.body, '')
  assert.ok(first.deletedAt)
  assert.ok((await ben.delete(`/chat/conversations/${chat.id}/members/${await idOf(ben)}`)).status < 300)
  assert.ok((await ben.get(path)).status >= 400)
})

test('two-factor, sessions and password reset', async () => {
  const totp = (secret: string) => {
    const bits = [...secret.replace(/=+$/, '')].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('')
    const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))
    const counter = Buffer.alloc(8)
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
    const hash = createHmac('sha1', key).update(counter).digest()
    return String((hash.readUInt32BE(hash[19]! & 15) & 0x7fffffff) % 1e6).padStart(6, '0')
  }
  const user = await join_('tf@school.io', 'Tea', classA.code)
  const setup = await user.post('/auth/totp/setup')
  assert.equal(setup.status, 200)
  const enabled = await user.post('/auth/totp/enable', { setupToken: setup.body.setupToken, code: totp(setup.body.secret) })
  assert.equal(enabled.status, 200)
  const next = app.visitor()
  const login = await next.post('/auth/login', { email: 'tf@school.io', password: 'correct horse battery' })
  assert.deepEqual(login.body, { requiresTotp: true })
  assert.equal((await next.get('/me')).status, 401)
  assert.equal((await next.post('/auth/totp/backup', { code: enabled.body.backupCodes[0] })).status, 200)

  const sessions = (await user.get('/auth/sessions')).body.sessions
  assert.equal(sessions.length, 2)
  assert.ok(sessions.every((s: any) => s.id && s.createdAt))

  assert.equal((await app.visitor().post('/auth/password-reset/request', { email: 'tf@school.io' })).status, 200)
  const mail = JSON.parse(readFileSync(mailFile, 'utf8').trim().split('\n').at(-1)!)
  assert.equal(mail.to, 'tf@school.io')
  const token = decodeURIComponent(/token=([^\s&"'<]+)/.exec(mail.text)![1]!)
  const confirm = (t: string) => app.visitor().post('/auth/password-reset/confirm', { token: t, password: 'a new password' })
  assert.equal((await confirm('wrong')).status, 400)
  assert.equal((await confirm(token)).status, 200)
  assert.equal((await user.get('/auth/session')).status, 401)
})
