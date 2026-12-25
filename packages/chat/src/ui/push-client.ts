// Turns notifications on and off for this browser.

/** Sends a request to the routes of the module, and returns the answer. */
type Call = <T>(method: string, path: string, body?: unknown) => Promise<T>
export type PushState = 'on' | 'off' | 'blocked' | 'unsupported'

const browserPush = async () => (await navigator.serviceWorker.register('/push-sw.js')).pushManager

export async function readPush(call: Call): Promise<PushState> {
  // on iPhones it exists only after the site was added to the home screen
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) return 'unsupported'
  if (Notification.permission === 'denied') return 'blocked'
  const subscription = await (await browserPush()).getSubscription()
  if (!subscription) return 'off'
  await call('POST', '/push', { subscription }) // the server forgets it at sign-out
  return 'on'
}

/** Has to run on a click, because the browser asks for permission. */
export async function switchPush(call: Call, on: boolean): Promise<PushState> {
  const push = await browserPush()
  const known = await push.getSubscription()
  if (known) {
    // also before turning it on: it may be from an older key
    await call('POST', '/push', { subscription: known, on: false })
    await known.unsubscribe()
  }
  if (!on) return 'off'
  if ((await Notification.requestPermission()) !== 'granted') return readPush(call)
  const { publicKey } = await call<{ publicKey: string }>('GET', '/push')
  const subscription = await push.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })
  await call('POST', '/push', { subscription })
  return 'on'
}
