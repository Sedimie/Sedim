// What must always be true for chat. The numbers at the actions say how often each one is picked.
import { type Answer, ok, type Person, type Rules, sleepUntil, type World } from './world.mts'

interface Sent {
  conversation: string
  sender: Person
  id: string
  body: string
  file?: string
  isDeleted: boolean
  busy: boolean
}
interface Shown {
  id: string
  seq: number
  senderId: string
  clientId: string
  body: string
  deletedAt: string | null
  files: { id: string }[]
}

/** Nobody leaves this one, so everybody has to see every message in it. */
let forum = ''
const directs = new Map<string, { id: string; people: [Person, Person] }>()
const groups: { id: string; people: Person[] }[] = []
const sent: Sent[] = []
const followers: Follower[] = []

/** An open chat window: it follows the stream, and loads what it missed when it connects or sees a gap. */
class Follower {
  seen = new Map<number, Shown>()
  isOver = false
  isOpen = false
  constructor(
    private world: World,
    private person: Person,
  ) {
    void this.follow()
  }
  get last() {
    return Math.max(0, ...this.seen.keys())
  }
  private async load(): Promise<void> {
    for (const message of await readAll(this.world, this.person, forum, this.last)) this.seen.set(message.seq, message)
  }
  private async follow(): Promise<void> {
    while (!this.isOver) {
      try {
        const response = await fetch(`${await this.world.app.address()}/chat/events`, { headers: this.person.browser.identity() })
        const decoder = new TextDecoder()
        let rest = ''
        for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
          const blocks = (rest + decoder.decode(part, { stream: true })).split('\n\n')
          rest = blocks.pop()!
          for (const block of blocks) {
            if (block.includes('event: ready')) {
              await this.load()
              this.isOpen = true
            } else if (block.startsWith('data: ')) {
              const { type, message } = JSON.parse(block.slice(6))
              if (type !== 'message' || message.conversationId !== forum) continue
              if (message.seq > this.last + 1) await this.load()
              this.seen.set(message.seq, message)
            }
          }
        }
      } catch {
        // the server is gone
      }
      this.isOpen = false
      await sleepUntil(() => false, 50)
    }
  }
}

const at = (id: string) => `/chat/conversations/${id}`

async function readAll(world: World, person: Person, id: string, after = 0): Promise<Shown[]> {
  const all: Shown[] = []
  for (;;) {
    const answer = await world.insist(() => person.browser.get(`${at(id)}/messages?after=${all.at(-1)?.seq ?? after}`))
    if (!ok(answer)) return all
    all.push(...answer.body.messages)
    if (answer.body.messages.length === 0) return all
  }
}

async function send(world: World): Promise<void> {
  const direct = world.random() < 0.3 ? world.pick([...directs.values()]) : undefined
  const conversation = direct?.id ?? forum
  const sender = world.pick(direct?.people ?? world.cast)
  const [body, clientId] = [world.unique('text '), world.unique('client-')]
  let file: string | undefined
  if (world.random() < 0.3) {
    const upload = await world.insist(() => sender.browser.request('POST', `${at(conversation)}/files`, `bytes of ${body}`, { headers: { 'x-file-name': 'a.txt' } }))
    if (!ok(upload)) return world.broken('a file can be uploaded', upload)
    file = upload.body.file.id
  }
  const press = () => world.insist(() => sender.browser.copy().post(`${at(conversation)}/messages`, { body, clientId, ...(file && { files: [file] }) }))
  // an impatient person, or a phone that tries again on another network
  const answers = await Promise.all(world.random() < 0.4 ? [press(), press(), press()] : [press()])
  world.note('send', { body, clientId, file, answers: answers.map(a => [a.status, a.body?.message?.seq ?? a.body]) })
  if (answers.some(a => !ok(a))) return world.broken('a message can be sent again until it arrives', { body, file, answers })
  if (new Set(answers.map(a => a.body.message.id)).size > 1) world.broken('a message sent twice is stored once', { body, answers })
  sent.push({ conversation, sender, id: answers[0]!.body.message.id, body, ...(file && { file }), isDeleted: false, busy: false })
}

async function change(world: World, act: (message: Sent) => Promise<void>): Promise<void> {
  const message = world.pick(sent.filter(m => !m.busy && !m.isDeleted))
  if (!message) return
  message.busy = true
  await act(message)
  message.busy = false
}
const edit = (world: World) =>
  change(world, async message => {
    const body = world.unique('edited ')
    const answer = await world.insist(() => message.sender.browser.request('PATCH', `/chat/messages/${message.id}`, { body }))
    if (!ok(answer)) return world.broken('a message can be edited', answer)
    message.body = body
  })
/** Edited and deleted at the same moment. Deleted has to win. */
const remove = (world: World) =>
  change(world, async message => {
    const url = `/chat/messages/${message.id}`
    const [answer] = await Promise.all([
      world.insist(() => message.sender.browser.request('DELETE', url)),
      message.sender.browser.copy().request('PATCH', url, { body: 'too late' }),
    ])
    if (!ok(answer)) return world.broken('a message can be deleted', answer)
    message.isDeleted = true
  })

