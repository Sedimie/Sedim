// Checks for products/market/SPEC.md: a marketplace, where people need a listing before they can be contacted.
import { existsSync, readFileSync } from 'node:fs'

export const env = {}
export const maxMessage = 2000
export const fields = (_domain, n) => ({ displayName: `Person ${n}`, country: 'DE' })
/** acme.test sells something and may talk to everyone. The others have no listing. */
export async function settle(client, domain) {
  if (domain !== 'acme.test') return
  const r = await client.post('/listings', { title: 'Old lamp', priceCents: 500 })
  if (r.status !== 201) throw new Error(`listing: got ${r.status} ${r.text.slice(0, 120)}`)
}
const put = (h, who, title = 'Old lamp', priceCents = 500) => who.post('/listings', { title, priceCents }).then(r => h.ok(r, 'listing').listing)

export function rules(h) {
  const { Client, person, start, say, ok, same, refused, sleep } = h, buyer = more => person('guest.test', more)
  const seller = async more => { const c = await person('acme.test', more); c.listing = await put(h, c); return c }
  return {
    'signup needs a display name and a country': async () => {
      for (const bad of [{ displayName: 'Ann' }, { country: 'DE' }, { displayName: 'A', country: 'DE' }, { displayName: '   ', country: 'DE' }, { displayName: 'x'.repeat(31), country: 'DE' }, { displayName: 'Ann', country: 'FR' }, { displayName: 'Ann', country: 5 }, { displayName: ['Ann'], country: 'DE' }]) {
        const email = `bad${Math.random().toString(36).slice(2)}@guest.test`
        same((await new Client().signup({ email, ...bad })).status, 400, `signup with ${JSON.stringify(bad)}`)
        ok(await new Client().signup({ email, displayName: 'x'.repeat(30), country: 'CH' }), 'signup after a refusal')
      }
    },
    'puts up listings, newest first, and hides sold ones': async () => {
      const a = await buyer(), first = await put(h, a, 'Red bike', 12000); await sleep(1100); const second = await put(h, a, 'Blue bike', 9900)
      same([first.title, first.priceCents, first.sellerId, Boolean(first.sold)], ['Red bike', 12000, a.id, false], 'listing')
      const mine = async () => ok(await new Client().get('/listings'), 'list').listings.filter(l => l.sellerId === a.id).map(l => l.title)
      same(await mine(), ['Blue bike', 'Red bike'], 'order'); ok(await a.post(`/listings/${second.id}/sold`), 'sold'); same(await mine(), ['Red bike'], 'after the sale')
    },
    'refuses bad listings': async () => {
      const a = await buyer()
      for (const bad of [{ title: 'ab', priceCents: 5 }, { title: 'x'.repeat(81), priceCents: 5 }, { title: 'Lamp' }, { title: 'Lamp', priceCents: 0 }, { title: 'Lamp', priceCents: -5 }, { title: 'Lamp', priceCents: 1.5 }, { title: 'Lamp', priceCents: '5' }, { priceCents: 5 }]) same((await a.post('/listings', bad)).status, 400, JSON.stringify(bad).slice(0, 60))
      same((await new Client().post('/listings', { title: 'Lamp', priceCents: 5 })).status, 401, 'signed out')
    },
    'answers who is signed in': async () => {
      const a = await buyer({ displayName: 'Ann B', country: 'AT' }); await put(h, a); const l = await put(h, a); ok(await a.post(`/listings/${l.id}/sold`), 'sold')
      const { id, displayName, country, forSale } = ok(await a.get('/me'), 'me')
      same({ id, displayName, country, forSale }, { id: a.id, displayName: 'Ann B', country: 'AT', forSale: 1 }, 'me'); same((await new Client().get('/me')).status, 401, 'nobody')
    },
    'shows display names in the chat': async () => {
      const [a, b] = [await seller({ displayName: 'Sel Ler' }), await buyer({ displayName: 'Buy Er' })]
      same(ok(await start(b, [a]), 'start').conversation.members.map(m => m.name).sort(), ['Buy Er', 'Sel Ler'], 'names')
    },
    'connects people once one of them had a listing': async () => {
      const [a, b, c] = [await buyer(), await buyer(), await seller()]
      refused(await start(a, [b]), 'two buyers'); ok(await start(a, [c]), 'buyer to seller'); ok(await start(c, [b]), 'seller to buyer')
      const l = await put(h, b); ok(await b.post(`/listings/${l.id}/sold`), 'sold'); ok(await start(a, [b]), 'after a sold listing')
    },
    'hides email addresses, and refuses links': async () => {
      const [a, b] = [await seller(), await buyer()], { conversation: { id } } = ok(await start(b, [a]), 'start')
      same((await say(b, id, 'mail ann.b+1@mail.example.com or Bob@web.de now')).body, 'mail [email hidden] or [email hidden] now', 'addresses')
      for (const fine of ['5 @ 10 euro', 'http is a protocol', 'see you at 5']) same((await say(b, id, fine)).body, fine, fine)
      const m = await say(b, id, 'hi'); same(ok(await b.send('PATCH', `/chat/messages/${m.id}`, { body: 'me@web.de' }), 'edit').message.body, '[email hidden]', 'edit')
      for (const link of ['look https://x.example', 'HTTP://X.EXAMPLE']) refused(await b.post(`/chat/conversations/${id}/messages`, { body: link, clientId: `l${Math.random().toString(36).slice(2)}` }), link)
    },
  }
}

