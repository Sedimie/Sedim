// What must always be true for payments. Stripe is a small one that runs here, see fake-stripe.ts.
// What it knows is the truth, and in the end the app has to show the same.
import { sleep } from './app.mts'
import { type Answer, ok, type Person, type Rules, type World } from './world.mts'

type Subscription = ReturnType<World['app']['stripe']['subscribe']>
interface Buyer {
  person: Person
  /** Every address of a checkout page that the app ever gave them. */
  pages: Set<string>
  bought: Subscription[]
  /** Deleted, or somebody tried to. */
  isLeaving: boolean
}
const buyers: Buyer[] = []
const deliveries = new Set<Promise<void>>()
const count = { bought: 0, refused: 0, events: 0, lost: 0, deleted: 0 }

const PLANS = ['pro', 'team']
const planOfPrice = (price: string) => price.split('_')[1]!
const live = ({ bought }: Buyer) => bought.filter(s => s.status !== 'canceled')
const truth = (buyer: Buyer) => {
  const paid = live(buyer).find(s => s.status === 'active' || s.status === 'past_due')
  return paid ? planOfPrice(paid.items.data[0]!.price.id) : 'free'
}

/** As Stripe does it: late, in any order, sometimes twice, and again until the app says yes. */
function tell(world: World, customer: string): void {
  const deliver = async () => {
    for (;;) {
      await sleep(world.random() * 300)
      const { body, headers } = world.app.stripe.event(customer)
      count.events++
      const status = await fetch(`${await world.app.address()}/payments/webhook`, { method: 'POST', body, headers, signal: AbortSignal.timeout(20_000) }).then(r => r.status, () => 0)
      if (status === 200) return
      if (status !== 0 && status < 500) return world.broken('a real event is taken', { customer, status })
    }
  }
  for (let i = world.random() < 0.2 ? 2 : 1; i > 0; i--) {
    const delivery: Promise<void> = deliver().finally(() => deliveries.delete(delivery))
    deliveries.add(delivery)
  }
}

async function askPage(world: World, { person, pages }: Buyer): Promise<void> {
  const click = async (): Promise<Answer> => {
    const answer = await person.browser.copy().post('/payments/checkout', { plan: world.pick(PLANS), interval: 'month' })
    if (ok(answer)) pages.add(answer.body.url)
    else if (answer.status === 409) count.refused++
    else if (answer.status !== 0 && answer.status !== 401) world.broken('a checkout can be opened', { person: person.id, answer })
    return answer
  }
  await Promise.all(world.random() < 0.4 ? [click(), click(), click()] : [click()])
}

/** Pays on every page they ever got, all at once. Only one may still work. */
function pay(world: World, buyer: Buyer): void {
  for (const page of buyer.pages) {
    try {
      const subscription = world.app.stripe.pay(page)
      buyer.bought.push(subscription)
      count.bought++
      // the app has to find out about this by itself
      if (world.random() < 0.2) count.lost++
      else tell(world, subscription.customer)
    } catch {
      // paid or closed already
    }
  }
  if (live(buyer).length > 1) world.broken('nobody has two subscriptions', { person: buyer.person.id, subscriptions: live(buyer).map(s => s.id) })
}

const staying = (world: World) => world.pick(buyers.filter(b => !b.isLeaving))

async function buy(world: World): Promise<void> {
  const buyer = staying(world)
  await askPage(world, buyer)
  if (world.random() < 0.6) pay(world, buyer)
  if (world.random() < 0.5) await buyer.person.browser.copy().get('/payments/return')
}

/** What happens at Stripe: another plan, a card that fails or works again, the end. */
async function change(world: World): Promise<void> {
  const subscription = world.pick(live(staying(world)))
  if (!subscription) return
  const what = world.random()
  if (what < 0.3) subscription.items.data[0]!.price.id = `price_${world.pick(PLANS)}_month`
  else subscription.status = world.pick(['active', 'past_due', 'unpaid', 'canceled'])
  world.note('stripe', { id: subscription.id, status: subscription.status, price: subscription.items.data[0]!.price.id })
  tell(world, subscription.customer)
}

async function look(world: World): Promise<void> {
  const buyer = world.pick(buyers)
  const { body, status } = await buyer.person.browser.copy().get('/payments')
  if (status === 200 && buyer.bought.length === 0 && body.status && body.status.plan !== 'free') world.broken('nobody has a plan without paying', { person: buyer.person.id, plan: body.status.plan })
}

async function leave(world: World): Promise<void> {
  if (!world.modules.includes('auth')) return
  const person = await world.newPerson().catch(() => null) // the server ended meanwhile
  if (!person) return
  const buyer: Buyer = { person, pages: new Set(), bought: [], isLeaving: true }
  buyers.push(buyer)
  await askPage(world, buyer)
  if (world.random() < 0.7) pay(world, buyer)
  // sometimes another tab opens a checkout at the same moment
  const other = world.random() < 0.5 ? askPage(world, buyer) : null
  const answer = await person.browser.copy().post('/auth/account/delete', { password: 'correct horse battery' })
  await other
  world.note('leave', { person: person.id, status: answer.status })
  if (!ok(answer)) return // nobody knows
  count.deleted++
  pay(world, buyer) // on a page that is still open in another tab
  if (live(buyer).length > 0) world.broken('nobody pays for a deleted account', { person: person.id, subscriptions: live(buyer).map(s => s.id) })
}

async function away(world: World): Promise<void> {
  const { stripe } = world.app
  stripe.isDown = true
  await sleep(world.random() * 300)
  stripe.isDown = false
}

export const payments: Rules = {
  async setup(world) {
    for (const person of world.cast) buyers.push({ person, pages: new Set(), bought: [], isLeaving: false })
    world.app.stripe.delay = () => world.random() * 25
  },
  actions: { buy: [8, buy], change: [8, change], look: [5, look], leave: [2, leave], away: [1, away] },

  async check(world) {
    world.app.stripe.isDown = false
    while (deliveries.size > 0) await Promise.all(deliveries)
    // one more purchase for everybody without a plan, and no event ever comes
    for (const buyer of buyers.filter(b => !b.isLeaving && live(b).length === 0)) {
      const { body } = await world.insist(() => buyer.person.browser.post('/payments/checkout', { plan: 'pro', interval: 'month' }))
      if (body?.url) buyer.bought.push(world.app.stripe.pay(body.url))
      else world.broken('a checkout can be opened', { person: buyer.person.id, body })
    }
    // asked at most once a minute, which is 500 ms here
    await sleep(600)
    for (const buyer of buyers.filter(b => !b.isLeaving)) {
      const { person } = buyer
      const { body, status } = await world.insist(() => person.browser.get('/payments'))
      if (status !== 200 || body.status?.plan !== truth(buyer)) world.broken('the app shows what Stripe knows', { person: person.id, status, shown: body?.status, truth: truth(buyer), subscriptions: live(buyer) })
      const open = [...buyer.pages].filter(page => world.app.stripe.sessions.get(page.split('/').at(-1)!)?.status === 'open')
      if (open.length > 1 || (open.length > 0 && live(buyer).length > 0)) world.broken('there is one page to pay at, and none with a subscription', { person: person.id, open, subscriptions: live(buyer) })
    }
    console.log(`payments: ${count.bought} bought, ${count.refused} refused, ${count.events} events, ${count.lost} lost, ${count.deleted} accounts deleted`)
  },
}
