import express, { type Request, type Response } from 'express'
import { requireAuth, type Session, type User } from '../sedim/auth'
import * as chat from './service'
import { openStream } from './events'
import { HttpError } from './http-error'

// No CSRF token here. Other sites cannot forge these requests: the session cookie is SameSite=Lax,
// bodies are only read as application/json, and that type, PATCH and DELETE all need a CORS preflight.
// Keep it that way: no form body parser, and no permissive CORS.
export const chatRouter = express.Router()

// auth first, so that a request without a session gets 401 whatever its body is
chatRouter.use(requireAuth, express.json())

const user = (res: Response) => res.locals['authUser'] as User
const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>
const id = (req: Request) => req.params['id'] as string

function parseBefore(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) throw new HttpError(400, 'before must be a message number')
  return Number(value)
}

chatRouter.post('/conversations', async (req, res) => {
  const { emails, title } = body(req)
  const { conversation, created } = await chat.createConversation(user(res), emails, title)
  res.status(created ? 201 : 200).json({ conversation })
})

chatRouter.get('/conversations', async (_req, res) => {
  res.json({ conversations: await chat.listConversations(user(res)) })
})

chatRouter.get('/conversations/:id/messages', async (req, res) => {
  res.json({ messages: await chat.listMessages(user(res), id(req), parseBefore(req.query['before'])) })
})

chatRouter.post('/conversations/:id/messages', async (req, res) => {
  const { message, created } = await chat.sendMessage(user(res), id(req), body(req))
  res.status(created ? 201 : 200).json({ message })
})

chatRouter.post('/conversations/:id/read', async (req, res) => {
  await chat.markRead(user(res), id(req), body(req)['seq'])
  res.json({ ok: true })
})

chatRouter.post('/conversations/:id/members', async (req, res) => {
  res.json({ conversation: await chat.addMember(user(res), id(req), body(req)['email']) })
})

chatRouter.delete('/conversations/:id/members/:userId', async (req, res) => {
  await chat.removeMember(user(res), id(req), req.params['userId'] as string)
  res.json({ ok: true })
})

chatRouter.patch('/messages/:id', async (req, res) => {
  res.json({ message: await chat.editMessage(user(res), id(req), body(req)['body']) })
})

chatRouter.delete('/messages/:id', async (req, res) => {
  await chat.deleteMessage(user(res), id(req))
  res.json({ ok: true })
})

chatRouter.get('/events', (_req, res) => {
  openStream(res, user(res).id, (res.locals['authSession'] as Session).id)
})

chatRouter.use(() => { throw new HttpError(404, 'Not found') })
