// What must always be true for notifications. The numbers at the actions say how often each one is picked.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { sleep } from './app.mts'
import { ok, type Person, type Rules, type World } from './world.mts'

interface Shown {
  id: string
  title: string
  createdAt: string
  readAt: string | null
}
/** What the server confirmed, and what it was only asked for. */
const sent: { ref: string; to: Person[] }[] = []
const asked = new Map<string, Person[]>()
const read: { person: Person; id: string }[] = []
/** The last answer to each person who turned the quiet ones on or off. */
const wantsQuiet = new Map<Person, boolean>()
const busy = new Set<Person>()

const deviceOf = (person: Person) => `https://fcm.googleapis.com/fcm/send/${person.id}`
// any valid key will do, because nothing is encrypted here
const keys = { p256dh: `B${'A'.repeat(86)}`, auth: 'A'.repeat(22) }

async function send(world: World): Promise<void> {
  const ref = world.unique('note')
  const to = world.cast.filter(() => world.random() < 0.5)
  if (to.length === 0) return
  asked.set(ref, to)
  const ask = () => world.visitor().post('/notify', { kind: 'note', to: to.map(p => p.id), ref })
  // sometimes the same request twice at the same moment, and sometimes again until there is an answer
  const answers = await Promise.all(world.random() < 0.3 ? [ask(), ask()] : [world.random() < 0.5 ? world.insist(ask) : ask()])
  world.note('notify', { ref, to: to.map(p => p.id), status: answers.map(a => a.status) })
  if (answers.some(ok)) sent.push({ ref, to })
}

async function readSome(world: World): Promise<void> {
  const person = world.pick(world.cast)
  const { status, body } = await person.browser.copy().get('/notifications')
  if (status !== 200) return
  const some = (body.notifications as Shown[]).filter(() => world.random() < 0.2)
  if (some.length === 0) return
  const answer = await person.browser.copy().post('/notifications/read', { ids: some.map(n => n.id) })
  if (ok(answer)) for (const { id } of some) read.push({ person, id })
}

/** One after the other for each person, so it is clear which answer was the last. */
async function choose(world: World): Promise<void> {
  const person = world.pick(world.cast)
  if (busy.has(person)) return
  busy.add(person)
  const on = world.random() < 0.5
  const answer = await world.insist(() => person.browser.copy().post('/notifications/settings', { kind: 'quiet', channel: 'inbox', on }))
  if (ok(answer)) wantsQuiet.set(person, on)
  else world.broken('a setting can be changed', answer)
  busy.delete(person)
}

async function inboxOf(world: World, person: Person): Promise<{ all: Shown[]; unread: number }> {
  const all: Shown[] = []
  for (let next = ''; ; ) {
    const { body } = await world.insist(() => person.browser.get(`/notifications${next && `?before=${next}`}`))
    all.push(...body.notifications)
    if (body.next === null) return { all, unread: body.unread }
    next = body.next
  }
}

const pushesOf = (world: World): { endpoint: string; notice: { title: string } }[] => {
  const file = path.join(world.app.data, 'push.log')
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
}

export const notifications: Rules = {
  setup: async world => {
    for (const person of world.cast) {
      const answer = await person.browser.post('/notifications/push', { subscription: { endpoint: deviceOf(person), keys } })
      if (!ok(answer)) world.broken('push can be turned on', answer)
    }
  },
  actions: { send: [10, send], read: [3, readSome], 'change a setting': [2, choose] },

  async check(world) {
    for (const person of world.cast) {
      const { all, unread } = await inboxOf(world, person)
      // those about failed payments come from the module payments
      const titles = all.filter(n => n.kind !== 'payments.failed').map(n => n.title)
      if (new Set(titles).size !== titles.length) world.broken('a notification arrives once', { person: person.id, titles })
      for (const { ref, to } of sent) if (to.includes(person) && !titles.includes(ref)) world.broken('a confirmed notification is in the inbox', { person: person.id, ref })
      for (const title of titles) if (!asked.get(title)?.includes(person)) world.broken('nobody gets what was not for them', { person: person.id, title })
      if (unread !== all.filter(n => n.readAt === null).length) world.broken('the number of unread ones is right', { person: person.id, unread })
      for (const { id } of read.filter(r => r.person === person)) if (!all.find(n => n.id === id)?.readAt) world.broken('what was read stays read', { person: person.id, id })
      if (wantsQuiet.has(person)) {
        const { body } = await world.insist(() => person.browser.get('/notifications/settings'))
        const isOn = body.settings.find((s: { kind: string }) => s.kind === 'quiet').channels.find((c: { channel: string }) => c.channel === 'inbox').isOn
        if (isOn !== wantsQuiet.get(person)) world.broken('a setting stays as it was chosen', { person: person.id, isOn })
      }
    }

    // without jobs, the emails and pushes of a server that stops are lost, as the guide says
    const wanted = sent.flatMap(({ ref, to }) => to.map(person => ({ ref, person })))
    const missing = () => {
      const pushed = new Set(pushesOf(world).map(p => `${p.endpoint} ${p.notice.title}`))
      const mailed = new Map(world.cast.map(p => [p, new Set(world.app.mails(p.email).map(text => text.split('\n')[0]))]))
      return wanted.flatMap(({ ref, person }) => [
        ...(mailed.get(person)!.has(ref) ? [] : [{ by: 'email', ref, to: person.id }]),
        ...(pushed.has(`${deviceOf(person)} ${ref}`) ? [] : [{ by: 'push', ref, to: person.id }]),
      ])
    }
    if (world.modules.includes('jobs')) {
      for (const end = Date.now() + 60_000; missing().length > 0 && Date.now() < end; ) await sleep(500)
      for (const what of missing().slice(0, 5)) world.broken('with jobs, a confirmed email or push is not lost', what)
    }
    const pushes = pushesOf(world)
    const own = pushes.filter(p => asked.has(p.notice.title))
    const twice = own.length - new Set(own.map(p => p.endpoint + p.notice.title)).size
    if (world.modules.includes('chat') && pushes.length === own.length) world.broken('chat sends its push through notifications', { pushes: pushes.length })
    console.log(`notifications: ${sent.length} sent to ${wanted.length} people, ${own.length} pushes, ${twice} of those repeated, ${pushes.length - own.length} of the chat, ${missing().length} emails and pushes missing`)
  },
}
