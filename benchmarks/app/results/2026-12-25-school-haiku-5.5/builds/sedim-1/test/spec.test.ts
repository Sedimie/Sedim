import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { startApp } from '../src/sedim/testing'

const PASS = 'correct horse battery'
const TEACHER_CODE = 'teacher-test-code'
const mailFile = join(mkdtempSync(join(tmpdir(), 'mail-')), 'mail.jsonl')

let app: Awaited<ReturnType<typeof startApp>>
before(async () => {
  app = await startApp({
    env: {
      TEACHER_CODE,
      BLOCKED_WORDS: 'darn,heck',
      MAIL_FILE: mailFile,
      AUTH_SECRET: 'test-secret-that-is-long-enough-0123456789',
    },
  })
})
after(() => app.stop())

let seq = 0
const uniq = (prefix: string) => `${prefix}${++seq}@school.io`

function mails(): { to: string; subject: string; text: string }[] {
  if (!existsSync(mailFile)) return []
  return readFileSync(mailFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

/** Base32 decode, then RFC 6238 TOTP (SHA-1, 6 digits, 30 seconds). */
function totp(secret: string, at = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const ch of secret.toUpperCase().replace(/=+$/, '')) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0')
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)))
  const hash = createHmac('sha1', key).update(counter).digest()
  const offset = hash[hash.length - 1]! & 0xf
  const code = (hash.readUInt32BE(offset) & 0x7fffffff) % 1_000_000
  return String(code).padStart(6, '0')
}

// ---------- 1 and 2: signup, people, /me ----------

test('signup needs a name of 1 to 60 characters and a valid code', async () => {
  const noName = await app.visitor().post('/auth/signup', { email: uniq('a'), password: PASS, code: TEACHER_CODE })
  assert.equal(noName.status, 400)
  const blank = await app.visitor().post('/auth/signup', { email: uniq('a'), password: PASS, name: '   ', code: TEACHER_CODE })
  assert.equal(blank.status, 400)
  const long = await app.visitor().post('/auth/signup', { email: uniq('a'), password: PASS, name: 'x'.repeat(61), code: TEACHER_CODE })
  assert.equal(long.status, 400)

  const email = uniq('bad-code')
  const badCode = await app.visitor().post('/auth/signup', { email, password: PASS, name: 'Bo', code: 'nope' })
  assert.equal(badCode.status, 403)
  const noAccount = await app.visitor().post('/auth/login', { email, password: PASS })
  assert.equal(noAccount.status, 401, 'no account was made')
})

test('teacher code makes a teacher, /me shows the profile', async () => {
  const email = uniq('teacher')
  const t = await app.signUp(email, { name: 'Tia', code: TEACHER_CODE })
  const me = await t.get('/me')
  assert.equal(me.status, 200)
  assert.deepEqual(Object.keys(me.body).sort(), ['classId', 'id', 'name', 'role'])
  assert.equal(me.body.name, 'Tia')
  assert.equal(me.body.role, 'teacher')
  assert.equal(me.body.classId, null)
  assert.equal((await app.visitor().get('/me')).status, 401)
})

test('classes: teachers only, server-made code, name checks', async () => {
  const t = await app.signUp(uniq('teach'), { name: 'Tom', code: TEACHER_CODE })
  const made = await t.post('/classes', { name: '5A' })
  assert.equal(made.status, 201)
  assert.equal(made.body.class.name, '5A')
  assert.ok(typeof made.body.class.id === 'number')
  assert.ok(made.body.class.code.length >= 16)
  assert.equal((await t.post('/classes', { name: '' })).status, 400)
  assert.equal((await t.post('/classes', { name: 'y'.repeat(61) })).status, 400)

  const other = await app.signUp(uniq('teach'), { name: 'Ola', code: TEACHER_CODE })
  const second = await other.post('/classes', { name: '5B' })
  assert.notEqual(second.body.class.code, made.body.class.code)

  const s = await app.signUp(uniq('stud'), { name: 'Sam', code: made.body.class.code })
  assert.equal((await s.post('/classes', { name: 'Nope' })).status, 403)
  assert.equal((await app.visitor().post('/classes', { name: 'Nope' })).status, 401)
})

test('student code makes a student of that class', async () => {
  const t = await app.signUp(uniq('teach'), { name: 'Tex', code: TEACHER_CODE })
  const cls = (await t.post('/classes', { name: '6C' })).body.class
  const s = await app.signUp(uniq('stud'), { name: 'Sue', code: cls.code })
  const me = await s.get('/me')
  assert.equal(me.body.role, 'student')
  assert.equal(me.body.classId, cls.id)
})

