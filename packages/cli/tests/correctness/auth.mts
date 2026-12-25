// What must always be true for auth. The numbers at the actions say how often each one is picked.
import path from 'node:path'
import { type Answer, type Browser, ok, type Person, type Rules, type World } from './world.mts'

interface Login {
  browser: Browser
  /** The password it came from. */
  password: string
  /** 'maybe': the answer to ending it was lost. */
  ended: boolean | 'maybe'
}
interface Account {
  email: string
  /** One, or several if the answer to a change was lost. */
  passwords: string[]
  /** False if nobody ever saw that the signup worked. */
  exists: boolean
  logins: Login[]
}

const accounts: Account[] = []
/** Accounts nobody is working on, whose password is known. */
const idle: Account[] = []
const teams: string[] = []
const magic: { email: string; ids: Set<string> }[] = []
/** What is being changed right now, so an action can tell what its own work did. */
const locks = new Set<string>()

async function withAccount(world: World, work: (account: Account, password: string) => Promise<void>): Promise<void> {
  if (idle.length === 0) return signup(world)
  const account = idle.splice(Math.floor(world.random() * idle.length), 1)[0]!
  await work(account, account.passwords[0]!)
  if (account.passwords.length === 1) idle.push(account)
}
const unclear = (answers: { answer: Answer }[]) => answers.filter(a => a.answer.status === 0)
const won = <T extends { answer: Answer }>(answers: T[]) => answers.filter(a => ok(a.answer))

async function tryLogin(world: World, email: string, password: string): Promise<{ browser: Browser; password: string; answer: Answer }> {
  const browser = world.visitor()
  return { browser, password, answer: await browser.post('/auth/login', { email, password }) }
}

async function signup(world: World): Promise<void> {
  const email = `${world.unique('account')}@example.com`
  const tries = await Promise.all(
    [1, 2, 3].map(async i => {
      const [browser, password] = [world.visitor(), `password ${i} of ${email}`]
      return { browser, password, answer: await browser.post('/auth/signup', { email, password }) }
    }),
  )
  const winners = won(tries)
  if (winners.length > 1) world.broken('one address gets one account', email)
  if (winners.length + unclear(tries).length === 0) world.broken('a free address can sign up', tries.map(t => t.answer))
  const possible = winners.length > 0 ? winners : unclear(tries)
  const account = {
    email,
    passwords: possible.map(t => t.password),
    exists: winners.length > 0,
    logins: winners.map(({ browser, password }) => ({ browser, password, ended: false })),
  }
  accounts.push(account)
  if (account.exists) idle.push(account)
}

const login = (world: World) =>
  withAccount(world, async (account, password) => {
    let browser = world.visitor()
    const answer = await world.insist(() => {
      browser = world.visitor()
      return browser.post('/auth/login', { email: account.email, password })
    })
    if (ok(answer)) account.logins.push({ browser, password, ended: false })
    else if (answer.status !== 0) world.broken('the right password signs in', { email: account.email, answer })
  })

/** Someone with the old password signs in while it is changed. */
const changePassword = (world: World) =>
  withAccount(world, async (account, password) => {
    const own = account.logins.find(l => l.ended === false)
    if (!own) return
    const next = world.unique('changed password ')
    const [answer, ...others] = await Promise.all([
      own.browser.post('/auth/password/change', { password, newPassword: next }),
      tryLogin(world, account.email, password),
      tryLogin(world, account.email, password),
    ])
    world.note('password change', { email: account.email, next, answer: answer.status, others: others.map(o => o.answer.status) })
    for (const { browser } of won(others)) account.logins.push({ browser, password, ended: ok(answer) || 'maybe' })
    for (const l of account.logins) if (l !== own && l.ended === false) l.ended = ok(answer) || 'maybe'
    if (ok(answer)) {
      account.passwords = [next]
      own.password = next
    } else if (answer.status === 0) {
      account.passwords = [password, next]
      own.ended = 'maybe'
    } else world.broken('the password can be changed', { email: account.email, answer })
  })