/** Both people open the same conversation at the same moment. */
async function openDirect(world: World): Promise<void> {
  const a = world.pick(world.cast)
  const b = world.pick(world.cast.filter(p => p !== a))
  const open = (me: Person, other: Person) => world.insist(() => me.browser.copy().post('/chat/conversations', { emails: [other.email] }))
  const answers = await Promise.all([open(a, b), open(b, a), open(a, b)])
  if (answers.some(x => !ok(x))) return world.broken('a conversation can be opened', answers)
  const key = [a.id, b.id].sort().join()
  const ids = new Set([...answers.map(x => x.body.conversation.id), ...(directs.has(key) ? [directs.get(key)!.id] : [])])
  if (ids.size > 1) world.broken('two people have one conversation', [...ids])
  directs.set(key, { id: [...ids][0]!, people: [a, b] })
}

/** The owner and others leave at the same moment. Somebody has to become the owner. */
async function leaveGroup(world: World): Promise<void> {
  const people = [...world.cast].sort((a, b) => a.id.localeCompare(b.id)).slice(0, 5)
  const owner = world.pick(people)
  const others = people.filter(p => p !== owner)
  const answer: Answer = await owner.browser.post('/chat/conversations', { title: 'Group', emails: others.map(p => p.email) })
  if (!ok(answer)) return
  const { id } = answer.body.conversation
  const leavers = [owner, ...others.slice(0, Math.floor(world.random() * 3))]
  const leave = (person: Person) => world.insist(() => person.browser.copy().request('DELETE', `${at(id)}/members/${person.id}`))
  const answers = await Promise.all(leavers.map(leave))
  world.note('leave', { id, leavers: leavers.map(p => p.id), answers: answers.map(a => a.status) })
  groups.push({ id, people: people.filter(p => !leavers.includes(p)) })
}

async function read(world: World): Promise<void> {
  const seq = Math.floor(world.random() * sent.length)
  await world.pick(world.cast).browser.post(`${at(forum)}/read`, { seq })
}

async function check(world: World): Promise<void> {
  const places = [{ id: forum, people: world.cast }, ...directs.values()]
  for (const { id, people } of places) {
    const expected = sent.filter(m => m.conversation === id)
    for (const person of people) {
      const shown = await readAll(world, person, id)
      const { conversation } = (await person.browser.get(at(id))).body
      const byId = new Map(shown.map(m => [m.id, m]))
      const numbers = shown.map(m => m.seq)
      const missing = Array.from({ length: conversation.lastSeq }, (_, i) => i + 1).filter(n => !numbers.includes(n))
      if (missing.length > 0) world.broken('message numbers have no gaps', { id, missing })
      if (new Set(numbers).size !== numbers.length) world.broken('every message has its own number', { id })
      if (new Set(shown.map(m => m.senderId + m.clientId)).size !== shown.length) world.broken('a message sent twice is stored once', { id })
      if (conversation.unread > shown.length || (conversation.lastSeq > 0 && !conversation.lastMessage)) world.broken('the list shows the newest message', conversation)
      for (const message of expected) {
        const found = byId.get(message.id)
        if (!found) world.broken('no message is lost', { person: person.id, message: message.body })
        else if (message.isDeleted ? !found.deletedAt || found.body !== '' : found.body !== message.body) world.broken('a message has its latest text', { message: message.body, found })
        else if (!message.isDeleted && message.file) {
          const file = await person.browser.get(`/chat/files/${message.file}`)
          if (found.files[0]?.id !== message.file || !String(file.body).startsWith('bytes of ')) world.broken('a message keeps its file', { found, file })
        }
      }
    }
  }
  for (const { id, people } of groups) {
    const { conversation } = (await people[0]!.browser.get(at(id))).body
    const owners = conversation?.members.filter((m: { role: string }) => m.role === 'owner') ?? []
    if (owners.length !== 1) world.broken('a group has one owner', { id, members: conversation?.members })
  }

  // the windows that were open the whole time
  await sleepUntil(() => followers.every(f => f.isOpen), 10_000)
  const count = followers.map(f => f.seen.size)
  const final = await world.cast[0]!.browser.post(`${at(forum)}/messages`, { body: 'the last one', clientId: 'final' })
  const { seq } = final.body.message
  await sleepUntil(() => followers.every(f => f.last >= seq), 5000)
  for (const [i, follower] of followers.entries()) {
    follower.isOver = true
    const missing = Array.from({ length: seq }, (_, n) => n + 1).filter(n => !follower.seen.has(n))
    if (missing.length > 0) world.broken('an open window gets every message', { missing, had: count[i] })
  }
  console.log(`chat: checked ${sent.length} messages, ${directs.size} conversations of two, ${groups.length} groups, ${followers.length} open windows`)
}

export const chat: Rules = {
  setup: async world => {
    const [owner, ...others] = world.cast
    forum = (await owner!.browser.post('/chat/conversations', { title: 'Forum', emails: others.map(p => p.email) })).body.conversation.id
    await openDirect(world)
    followers.push(new Follower(world, others[0]!), new Follower(world, others[1]!))
  },
  actions: {
    send: [12, send],
    edit: [2, edit],
    delete: [1, remove],
    read: [2, read],
    'open a conversation': [2, openDirect],
    'leave a group': [4, leaveGroup],
  },
  check,
}