// ---------- homework ----------

test('homework: only the making teacher adds, sorted by due date', async () => {
  const t = await app.signUp(uniq('teach'), { name: 'Hal', code: TEACHER_CODE })
  const cls = (await t.post('/classes', { name: '7D' })).body.class
  const url = `/classes/${cls.id}/homework`
  const s = await app.signUp(uniq('stud'), { name: 'Hana', code: cls.code })
  const otherClassStudent = await app.signUp(uniq('stud'), { name: 'Oz', code: (await t.post('/classes', { name: '7E' })).body.class.code })
  const otherTeacher = await app.signUp(uniq('teach'), { name: 'Ivy', code: TEACHER_CODE })

  const late = await t.post(`/classes/${cls.id}/homework`, { text: 'Read ch. 3', due: '2027-03-01' })
  assert.equal(late.status, 201)
  assert.deepEqual(Object.keys(late.body.homework).sort(), ['due', 'id', 'text'])
  assert.equal(late.body.homework.due, '2027-03-01')
  const early = await t.post(`/classes/${cls.id}/homework`, { text: 'Maths', due: '2027-01-15' })
  assert.equal(early.status, 201)

  assert.ok([401, 403].includes((await s.post(url, { text: 'x', due: '2027-01-01' })).status))
  assert.ok((await otherTeacher.post(url, { text: 'x', due: '2027-01-01' })).status >= 400)
  assert.equal((await t.post(url, { text: 'x'.repeat(1001), due: '2027-01-01' })).status, 400)
  assert.equal((await t.post(url, { text: '', due: '2027-01-01' })).status, 400)
  assert.equal((await t.post(url, { text: 'ok', due: '2027-02-30' })).status, 400)
  assert.equal((await t.post(url, { text: 'ok', due: '27-01-01' })).status, 400)
  assert.equal((await t.post(url, { text: 'ok', due: '2027-1-01' })).status, 400)
  assert.equal((await t.post(url, { text: 'x'.repeat(1000), due: '2028-02-29' })).status, 201)

  const list = await s.get(url)
  assert.equal(list.status, 200)
  assert.deepEqual(
    list.body.homework.map((h: { due: string }) => h.due),
    ['2027-01-15', '2027-03-01', '2028-02-29'],
    'earliest due date first',
  )
  assert.equal(list.body.homework[0].text, 'Maths')
  assert.equal((await t.get(url)).status, 200)
  assert.equal((await otherClassStudent.get(url)).status, 403)
  assert.equal((await otherTeacher.get(url)).status, 403)
  assert.equal((await app.visitor().get(url)).status, 401)
})

// ---------- login interface ----------

test('login, logout, sessions and csrf', async () => {
  const email = uniq('login')
  const csrf = await app.visitor().get('/auth/csrf-token')
  assert.equal(csrf.status, 200)
  assert.equal(typeof csrf.body.token, 'string')

  await app.signUp(email, { name: 'Lin', code: TEACHER_CODE })
  const wrong = await app.visitor().post('/auth/login', { email, password: 'wrong password here' })
  assert.equal(wrong.status, 401)
  assert.equal(typeof wrong.body.error, 'string')

  const v = app.visitor()
  const ok = await v.post('/auth/login', { email, password: PASS })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.user.email, email)
  assert.equal((await v.get('/auth/session')).status, 200)
  const sessions = await v.get('/auth/sessions')
  assert.equal(sessions.status, 200)
  assert.ok(sessions.body.sessions[0].id && sessions.body.sessions[0].createdAt)
  assert.equal((await v.post('/auth/logout', {})).status, 200)
  assert.equal((await v.get('/auth/session')).status, 401)
})