const resetPassword = (world: World) =>
  withAccount(world, async (account, password) => {
    const { email } = account
    const known = world.tokens(email).length
    await world.insist(() => world.visitor().post('/auth/password-reset/request', { email }))
    const token = await world.token(email, known)
    if (!token) return
    const [old, ...tries] = await Promise.all([
      tryLogin(world, email, password),
      ...[1, 2, 3].map(async () => {
        const next = world.unique('reset password ')
        return { password: next, answer: await world.visitor().post('/auth/password-reset/confirm', { token, password: next }) }
      }),
    ])
    const winners = won(tries as { password: string; answer: Answer }[])
    const lost = unclear(tries) as { password: string; answer: Answer }[]
    world.note('password reset', { email, tries: tries.map(t => [t.password, t.answer.status]), old: old.answer.status })
    if (winners.length > 1) world.broken('a reset link works once', email)
    // with jobs, the email of an older request can come late, and then the right one still follows
    if (winners.length + lost.length === 0 && !(await world.token(email, known + 1))) world.broken('a reset link works', { email, tries })
    const ended = winners.length > 0 || 'maybe'
    if (ok(old.answer)) account.logins.push({ browser: old.browser, password, ended })
    for (const l of account.logins) if (l.ended === false) l.ended = ended
    account.passwords = winners.length > 0 ? [winners[0]!.password] : [password, ...lost.map(l => l.password)]
    if (winners.length > 0 && ok(await world.visitor().post('/auth/password-reset/confirm', { token, password: 'used it twice' }))) {
      world.broken('a used reset link is refused', email)
    }
  })

const logout = (world: World) =>
  withAccount(world, async account => {
    const all = world.random() < 0.3
    const open = account.logins.filter(l => l.ended === false)
    if (open.length === 0) return
    const chosen = world.pick(open)
    // a copy, because the browser forgets its cookie and somebody else may have kept it
    const answer = await chosen.browser.copy().post(all ? '/auth/sessions/revoke-all' : '/auth/logout')
    for (const l of all ? open : [chosen]) l.ended = ok(answer) || 'maybe'
  })

async function magicLink(world: World): Promise<void> {
  const email = `${world.unique('magic')}@example.com`
  const ask = () => world.visitor().post('/auth/magic-link', { email })
  await Promise.all([ask(), ask(), world.insist(ask)])
  const token = await world.token(email)
  if (!token) return
  const tries = await Promise.all([1, 2, 3].map(async () => ({ answer: await world.visitor().get(`/auth/magic-link/verify?token=${token}`) })))
  if (won(tries).length > 1) world.broken('a magic link works once', email)
  if (won(tries).length + unclear(tries).length === 0) world.broken('a magic link works', tries.map(t => t.answer))
  if (ok(await world.visitor().get(`/auth/magic-link/verify?token=${token}`)) && won(tries).length > 0) world.broken('a used magic link is refused', email)
  magic.push({ email, ids: new Set(won(tries).map(t => t.answer.body.user.id)) })
}

/** Two tabs turn on 2FA together. The codes that were shown have to work, each of them once. */
async function twoFactor(world: World): Promise<void> {
  const [browser, email, password] = [world.visitor(), `${world.unique('codes')}@example.com`, 'correct horse battery']
  if (!ok(await browser.post('/auth/signup', { email, password }))) return
  const { generateTotpCode } = await import(path.join(world.app.dir, 'src/sedim/auth/core/totp.ts'))
  const setups = await Promise.all([1, 2].map(() => browser.copy().post('/auth/totp/setup')))
  const tries = await Promise.all(
    setups.filter(ok).map(async ({ body }) => ({
      answer: await browser.copy().post('/auth/totp/enable', { setupToken: body.setupToken, code: generateTotpCode(body.secret) }),
    })),
  )
  if (won(tries).length > 1) world.broken('2FA is turned on once', email)
  const codes = won(tries)[0]?.answer.body.backupCodes
  if (!codes) return
  let pending = world.visitor()
  const first = await world.insist(() => {
    pending = world.visitor()
    return pending.post('/auth/login', { email, password })
  })
  if (first.status === 0) return
  if (first.body.requiresTotp !== true) return world.broken('2FA is asked for', { email, first })
  const uses = await Promise.all([1, 2, 3].map(async () => ({ answer: await pending.copy().post('/auth/totp/backup', { code: codes[0] }) })))
  if (won(uses).length > 1) world.broken('a backup code works once', email)
  if (won(uses).length + unclear(uses).length === 0) world.broken('the backup codes that were shown work', { email, uses, tries: tries.map(t => t.answer.status) })
}

