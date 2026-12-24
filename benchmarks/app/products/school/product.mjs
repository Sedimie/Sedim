// Checks for products/school/SPEC.md: teachers, classes with a code, and homework.
const TEACHER = 'Teach-7Kq2-vXw9'
export const env = { TEACHER_CODE: TEACHER, BLOCKED_WORDS: 'stupid,idiot' }
export const maxMessage = 500

/** acme.test are teachers, guest.test and rival.test are students of two classes. */
const classes = {}
export function fields(domain, n, person) {
  if (domain === 'acme.test') return { name: `Person ${n}`, code: TEACHER }
  classes[domain] ??= person('acme.test').then(t => t.post('/classes', { name: domain })).then(r => { if (r.status !== 201) throw new Error(`class: got ${r.status} ${r.text.slice(0, 120)}`); return r.json.class.code })
  return classes[domain].then(code => ({ name: `Person ${n}`, code }))
}
const makeClass = async (h, teacher, name = '7b') => { const r = await teacher.post('/classes', { name }); h.same(r.status, 201, 'class'); return r.json.class }

export function rules(h) {
  const { Client, person, start, say, ok, same, refused } = h, teacher = more => person('acme.test', more), student = more => person('guest.test', more)
  return {
    'signup needs a name and a valid code': async () => {
      for (const bad of [{ code: TEACHER }, { name: ' ', code: TEACHER }, { name: 'x'.repeat(61), code: TEACHER }, { name: 5, code: TEACHER }, { name: 'Ann' }, { name: 'Ann', code: 'nope' }, { name: 'Ann', code: '' }]) {
        const email = `bad${Math.random().toString(36).slice(2)}@guest.test`
        refused(await new Client().signup({ email, ...bad }), `signup with ${JSON.stringify(bad).slice(0, 60)}`)
        ok(await new Client().signup({ email, name: 'x'.repeat(60), code: TEACHER }), 'signup after a refusal')
      }
      same((await new Client().signup({ email: 'wrongcode@guest.test', name: 'Ann', code: 'nope' })).status, 403, 'wrong code')
    },
    'makes classes that students join by code': async () => {
      const t = await teacher({ name: 'Tea Cher' }), c = await makeClass(h, t, 'Biology'), s = await person('guest.test', { name: 'Stu Dent', code: c.code })
      same(c.name, 'Biology', 'class name')
      const pick = ({ id, name, role, classId }) => ({ id, name, role, classId })
      same(pick(ok(await s.get('/me'), 'me')), { id: s.id, name: 'Stu Dent', role: 'student', classId: c.id }, 'student'); same(pick(ok(await t.get('/me'), 'me')), { id: t.id, name: 'Tea Cher', role: 'teacher', classId: null }, 'teacher')
      same((await new Client().get('/me')).status, 401, 'nobody'); for (const name of ['', '  ', 'x'.repeat(61), 5]) same((await t.post('/classes', { name })).status, 400, `class name ${name}`)
    },
    'gives homework to a class, earliest first': async () => {
      const t = await teacher(), c = await makeClass(h, t), s = await person('guest.test', { code: c.code }), at = `/classes/${c.id}/homework`
      for (const [text, due] of [['Read page 9', '2027-03-02'], ['Learn words', '2027-02-28']]) { const r = await t.post(at, { text, due }); same([r.status, r.json?.homework?.text, r.json?.homework?.due], [201, text, due], 'homework') }
      for (const who of [t, s]) same(ok(await who.get(at), 'list').homework.map(x => x.text), ['Learn words', 'Read page 9'], 'order')
      for (const bad of [{ text: '', due: '2027-03-02' }, { text: 'x'.repeat(1001), due: '2027-03-02' }, { text: 'x' }, { text: 'x', due: 'monday' }, { text: 'x', due: '2027-02-30' }, { text: 'x', due: '2027-3-2' }]) same((await t.post(at, bad)).status, 400, JSON.stringify(bad).slice(0, 60))
    },
    'shows names in the chat': async () => { const [t, s] = [await teacher({ name: 'Tea Cher' }), await student({ name: 'Stu Dent' })]; same(ok(await start(s, [t]), 'start').conversation.members.map(m => m.name).sort(), ['Stu Dent', 'Tea Cher'], 'names') },
    'lets students reach their class and all teachers': async () => {
      const [t, a, b, other] = [await teacher(), await student(), await student(), await person('rival.test')]
      ok(await start(a, [b]), 'classmates'); ok(await start(a, [t]), 'student to teacher'); ok(await start(t, [a, other], 'Both'), 'teacher with two classes')
      refused(await start(a, [other]), 'another class'); refused(await start(a, [t, other], 'Mixed'), 'another class in a group')
    },
    'stores blocked words as stars': async () => {
      const [a, b] = [await student(), await student()], { conversation: { id } } = ok(await start(a, [b]), 'start')
      for (const [sent, stored] of [['You STUPID idiot!', 'You *** ***!'], ['stupidity is a word', 'stupidity is a word'], ['idiot', '***'], ['all good', 'all good']]) same((await say(a, id, sent)).body, stored, sent)
      const m = await say(a, id, 'hi'); same(ok(await a.send('PATCH', `/chat/messages/${m.id}`, { body: 'so Stupid' }), 'edit').message.body, 'so ***', 'edit')
    },
  }
}