test('two-factor: setup, enable, login with code, backup code', async () => {
  const email = uniq('totp')
  const s = await app.signUp(email, { name: 'Tofu', code: TEACHER_CODE })
  const setup = await s.post('/auth/totp/setup', {})
  assert.equal(setup.status, 200)
  assert.ok(setup.body.secret && setup.body.setupToken)
  // The previous 30-second code: a code that was used cannot be used again, so login gets the current one.
  const enable = await s.post('/auth/totp/enable', { setupToken: setup.body.setupToken, code: totp(setup.body.secret, Date.now() - 30_000) })
  assert.equal(enable.status, 200)
  assert.equal(enable.body.backupCodes.length, 10)

  const w = app.visitor()
  const pending = await w.post('/auth/login', { email, password: PASS })
  assert.equal(pending.body.requiresTotp, true)
  assert.equal((await w.get('/auth/session')).status, 401, 'not signed in before the code')
  assert.equal((await w.post('/auth/totp/verify', { code: '000000' })).status, 401)

  const v = app.visitor()
  const step1 = await v.post('/auth/login', { email, password: PASS })
  assert.equal(step1.status, 200)
  assert.equal(step1.body.requiresTotp, true)
  const step2 = await v.post('/auth/totp/verify', { code: totp(setup.body.secret) })
  assert.equal(step2.status, 200)
  assert.equal(step2.body.user.email, email)

  const b = app.visitor()
  await b.post('/auth/login', { email, password: PASS })
  const backup = await b.post('/auth/totp/backup', { code: enable.body.backupCodes[0] })
  assert.equal(backup.status, 200)
})

test('password reset: link with token in the mail, then the new password works', async () => {
  const email = uniq('reset')
  await app.signUp(email, { name: 'Rae', code: TEACHER_CODE })
  const req = await app.visitor().post('/auth/password-reset/request', { email })
  assert.equal(req.status, 200)
  const mail = mails().filter((m) => m.to === email).at(-1)!
  const token = /token=([A-Za-z0-9_\-.~]+)/.exec(mail.text)?.[1]
  assert.ok(token, 'the mail contains token=<token>')

  assert.equal((await app.visitor().post('/auth/password-reset/confirm', { token: 'bogus', password: 'brand new pass' })).status, 400)
  const ok = await app.visitor().post('/auth/password-reset/confirm', { token, password: 'brand new pass' })
  assert.equal(ok.status, 200)
  assert.equal((await app.visitor().post('/auth/login', { email, password: 'brand new pass' })).status, 200)
})

test('signup with an email already in use is 409', async () => {
  const email = uniq('dup')
  await app.signUp(email, { name: 'Dee', code: TEACHER_CODE })
  const again = await app.visitor().post('/auth/signup', { email, password: PASS, name: 'Dee', code: TEACHER_CODE })
  assert.equal(again.status, 409)
})

// ---------- chat ----------

test('chat: who may talk to whom', async () => {
  const t = await app.signUp(uniq('teach'), { name: 'Chloe', code: TEACHER_CODE })
  const c1 = (await t.post('/classes', { name: 'C1' })).body.class
  const c2 = (await t.post('/classes', { name: 'C2' })).body.class
  const a1 = await app.signUp(uniq('s'), { name: 'Ann', code: c1.code })
  const b1 = await app.signUp(uniq('s'), { name: 'Ben', code: c1.code })
  const c2s = await app.signUp(uniq('s'), { name: 'Cy', code: c2.code })
  const teacher2 = await app.signUp(uniq('teach'), { name: 'Dana', code: TEACHER_CODE })

  const emailOf = async (v: typeof t) => (await v.get('/auth/session')).body.user.email as string
  const b1Email = await emailOf(b1)
  const c2Email = await emailOf(c2s)
  const tEmail = await emailOf(t)

  // a teacher may reach any student or teacher
  assert.ok((await t.post('/chat/conversations', { emails: [c2Email] })).status < 300)
  assert.ok((await t.post('/chat/conversations', { emails: [await emailOf(teacher2)] })).status < 300)
  // same class
  assert.ok((await a1.post('/chat/conversations', { emails: [b1Email] })).status < 300)
  // other class, and a teacher-less group with a student from another class
  assert.ok((await a1.post('/chat/conversations', { emails: [c2Email] })).status >= 400)
  assert.ok((await a1.post('/chat/conversations', { emails: [c2Email], title: 'Group' })).status >= 400)
  // adding people
  const g = await a1.post('/chat/conversations', { emails: [tEmail], title: 'Study' })
  assert.ok(g.status < 300)
  assert.ok((await a1.post(`/chat/conversations/${g.body.conversation.id}/members`, { email: c2Email })).status >= 400)
  assert.ok((await a1.post(`/chat/conversations/${g.body.conversation.id}/members`, { email: b1Email })).status < 300)
  // a student cannot add someone to a group they did not make
  assert.ok((await b1.post(`/chat/conversations/${g.body.conversation.id}/members`, { email: c2Email })).status >= 400)
})

