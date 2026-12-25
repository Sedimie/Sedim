// Notifications on phones and computers while your app is closed (Web Push).

import { createECDH, createHash } from 'node:crypto'
import webpush from 'web-push'

/** The browser chooses the address the server sends to, so only the services of real browsers are allowed. */
const SERVICES = /^(fcm\.googleapis\.com|[\w.-]+\.(push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com))$/
const MAX_DEVICES = 20
const AT_ONCE = 50

/** A browser that wants notifications. */
export interface PushDevice {
  /** Where its push service takes them. */
  endpoint: string
  userId: string
  /** The session that turned them on. */
  sessionId: string
  p256dh: string
  auth: string
}

export interface PushDb {
  /** The same endpoint again takes the place of the old row, also when it belongs to someone else now. */
  savePushDevice(device: PushDevice): Promise<void>
  removePushDevice(endpoint: string): Promise<void>
  listPushDevices(userIds: string[]): Promise<PushDevice[]>
}

export interface PushNotice {
  title: string
  body: string
  /** What a click opens. */
  url: string
  /** A newer one with the same tag takes the place of the older one. */
  tag: string
  /** The page at this path shows it by itself. So there is no sound while someone looks at it, and a click does not load it again. */
  live?: boolean | undefined
}

export interface PushConfig {
  db: PushDb
  /** The keys come from it, so there is nothing to set up. A new secret means that people have to turn it on again. */
  secret: string
  /** Address of your site, for the push services. */
  siteUrl: string
  /** Notifications stop when the session that turned them on ends. */
  sessionOf(request: Request): Promise<string | null>
  isLive(sessionId: string, userId: string): Promise<boolean>
  send?(device: PushDevice, notice: PushNotice): Promise<void>
}

export function vapidKeys(secret: string): { publicKey: string; privateKey: string } {
  if (!secret) throw new Error('Push needs a secret. Is it missing in your environment variables?')
  const key = createHash('sha256').update(`sedim-chat-push:${secret}`).digest()
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(key)
  return { publicKey: ecdh.getPublicKey('base64url'), privateKey: key.toString('base64url') }
}

function readDevice(input: unknown): Pick<PushDevice, 'endpoint' | 'p256dh' | 'auth'> | null {
  const { endpoint, keys } = (input ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }
  if (typeof endpoint !== 'string' || endpoint.length > 1000 || !URL.canParse(endpoint)) return null
  const { protocol, hostname, port, username } = new URL(endpoint)
  if (protocol !== 'https:' || port || username || !SERVICES.test(hostname)) return null
  const { p256dh, auth } = keys ?? {}
  const isKey = (key: unknown, bytes: number): key is string => typeof key === 'string' && key.length < 200 && Buffer.from(key, 'base64url').length === bytes
  return isKey(p256dh, 65) && isKey(auth, 16) ? { endpoint, p256dh, auth } : null
}

export function createPush({ db, secret, siteUrl, sessionOf, isLive, send }: PushConfig) {
  // made when they are needed, because a build has no secrets
  let known: ReturnType<typeof vapidKeys> | undefined
  const keys = () => (known ??= vapidKeys(secret))
  const subject = siteUrl.startsWith('https:') ? siteUrl : 'mailto:push@localhost.example'
  const deliver =
    send ??
    (async ({ endpoint, p256dh, auth }: PushDevice, notice: PushNotice) => {
      const options = { vapidDetails: { subject, ...keys() }, TTL: 86_400, timeout: 10_000 }
      await webpush.sendNotification({ endpoint, keys: { p256dh, auth } }, JSON.stringify(notice), options)
    })

  /** False if it is worth another try. */
  async function notifyDevice(device: PushDevice, notice: PushNotice): Promise<boolean> {
    try {
      if (await isLive(device.sessionId, device.userId)) await deliver(device, notice)
      else await db.removePushDevice(device.endpoint)
      return true
    } catch (err) {
      // the browser gave it up, or it belongs to an older secret
      const isGone = [403, 404, 410].includes((err as { statusCode?: number }).statusCode ?? 0)
      if (isGone) await db.removePushDevice(device.endpoint)
      else console.error('[sedim] push failed:', (err as Error).message)
      return isGone
    }
  }

  return {
    get publicKey() {
      return keys().publicKey
    },
    /** Returns an error code, or null when it is on or off as asked. */
    async set(userId: string, request: Request, subscription: unknown, on: boolean): Promise<'bad-subscription' | 'too-many-devices' | null> {
      const device = readDevice(subscription)
      const sessionId = await sessionOf(request)
      if (!device || !sessionId) return 'bad-subscription'
      const others = (await db.listPushDevices([userId])).filter(d => d.endpoint !== device.endpoint)
      if (!on) {
        await db.removePushDevice(device.endpoint)
        return null
      }
      if (others.length >= MAX_DEVICES) return 'too-many-devices'
      await db.savePushDevice({ ...device, userId, sessionId })
      return null
    },
    /** Returns the devices that did not take it, but may later. With `only`, it goes to that one endpoint. */
    async notify(to: string[], { title, body, ...rest }: PushNotice, { only }: { only?: string | undefined } = {}): Promise<PushDevice[]> {
      const devices = (to.length > 0 ? await db.listPushDevices(to) : []).filter(d => !only || d.endpoint === only)
      // push services take about 4000 bytes
      const notice = { title: title.slice(0, 100), body: body.slice(0, 200), ...rest }
      const failed: PushDevice[] = []
      for (let i = 0; i < devices.length; i += AT_ONCE) {
        await Promise.all(devices.slice(i, i + AT_ONCE).map(async device => (await notifyDevice(device, notice)) || failed.push(device)))
      }
      return failed
    },
  }
}

export type Push = ReturnType<typeof createPush>
