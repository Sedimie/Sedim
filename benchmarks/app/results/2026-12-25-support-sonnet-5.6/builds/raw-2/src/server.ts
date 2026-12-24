import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { auth } from './auth'
import { chat } from './chat'
import { config, isTeamEmail } from './config'
import { initDb } from './db'
import { closeAllStreams } from './events'
import { HttpError } from './http'
import { requireSession } from './session'

await initDb()

const app = express()
app.disable('x-powered-by')
app.set('trust proxy', config.trustProxy)
app.use((_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  next()
})
app.use(express.json())
app.use(cookieParser())

app.use('/auth', auth)
app.use('/chat', chat)

app.get('/me', async (req, res) => {
  const { user } = await requireSession(req)
  res.json({ id: user.id, email: user.email, name: user.name, isTeam: isTeamEmail(user.email) })
})

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' })
})

const onError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error)
  // Errors from express.json carry a status of their own.
  const status = error instanceof HttpError ? error.status : Number(error?.status) || 500
  if (status >= 500) console.error(error)
  const message = error instanceof HttpError ? error.message : status < 500 ? 'Bad request' : 'Internal error'
  res.status(status).json({ error: message })
}
app.use(onError)

const server = app.listen(config.port, (error) => {
  if (error) throw error
  console.log(`Listening on port ${config.port}`)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    closeAllStreams()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 5000).unref()
  })
}