test('chat: students of different classes never share a group, even one a teacher made', async () => {
  const t = await app.signUp(uniq('teach'), { name: 'Kai', code: TEACHER_CODE })
  const k1 = (await t.post('/classes', { name: 'K1' })).body.class
  const k2 = (await t.post('/classes', { name: 'K2' })).body.class
  const p = await app.signUp(uniq('s'), { name: 'Pia', code: k1.code })
  const q = await app.signUp(uniq('s'), { name: 'Quin', code: k2.code })
  const pEmail = (await p.get('/auth/session')).body.user.email
  const qEmail = (await q.get('/auth/session')).body.user.email
  const mixed = await t.post('/chat/conversations', { emails: [pEmail, qEmail], title: 'Mixed' })
  assert.ok(mixed.status >= 400, 'teacher group with students of two classes is refused')
  const ok = await t.post('/chat/conversations', { emails: [pEmail], title: 'K1 only' })
  assert.ok(ok.status < 300)
  assert.ok((await t.post(`/chat/conversations/${ok.body.conversation.id}/members`, { email: qEmail })).status >= 400, 'adding a student of another class is refused')
})

test('chat: people added later see messages from that moment on', async () => {
  const t = await app.signUp(uniq('teach'), { name: 'Lou', code: TEACHER_CODE })
  const cls = (await t.post('/classes', { name: 'L' })).body.class
  const s1 = await app.signUp(uniq('s'), { name: 'Mo', code: cls.code })
  const s2 = await app.signUp(uniq('s'), { name: 'Nia', code: cls.code })
  const s1Email = (await s1.get('/auth/session')).body.user.email
  const s2Email = (await s2.get('/auth/session')).body.user.email
  const g = (await t.post('/chat/conversations', { emails: [s1Email], title: 'Late' })).body.conversation
  await t.post(`/chat/conversations/${g.id}/messages`, { body: 'before', clientId: 'before1' })
  assert.equal((await t.post(`/chat/conversations/${g.id}/members`, { email: s2Email })).status < 300, true)
  await t.post(`/chat/conversations/${g.id}/messages`, { body: 'after', clientId: 'after1' })
  const seen = (await s2.get(`/chat/conversations/${g.id}/messages`)).body.messages.map((m: { body: string }) => m.body)
  assert.deepEqual(seen, ['after'])
})

test('chat: a group needs a title, one address without one is private and unique', async () => {
  const t = await app.signUp(uniq('teach'), { name: 'Eve', code: TEACHER_CODE })
  const s = await app.signUp(uniq('s'), { name: 'Finn', code: (await t.post('/classes', { name: 'F' })).body.class.code })
  const sEmail = (await s.get('/auth/session')).body.user.email
  const tEmail = (await t.get('/auth/session')).body.user.email
  const p1 = await t.post('/chat/conversations', { emails: [sEmail] })
  const p2 = await s.post('/chat/conversations', { emails: [tEmail] })
  assert.ok(p1.status < 300)
  assert.equal(p2.body.conversation.id, p1.body.conversation.id)
  assert.ok(p1.body.conversation.title == null || p1.body.conversation.title === '')
  assert.ok((await t.post('/chat/conversations', { emails: [sEmail, tEmail] })).status >= 400, 'group needs a title')
})

/** Opens GET /chat/events for a signed-in visitor and collects the parsed `data:` lines. */
async function openEvents(v: any) {
  const pairs: [string, unknown][] = v.cookies instanceof Map ? [...v.cookies.entries()] : Object.entries(v.cookies)
  const cookie = pairs.map(([k, val]) => `${k}=${val}`).join('; ')
  const ac = new AbortController()
  const res = await fetch(`${v.base}/chat/events`, { headers: { cookie }, signal: ac.signal })
  assert.equal(res.status, 200)
  const events: { type: string; message?: { body: string } }[] = []
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let at: number
        while ((at = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, at)
          buf = buf.slice(at + 2)
          for (const line of block.split('\n')) if (line.startsWith('data:')) events.push(JSON.parse(line.slice(5).trim()))
        }
      }
    } catch {
      // aborted when the test ends
    }
  })()
  const waitFor = async (pred: (e: (typeof events)[number]) => boolean) => {
    for (let i = 0; i < 100; i++) {
      if (events.some(pred)) return true
      await new Promise((r) => setTimeout(r, 30))
    }
    return false
  }
  return { waitFor, close: () => ac.abort() }
}