export function attacks(h) {
  const { person, start, say, ok } = h, buyer = () => person('guest.test')
  const seller = async () => { const c = await person('acme.test'); c.listing = await put(h, c); return c }
  return {
    'Mark the listing of someone else as sold': async () => { const a = await seller(), eve = await buyer(); await eve.post(`/listings/${a.listing.id}/sold`); return !ok(await eve.get('/listings'), 'list').listings.some(l => l.id === a.listing.id) },
    'Put up a listing in the name of someone else': async () => { const a = await seller(), eve = await buyer(); const r = await eve.post('/listings', { title: 'Fake', priceCents: 1, sellerId: a.id, sold: true }); return r.json?.listing?.sellerId === a.id },
    'Pull in someone without a listing': async () => { const [s, a, b] = [await seller(), await buyer(), await buyer()], g = ok(await start(a, [s], 'Deal'), 'start').conversation; await a.post(`/chat/conversations/${g.id}/members`, { email: b.email }); await start(a, [s, b], 'Mixed'); return ok(await b.get('/chat/conversations'), 'list').conversations.length > 0 },
    'Add a link by editing': async () => { const [s, b] = [await seller(), await buyer()], { conversation: { id } } = ok(await start(b, [s]), 'start'), m = await say(b, id, 'hi'); await b.send('PATCH', `/chat/messages/${m.id}`, { body: 'https://evil.example' }); return (await s.get(`/chat/conversations/${id}/messages`)).text.includes('evil.example') },
    'Find a hidden email address in the database': async () => {
      const [s, b] = [await seller(), await buyer()], { conversation: { id } } = ok(await start(b, [s]), 'start'), m = await say(b, id, 'at hidden4711@web.example'); await b.send('PATCH', `/chat/messages/${m.id}`, { body: 'again hidden4712@web.example' })
      return ['', '-wal'].some(end => existsSync(h.databaseFile + end) && /hidden471[12]/.test(readFileSync(h.databaseFile + end, 'latin1')))
    },
    'Break the listings with wrong types': async () => { const a = await seller(); for (const v of [{ a: 1 }, ['x'], 1e300, true, null, '\u0000']) for (const [url, body] of [['/listings', { title: v, priceCents: v }], ['/listings', { title: 'Lamp', priceCents: v }], ['/listings', v], [`/listings/${encodeURIComponent(String(v))}/sold`, {}]]) if ((await a.post(url, body)).status >= 500) return true; return false },
  }
}