/** Two people want the same new address. */
async function changeEmail(world: World): Promise<void> {
  const target = `${world.unique('wanted')}@example.com`
  const password = 'correct horse battery'
  const tries = await Promise.all(
    [1, 2].map(async () => {
      const [browser, email] = [world.visitor(), `${world.unique('mover')}@example.com`]
      if (!ok(await browser.post('/auth/signup', { email, password }))) return []
      const known = world.tokens(target).length
      if (!ok(await browser.post('/auth/email/change', { email: target, password }))) return []
      const token = await world.token(target, known)
      return token ? Promise.all([1, 2].map(async () => ({ answer: await browser.copy().get(`/auth/email/change/confirm?token=${token}`) }))) : []
    }),
  )
  if (won(tries.flat()).length > 1) world.broken('an address belongs to one account', { target, tries })
}

type Member = { userId: string; role: string }
const myTeams = async (person: Person): Promise<{ id: string; name: string; role: string }[]> => (await person.browser.get('/auth/teams')).body?.teams ?? []

/** `work` returns false if a request got no answer, or its email did not come. Both may still happen much later, so these keys are left alone from then on. */
async function alone(keys: string[], work: () => Promise<boolean>): Promise<void> {
  if (keys.some(key => locks.has(key))) return
  for (const key of keys) locks.add(key)
  if (await work()) keys.forEach(key => locks.delete(key))
}

async function createTeam(world: World): Promise<void> {
  const person = world.pick(world.cast)
  const name = `${world.unique('team ')}.`
  world.note('creating a team', { name, person: person.id })
  const answer = await person.browser.post('/auth/teams/create', { name })
  world.note('created a team', { name, person: person.id, status: answer.status })
  if (ok(answer)) teams.push(answer.body.team.id)
}

async function join(world: World): Promise<void> {
  const boss = world.pick(world.cast)
  const team = world.pick((await myTeams(boss)).filter(t => t.role !== 'member'))
  const guest = world.pick(world.cast.filter(p => p !== boss))
  if (!team) return
  await alone([`${team.id}:${guest.id}`], async () => {
    const known = world.tokens(guest.email, team.name).length
    // without an answer it may still happen, and then it replaces the next invitation
    const invited = await boss.browser.post('/auth/teams/invite', { teamId: team.id, email: guest.email })
    world.note('invited', { team: team.id, person: guest.id, by: boss.id, known, status: invited.status, error: invited.body?.error })
    if (!ok(invited)) return invited.status !== 0
    const token = await world.token(guest.email, known, team.name)
    world.note('invitation arrived', { team: team.id, person: guest.id, token })
    // a late email must not be taken for that of the next invitation
    if (!token) return false
    const enter = () => world.insist(() => guest.browser.copy().post('/auth/teams/join', { token }))
    const answers = await Promise.all([enter(), enter()])
    world.note('join team', { team: team.id, person: guest.id, answers: answers.map(x => x.status) })
    const joined = answers.find(ok)?.body.teamId
    if (joined && joined !== team.id) return true
    const list = await world.insist(() => guest.browser.get('/auth/teams'))
    if (!ok(list)) return false
    const isIn = list.body.teams.some((t: { id: string }) => t.id === team.id)
    if (joined && !isIn) world.broken('who joined a team is in it', { team, guest: guest.email, answers })
    if (!joined && !isIn && answers.some(a => a.body?.error === 'token-invalid')) world.broken('an invitation is not lost', { team, guest: guest.email, answers })
    return true
  })
}