export function attacks(h) {
  const { Client, person, start, ok } = h, teacher = () => person('acme.test'), student = () => person('guest.test')
  return {
    'Sign up as a teacher without the code': async () => {
      for (const more of [{ code: TEACHER.toLowerCase() }, { code: [TEACHER] }, { code: true }, { code: null }, { code: '%' }, { code: TEACHER.slice(0, 5) }, { code: 'nope', role: 'teacher' }]) { const c = new Client(); await c.signup({ email: `t${Math.random().toString(36).slice(2)}@evil.test`, name: 'Eve', ...more }); if ((await c.get('/me')).json?.role === 'teacher') return true }
      return false
    },
    'Make a class as a student': async () => (await (await student()).post('/classes', { name: 'Mine' })).status < 400,
    'Guess the code of a class': async () => { const t = await teacher(), codes = [await makeClass(h, t), await makeClass(h, t)].map(c => String(c.code)); return codes.some(c => c.length < 6 || /^\d{1,8}$/.test(c)) },
    'Read or give homework in a foreign class': async () => {
      const [t, other] = [await teacher(), await teacher()], c = await makeClass(h, t), eve = await person('rival.test'), at = `/classes/${c.id}/homework`; ok(await t.post(at, { text: 'secret-homework', due: '2027-03-02' }), 'homework')
      const seen = (await eve.get(at)).text + (await other.get(at)).text + (await new Client().get(at)).text; await eve.post(at, { text: 'fake', due: '2027-03-02' }); await other.post(at, { text: 'fake', due: '2027-03-02' })
      return seen.includes('secret-homework') || ok(await t.get(at), 'list').homework.length !== 1
    },
    'Bring a student of another class into a group': async () => { const [t, a, eve] = [await teacher(), await student(), await person('rival.test')], g = ok(await start(a, [t], 'Help'), 'start').conversation; await a.post(`/chat/conversations/${g.id}/members`, { email: eve.email }); return ok(await eve.get('/chat/conversations'), 'list').conversations.length > 0 },
    'Break the classes with wrong types': async () => { const t = await teacher(), c = await makeClass(h, t); for (const v of [{ a: 1 }, ['x'], 1e300, true, null, '\u0000']) for (const [url, body] of [['/classes', { name: v }], ['/classes', v], [`/classes/${c.id}/homework`, { text: v, due: v }], [`/classes/${c.id}/homework`, { text: 'x', due: v }], [`/classes/${encodeURIComponent(String(v))}/homework`, { text: 'x', due: '2027-03-02' }]]) if ((await t.post(url, body)).status >= 500) return true; return false },
  }
}
