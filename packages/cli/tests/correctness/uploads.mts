// What must always be true for uploads. The numbers at the actions say how often each one is picked.
import { type Answer, ok, type Person, type Rules, type World } from './world.mts'

/** What one person can have, see app.mts. Small, so people run into it all the time. */
export const MOST_BYTES = 20_000

interface Known {
  id: string
  owner: Person
  kind: 'file' | 'open'
  text: string
  state: 'there' | 'maybe' | 'removed'
}
const known: Known[] = []
/** Everything that was ever asked for, so nothing else can show up. */
const texts = new Map<string, string>()
let refused = 0
let cutOff = 0

const at = (id: string) => `/uploads/${id}`
/** To the bucket, or to the app. */
async function send(world: World, { browser }: Person, { file, direct }: { file: { id: string }; direct: { url: string; headers: Record<string, string> } | null }, text: string): Promise<Answer> {
  if (!direct) return browser.copy().request('PUT', at(file.id), text)
  const status = await fetch(direct.url, { method: 'PUT', headers: direct.headers, body: text, signal: AbortSignal.timeout(world.random() < 0.1 ? 5 : 10_000) }).then(r => r.status, () => 0)
  return { status: status === 412 ? 200 : status >= 500 ? 0 : status, body: null }
}
/** The bytes, also after a redirect to the bucket. */
async function read(world: World, { browser }: Person, id: string): Promise<Answer> {
  return world.insist(async () => {
    const address = (await world.app.address()) + at(id)
    const response = await fetch(address, { headers: browser.identity(), signal: AbortSignal.timeout(20_000) }).catch(() => null)
    if (!response || response.status >= 500) return { status: 0, body: null }
    return { status: response.status, body: await response.text().catch(() => null) }
  })
}

async function upload(world: World): Promise<void> {
  const owner = world.pick(world.cast)
  const text = `bytes of ${world.unique('upload')} `.padEnd(100 + Math.floor(world.random() * 900), 'x')
  const kind = world.random() < 0.5 ? 'open' : 'file'
  const start = () => owner.browser.copy().post('/uploads', { kind, name: 'a.txt', type: 'text/plain', size: text.length })
  // sometimes many at the same moment, which together can be more than there is room for
  const answers = await Promise.all(world.random() < 0.2 ? [start(), start(), start()] : [start()])
  for (const { status, body } of answers) {
    if (status === 409) refused++
    if (status !== 200) continue
    const { id } = body.file
    texts.set(id, text)
    if (world.random() < 0.03) continue // closes the page
    const sent = await world.insist(() => send(world, owner, body, text))
    const file: Known = { id, owner, kind, text, state: 'maybe' }
    known.push(file)
    const done = await world.insist(() => owner.browser.copy().post(`${at(id)}/done`))
    world.note('upload', { id, sent: sent.status, done: done.status })
    if (ok(done)) file.state = 'there'
    // the server ended while it wrote the file. Nobody saw it, and the browser starts anew
    else if (done.body?.error === 'wrong-size') cutOff++
    else world.broken('an upload can be tried again until it arrives', { id, sent, done })
  }
}

async function remove(world: World): Promise<void> {
  const file = world.pick(known.filter(f => f.state === 'there'))
  if (!file) return
  file.state = 'maybe'
  const { browser } = file.owner
  const press = () => world.insist(() => browser.copy().request('DELETE', at(file.id)))
  const answers = await Promise.all(world.random() < 0.3 ? [press(), press()] : [press()])
  world.note('remove', { id: file.id, status: answers.map(a => a.status) })
  if (answers.every(ok)) file.state = 'removed'
  else world.broken('a file can be removed', { id: file.id, answers })
}

async function look(world: World): Promise<void> {
  const file = world.pick(known)
  if (!file) return
  const { state } = file
  const person = world.pick(world.cast)
  const answer = await read(world, person, file.id)
  const mayRead = person === file.owner || file.kind === 'open'
  if (answer.status === 200 && !mayRead) world.broken('a private file is only for its owner', { id: file.id, person: person.id })
  if (answer.status === 200 && answer.body !== file.text) world.broken('a file is never half there', { id: file.id, found: String(answer.body).slice(0, 80) })
  if (answer.status === 200 && state === 'removed') world.broken('a removed file is gone', { id: file.id })
  if (answer.status !== 200 && mayRead && state === 'there' && file.state === 'there') world.broken('a finished file can be read', { id: file.id, answer })
}

export const uploads: Rules = {
  actions: { upload: [10, upload], remove: [5, remove], read: [6, look] },

  async check(world) {
    for (const person of world.cast) {
      const all: { id: string; size: number }[] = []
      for (let next: string | null = ''; next !== null; ) {
        const { body } = await world.insist(() => person.browser.get(`/uploads${next && `?before=${next}`}`))
        all.push(...body.files)
        next = body.next
      }
      const ids = new Set(all.map(f => f.id))
      if (ids.size !== all.length) world.broken('a file is listed once', { person: person.id })
      const bytes = all.reduce((sum, f) => sum + f.size, 0)
      if (bytes > MOST_BYTES) world.broken('nobody has more than the limit', { person: person.id, bytes })
      for (const { id } of all) if (known.find(f => f.id === id)?.owner !== person) world.broken('the list has only own, finished files', { person: person.id, id })
      for (const file of known.filter(f => f.owner === person && f.state !== 'maybe')) {
        if (ids.has(file.id) !== (file.state === 'there')) world.broken('the list has what was finished and not removed', { id: file.id, state: file.state })
        const own = await read(world, person, file.id)
        if (file.state === 'there' ? own.body !== file.text : own.status !== 404) world.broken('a finished file stays, and a removed one is gone', { id: file.id, state: file.state, status: own.status })
        const other = await read(world, world.pick(world.cast.filter(p => p !== person)), file.id)
        if ((other.status === 200) !== (file.state === 'there' && file.kind === 'open')) world.broken('others read only what is open', { id: file.id, kind: file.kind, status: other.status })
      }
    }
    const count = (state: Known['state']) => known.filter(f => f.state === state).length
    console.log(`uploads: ${count('there')} files, ${count('removed')} removed, ${texts.size - known.length} left behind, ${refused} times no room, ${cutOff} cut off`)
  },
}
