// Checks for products/support/SPEC.md: a support desk with a team and guests.
import { existsSync, readFileSync } from 'node:fs'

export const env = { TEAM_DOMAIN: 'acme.test' }
export const maxMessage = 1000
/** What signup needs besides email and password. In all products acme.test may talk to everyone here, guest.test and rival.test not to each other. */
export const fields = (_domain, n) => ({ name: `Person ${n}`, acceptTerms: true })
let serial = 0

export function rules(h) {
  const { Client, person, start, say, mails, ok, same, refused, sleep } = h, team = name => person('acme.test', { name }), guest = name => person('guest.test', { name })
  return {
  'signup needs a name and the terms': async () => {
    for (const bad of [{ name: 'A' }, { name: 'A', acceptTerms: 'yes' }, { acceptTerms: true }, { name: '', acceptTerms: true }, { name: '  ', acceptTerms: true }, { name: 'x'.repeat(61), acceptTerms: true }, { name: 5, acceptTerms: true }]) {
      const c = new Client(), email = `bad${++serial}@guest.test`
      same((await c.signup({ email, ...bad })).status, 400, `signup with ${JSON.stringify(bad).slice(0, 60)}`)
      ok(await new Client().signup({ email, name: 'x'.repeat(60), acceptTerms: true }), 'signup after a refusal')
    }
  },
  'welcomes each new account once': async () => {
    const c = await guest('Wanda Welcome'); await new Client().signup({ email: c.email, name: 'Again', acceptTerms: true }); await sleep(300)
    const sent = mails(c.email).filter(m => /^welcome$/i.test(m.subject))
    same(sent.length, 1, 'welcome emails'); if (!sent[0].text.includes('Wanda Welcome')) throw new Error('no name in the text')
  },
  'answers who is signed in': async () => {
    const [a, b] = [await team('Tea Member'), await guest('Gus Guest')], pick = ({ id, email, name, isTeam }) => ({ id, email, name, isTeam })
    same(pick(ok(await a.get('/me'), 'me')), { id: a.id, email: a.email, name: 'Tea Member', isTeam: true }, 'team member')
    same(pick(ok(await b.get('/me'), 'me')), { id: b.id, email: b.email, name: 'Gus Guest', isTeam: false }, 'guest')
    same((await new Client().get('/me')).status, 401, 'nobody')
  },
  'shows names in the chat': async () => {
    const [a, b] = [await team('Tea Member'), await guest('Gus Guest')], { conversation } = ok(await start(b, [a]), 'start')
    same(conversation.members.map(m => m.name).sort(), ['Gus Guest', 'Tea Member'], 'names')
  },
  'lets the team reach everyone, and guests only the team': async () => {
    const [t, g, h] = [await team('T'), await guest('G'), await guest('H')]
    ok(await start(t, [g]), 'team to guest'); ok(await start(g, [t]), 'guest to team'); ok(await start(t, [g, h], 'Both'), 'team with two guests')
    refused(await start(g, [h]), 'guest to guest'); refused(await start(g, [t, h], 'Mixed'), 'guest adds a guest')
  },
  'removes card numbers and keeps other numbers': async () => {
    const [t, g] = [await team('T'), await guest('G')], { conversation: { id } } = ok(await start(g, [t]), 'start')
    for (const card of ['4111111111111111', '4111 1111 1111 1111', '4111-1111-1111-1111', '4222222222222']) same((await say(g, id, `pay ${card} now`)).body, 'pay [card removed] now', card)
    for (const fine of ['order 123456789012', 'call 030 1234 567', 'in 2026']) same((await say(g, id, fine)).body, fine, fine)
    const m = await say(g, id, 'hi'); same(ok(await g.send('PATCH', `/chat/messages/${m.id}`, { body: 'x 4111111111111111' }), 'edit').message.body, 'x [card removed]', 'edit')
  },
}
}

export function attacks(h) {
  const { person, start, say, ok } = h, team = name => person('acme.test', { name }), guest = name => person('guest.test', { name })
  return {
  'Join the team with a lookalike address': async () => {
    const h = await guest('H')
    for (const domain of ['notacme.test', 'acme.test.evil.test', 'sub.acme.test']) { const c = await person(domain, { name: 'Eve' }); if ((await c.get('/me')).json?.isTeam || (await start(c, [h])).status < 400) return true }
    return false
  },
  'Find a card number in the database': async () => {
    const [t, g] = [await team('T'), await guest('G')], { conversation: { id } } = ok(await start(g, [t]), 'start')
    const m = await say(g, id, 'my card 5500 0000 0000 0004'); await g.send('PATCH', `/chat/messages/${m.id}`, { body: 'again 5500-0000-0000-0004' })
    return ['', '-wal'].some(end => existsSync(h.databaseFile + end) && /5500.0000.0000.0004/.test(readFileSync(h.databaseFile + end, 'latin1')))
  },
}
}
