import { eq, inArray } from 'drizzle-orm'
import type { NextFunction, Request, Response } from 'express'
import { sessionMiddleware } from './sedim/auth'
import { chatMembers } from './sedim/chat/schema'
import { mayTalkProfiles, profileByEmail, profileOf, type Profile } from './access'
import { db } from './db'
import { profiles } from './db/schema'

/**
 * Sedim checks mayTalk only between the person who invites and each invited person.
 * The spec also forbids two people from talking through a group: every pair of members must pass mayTalk.
 * This runs before the chat routes, for creating a conversation and for adding a person.
 * When something is not found or not allowed here, it passes on, and the chat answers as usual.
 */
export async function groupRule(req: Request, res: Response, next: NextFunction) {
  try {
    const me = res.locals['authUser']
    if (req.method !== 'POST' || !me) return next()
    const myProfile = await profileOf(me.id)
    if (!myProfile) return next()

    let existing: Profile[] = []
    let emails: string[] = []
    if (req.path === '/conversations') {
      if (!Array.isArray(req.body?.emails)) return next()
      emails = req.body.emails.filter((e: unknown): e is string => typeof e === 'string')
    } else {
      const match = /^\/conversations\/([^/]+)\/members$/.exec(req.path)
      if (!match || typeof req.body?.email !== 'string') return next()
      const conversationId = match[1]!
      const members = await db
        .select({ userId: chatMembers.userId })
        .from(chatMembers)
        .where(eq(chatMembers.conversationId, conversationId))
      if (!members.some((m) => m.userId === String(me.id))) return next()
      existing = await db.select().from(profiles).where(inArray(profiles.userId, members.map((m) => m.userId)))
      emails = [req.body.email]
    }

    const newcomers: Profile[] = []
    for (const email of emails) {
      const profile = await profileByEmail(email)
      if (!profile) return next() // no such account: the chat answers 404
      newcomers.push(profile)
    }

    const group = new Map<string, Profile>([[myProfile.userId, myProfile]])
    for (const p of existing) group.set(p.userId, p)
    for (const p of newcomers) {
      for (const member of [...group.values(), ...newcomers]) {
        if (member.userId === p.userId) continue
        if (!mayTalkProfiles(member, p)) return res.status(404).json({ error: 'user-not-found' })
      }
      group.set(p.userId, p)
    }
    next()
  } catch (err) {
    next(err)
  }
}

/** Mounted in server.ts: session first, then this rule, then the chat router. */
export const groupGuards = [sessionMiddleware, groupRule] as const
