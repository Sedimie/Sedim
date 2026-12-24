import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { auth } from './auth'
import { chat } from './chat'
import { config } from './config'
import { HttpError } from './lib/http'
import { isTeam, requireUser } from './session'

const app = express()
app.disable('x-powered-by')
// Believe X-Forwarded-* only from a reverse proxy on this machine.
app.set('trust proxy', 'loopback')
app.use((_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  next()
})
app.use(express.json())
app.use(cookieParser())

app.get('/me', async (req, res) => {
  const { user } = await requireUser(req)
  res.json({ id: user.id, email: user.email, name: user.name, isTeam: isTeam(user.email) })
})
app.use('/auth', auth)
app.use('/chat', chat)

app.use(() => {
  throw new HttpError(404, 'Not found')
})

const onError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message })
  // Errors from body parsing carry the raw body, so they are answered but never logged.
  const status = Number((err as { status?: unknown }).status)
  if (status >= 400 && status < 500) return void res.status(status).json({ error: 'Bad request' })
  // Only the stack: database errors can carry message text in their parameters.
  const cause = (err as { cause?: unknown }).cause
  console.error(cause instanceof Error ? cause.stack : (err as Error).name)
  res.status(500).json({ error: 'Something went wrong' })
}
app.use(onError)

app.listen(config.port, (err?: Error) => {
  if (err) throw err
  console.log(`Listening on port ${config.port}`)
})
