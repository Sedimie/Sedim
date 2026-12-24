// Two people sign up, talk and sign out, over HTTP against a running app with auth and chat.
// Usage: tsx chat-flow.ts <auth url> <chat url>
import assert from 'node:assert/strict'

const [AUTH, CHAT] = process.argv.slice(2) as [string, string]
const run = `${Date.now()}${process.pid}`

async function person(name: string) {
  const email = `${name}${run}@example.com`
  const jar = new Map<string, string>()
  const cookie = () => [...jar].map(([key, value]) => `${key}=${value}`).join('; ')
  let csrf = ''
  async function call(method: string, url: string, body?: unknown) {
    const res = await fetch(url, {
      method,
      headers: { cookie: cookie(), 'x-csrf-token': csrf, 'content-type': 'application/json' },
      ...(method !== 'GET' && { body: JSON.stringify(body ?? {}) }),
    })
    for (const line of res.headers.getSetCookie()) {
      const [key, value] = line.split(';')[0]!.split(/=(.*)/s) as [string, string]
      jar.set(key, value)
    }
    return { status: res.status, body: (await res.json()) as any }
  }
  csrf = (await call('GET', `${AUTH}/csrf-token`)).body.token
  assert.equal((await call('POST', `${AUTH}/signup`, { email, password: 'correct horse battery' })).status, 201)

  const events: any[] = []
  const stream = { ended: false }
  const res = await fetch(`${CHAT}/events`, { headers: { cookie: cookie() } })
  assert.equal(res.headers.get('content-type'), 'text/event-stream')
  void (async () => {
    const decoder = new TextDecoder()
    for await (const part of res.body!) {
      for (const line of decoder.decode(part).split('\n')) if (line.startsWith('data: {"')) events.push(JSON.parse(line.slice(6)))
    }
    stream.ended = true
  })().catch(() => (stream.ended = true))
  return { email, events, stream, call, chat: (method: string, path: string, body?: unknown) => call(method, CHAT + path, body) }
}

async function until(what: string, check: () => boolean, ms = 3000) {
  for (const end = Date.now() + ms; !check(); await new Promise(r => setTimeout(r, 25))) assert(Date.now() < end, `timed out: ${what}`)
}

const [ann, ben, eve] = [await person('ann'), await person('ben'), await person('eve')]
const { conversation } = (await ann.chat('POST', '/conversations', { emails: [ben.email] })).body
const at = `/conversations/${conversation.id}`
assert.deepEqual(conversation.members.map((m: { name: string }) => m.name).sort(), [`ann${run}`, `ben${run}`])

const sent = (await ann.chat('POST', `${at}/messages`, { body: 'Hallo <b>Ben</b> 👋', clientId: 'flow-client-1' })).body.message
await until('live message', () => ben.events.some(e => e.message?.body === 'Hallo <b>Ben</b> 👋'))
assert.equal((await ann.chat('POST', `${at}/messages`, { body: 'Hallo', clientId: 'flow-client-1' })).body.message.id, sent.id)

await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? ann : ben).chat('POST', `${at}/messages`, { body: `${i}`, clientId: `flow-many-${i}` })))
const { messages } = (await ben.chat('GET', `${at}/messages`)).body
assert.deepEqual(messages.map((m: { seq: number }) => m.seq), Array.from({ length: 21 }, (_, i) => i + 1))

// ben's own message could be the last of those, and answering counts as reading, so ann sends one more
assert.equal((await ann.chat('POST', `${at}/messages`, { body: 'last', clientId: 'flow-client-3' })).body.message.seq, 22)
assert.equal((await ben.chat('POST', `${at}/read`, { seq: 22 })).status, 200)
await until('read mark', () => ann.events.some(e => e.type === 'read' && e.seq === 22))
assert.equal((await ann.chat('PATCH', `/messages/${sent.id}`, { body: 'edited' })).body.message.body, 'edited')
assert.equal((await ann.chat('DELETE', `/messages/${sent.id}`)).status, 200)
await until('deletion', () => ben.events.some(e => e.type === 'message-changed' && e.message.deletedAt))

for (const [method, path] of [['GET', at], ['GET', `${at}/messages`], ['DELETE', `/messages/${sent.id}`]] as const) {
  assert.equal((await eve.chat(method, path)).status, 404)
}
assert.equal(eve.events.length, 0)

assert.equal((await ben.chat('POST', '/blocks', { userId: conversation.members.find((m: { name: string }) => m.name.startsWith('ann')).userId })).status, 200)
assert.equal((await ann.chat('POST', `${at}/messages`, { body: 'x', clientId: 'flow-client-2' })).body.error, 'blocked')

await ben.call('POST', `${AUTH}/logout`)
await until('stream ends after sign-out', () => ben.stream.ended, 30_000)
console.log('all chat flows work')
process.exit(0)
