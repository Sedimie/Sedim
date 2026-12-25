// src/sedim/chat/push.ts
// Notifications on phones and computers while the chat is closed (Web Push).

import { createECDH, createHash } from 'node:crypto'
import webpush from 'web-push'
import type { ChatDb, PushDevice } from './types.js'

/** The browser chooses the address the server sends to, so only the services of real browsers are allowed. */
const SERVICES = /^(fcm\.googleapis\.com|[\w.-]+\.(push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com))$/
const MAX_DEVICES = 20
const AT_ONCE = 50

export interface PushNotice {
  title: string
  body: string
  conversationId: string
}

export interface PushConfig {
  db: ChatDb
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
  const keys = vapidKeys(secret)
  const subject = siteUrl.startsWith('https:') ? siteUrl : 'mailto:push@localhost.example'
  const deliver =
    send ??
    (async ({ endpoint, p256dh, auth }: PushDevice, notice: PushNotice) => {
      const options = { vapidDetails: { subject, ...keys }, TTL: 86_400, timeout: 10_000 }
      await webpush.sendNotification({ endpoint, keys: { p256dh, auth } }, JSON.stringify(notice), options)
    })

  async function notifyDevice(device: PushDevice, notice: PushNotice): Promise<void> {
    if (!(await isLive(device.sessionId, device.userId))) return db.removePushDevice(device.endpoint)
    try {
      await deliver(device, notice)
    } catch (err) {
      // the browser gave it up, or it belongs to an older secret
      if ([403, 404, 410].includes((err as { statusCode?: number }).statusCode ?? 0)) return db.removePushDevice(device.endpoint)
      console.error('[sedim/chat] push failed:', (err as Error).message)
    }
  }

  return {
    publicKey: keys.publicKey,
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
    // shortcut: sent by the server that took the message, use a job queue for groups of many thousand
    async notify(to: string[], notice: PushNotice): Promise<void> {
      const devices = to.length > 0 ? await db.listPushDevices(to) : []
      for (let i = 0; i < devices.length; i += AT_ONCE) {
        await Promise.all(devices.slice(i, i + AT_ONCE).map(device => notifyDevice(device, notice)))
      }
    },
  }
}

export type Push = ReturnType<typeof createPush>