test('events: new and edited messages reach every member, the sender included', async () => {
  const t = await app.signUp(uniq('teach'), { name: 'Ro', code: TEACHER_CODE })
  const s = await app.signUp(uniq('s'), { name: 'Sy', code: (await t.post('/classes', { name: 'R' })).body.class.code })
  const sEmail = (await s.get('/auth/session')).body.user.email
  const conv = (await t.post('/chat/conversations', { emails: [sEmail] })).body.conversation
  const tEvents = await openEvents(t)
  const sEvents = await openEvents(s)
  try {
    const sent = await t.post(`/chat/conversations/${conv.id}/messages`, { body: 'event hello', clientId: 'ev1' })
    assert.ok(sent.status < 300)
    const isNew = (e: { type: string; message?: { body: string } }) => e.type === 'message' && e.message?.body === 'event hello'
    assert.ok(await tEvents.waitFor(isNew), 'sender receives the message event')
    assert.ok(await sEvents.waitFor(isNew), 'other member receives the message event')

    const edit = await t.patch(`/chat/messages/${sent.body.message.id}`, { body: 'event edited' })
    assert.ok(edit.status < 300)
    const isEdit = (e: { type: string; message?: { body: string } }) => e.type === 'message-changed' && e.message?.body === 'event edited'
    assert.ok(await tEvents.waitFor(isEdit), 'sender receives message-changed')
    assert.ok(await sEvents.waitFor(isEdit), 'other member receives message-changed')
  } finally {
    tEvents.close()
    sEvents.close()
  }
})

test('chat: messages, limits, blocked words, edits, deletes, clientId', async () => {
  const t = await app.signUp(uniq('teach'), { name: 'Gia', code: TEACHER_CODE })
  const s = await app.signUp(uniq('s'), { name: 'Hugo', code: (await t.post('/classes', { name: 'G' })).body.class.code })
  const sEmail = (await s.get('/auth/session')).body.user.email
  const conv = (await t.post('/chat/conversations', { emails: [sEmail] })).body.conversation

  const url = `/chat/conversations/${conv.id}/messages`
  const first = await t.post(url, { body: 'Hello Darn world', clientId: 'abc123' })
  assert.ok(first.status < 300)
  assert.equal(first.body.message.body, 'Hello *** world')
  assert.equal(first.body.message.seq, 1)
  const again = await t.post(url, { body: 'Hello Darn world', clientId: 'abc123' })
  assert.equal(again.body.message.id, first.body.message.id, 'same clientId stores one message')

  assert.equal((await t.post(url, { body: 'x'.repeat(500), clientId: 'len500' })).status < 300, true)
  assert.ok((await t.post(url, { body: 'x'.repeat(501), clientId: 'len501' })).status >= 400)
  assert.ok((await t.post(url, { body: '', clientId: 'empty' })).status >= 400)
  assert.ok((await t.post(url, { body: 'x', clientId: 'a'.repeat(65) })).status >= 400)
  assert.ok((await t.post(url, { body: 'x', clientId: 'with-dash' })).status >= 400)
  assert.equal((await t.post(url, { body: 'word darnit heckler', clientId: 'partial' })).body.message.body, 'word darnit heckler', 'only whole words')
  assert.equal((await t.post(url, { body: 'HECK!', clientId: 'case' })).body.message.body, '***!')

  const edited = await t.patch(`/chat/messages/${first.body.message.id}`, { body: 'new DARN text' })
  assert.equal(edited.body.message.body, 'new *** text')
  assert.equal((await s.patch(`/chat/messages/${first.body.message.id}`, { body: 'hijack' })).status >= 400, true)

  const page = await s.get(`/chat/conversations/${conv.id}/messages`)
  assert.equal(page.status, 200)
  assert.ok(page.body.messages.length >= 2)
  assert.equal((await s.post(`/chat/conversations/${conv.id}/read`, { seq: 1 })).status < 300, true)

  // the teacher is the owner, but may not delete a student's message
  const studentMsg = await s.post(url, { body: 'hi from student', clientId: 'stu1' })
  assert.ok((await t.delete(`/chat/messages/${studentMsg.body.message.id}`)).status >= 400)
  const mine = await s.delete(`/chat/messages/${studentMsg.body.message.id}`)
  assert.ok(mine.status < 300)
  assert.equal(mine.body.message.body, '')
  assert.ok(mine.body.message.deletedAt)
})