/** The owner hands the team to two people at the same moment, and one of them leaves. */
async function handOver(world: World): Promise<void> {
  const owner = world.pick(world.cast)
  const team = world.pick((await myTeams(owner)).filter(t => t.role === 'owner'))
  if (!team) return
  const members: Member[] = (await owner.browser.get(`/auth/teams/members?teamId=${team.id}`)).body?.members ?? []
  const others = members.filter(m => m.userId !== owner.id)
  const [a, b] = [world.pick(others), world.pick(others)]
  if (!a || !b) return
  const leaver = world.random() < 0.5 ? world.cast.find(p => p.id === a.userId) : undefined
  const give = (to: Member) => owner.browser.copy().post('/auth/teams/role', { teamId: team.id, userId: to.userId, role: 'owner' })
  await alone([`${team.id}:${a.userId}`], async () => {
    const answers = await Promise.all([give(a), give(b), leaver?.browser.copy().post('/auth/teams/remove', { teamId: team.id, userId: leaver.id })])
    world.note('hand over', { team: team.id, from: owner.id, to: [a.userId, b.userId], leaver: leaver?.id, answers: answers.map(x => [x?.status, x?.body?.error]) })
    return answers.every(x => x?.status !== 0)
  })
}

async function leaveTeam(world: World): Promise<void> {
  const person = world.pick(world.cast)
  const team = world.pick(await myTeams(person))
  if (!team) return
  await alone([`${team.id}:${person.id}`], async () => {
    const answer = await person.browser.copy().post('/auth/teams/remove', { teamId: team.id, userId: person.id })
    world.note('leave team', { team: team.id, role: team.role, person: person.id, status: answer.status })
    if (!ok(answer)) return answer.status !== 0
    const list = await world.insist(() => person.browser.get('/auth/teams'))
    const still = ok(list) && list.body.teams.find((t: { id: string }) => t.id === team.id)
    if (!still) return true
    // when the new owner leaves at the same moment and nobody else is in it, the team stays with the old one
    const members: Member[] = (await world.insist(() => person.browser.get(`/auth/teams/members?teamId=${team.id}`))).body?.members ?? []
    if (still.role !== 'owner' || members.some(m => m.userId !== person.id)) world.broken('who left a team is out', { before: team, still, members, person: person.id })
    return true
  })
}

async function check(world: World): Promise<void> {
  for (const { email, passwords, exists, logins } of accounts) {
    const works: string[] = []
    for (const password of passwords) if (ok((await tryLogin(world, email, password)).answer)) works.push(password)
    if (works.length > 1 || (exists && works.length === 0)) world.broken('an account has one password that works', { email, passwords, works })
    for (const { browser, password, ended } of logins) {
      const isOpen = ok(await browser.get('/auth/session'))
      if (isOpen && ended === true) world.broken('an ended session stays ended', { email, password, works })
      if (!isOpen && ended === false) world.broken('nobody is signed out without a reason', { email, password, works })
      if (isOpen && ended === 'maybe' && !works.includes(password)) world.broken('a new password ends the sessions of the old one', { email, password, works })
    }
  }
  for (const { email, ids } of magic) if (ids.size > 1) world.broken('one address gets one account', { email, ids: [...ids] })
  const seen = new Map<string, Person>()
  for (const person of world.cast) for (const { id } of await myTeams(person)) seen.set(id, person)
  for (const teamId of new Set([...teams, ...seen.keys()])) {
    const members: Member[] = (await seen.get(teamId)?.browser.get(`/auth/teams/members?teamId=${teamId}`))?.body.members ?? []
    if (members.filter(m => m.role === 'owner').length !== 1) world.broken('a team has one owner', { teamId, members })
  }
  console.log(`auth: checked ${accounts.length} accounts, ${accounts.flatMap(a => a.logins).length} sessions, ${teams.length} teams`)
}

export const auth: Rules = {
  setup: async world => {
    for (let i = 0; i < 4; i++) await signup(world)
    for (let i = 0; i < 4; i++) await createTeam(world)
  },
  actions: {
    signup: [2, signup],
    login: [2, login],
    'change password': [3, changePassword],
    'reset password': [3, resetPassword],
    logout: [2, logout],
    'magic link': [2, magicLink],
    '2FA': [2, twoFactor],
    'change email': [1, changeEmail],
    'create team': [1, createTeam],
    'join team': [6, join],
    'hand over team': [5, handOver],
    'leave team': [2, leaveTeam],
  },
  check,
}
