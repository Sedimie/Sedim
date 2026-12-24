import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { authRouter } from './auth'
import { chatRouter } from './chat'
import { config, isTeam } from './config'
import { disconnectAll } from './events'
import { HttpError } from './http'
import { authOf, requireUser } from './session'

const app = express()
app.disable('x-powered-by')
app.set('trust proxy', config.trustProxy)
app.use((_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  next()
})
app.use(express.json())
app.use(cookieParser())

app.use('/auth', authRouter)
app.use('/chat', chatRouter)
app.get('/me', requireUser, (_req, res) => {
  const { id, email, name } = authOf(res).user
  res.json({ id, email, name, isTeam: isTeam(email) })
})

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' })
})

const onError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error)
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: error.message })
    return
  }
  // Errors from the body parser carry a 4xx status.
  const status = (error as { status?: number }).status
  if (status && status >= 400 && status < 500) {
    res.status(status).json({ error: 'Bad request' })
    return
  }
  // Only the message and stack: query errors can hold user data in their parameters.
  const cause = (error as Error).cause as Error | undefined
  console.error(cause?.stack ?? (error as Error).stack?.split('\nparams:')[0])
  res.status(500).json({ error: 'Internal error' })
}
app.use(onError)

const server = app.listen(config.port, (error) => {
  if (error) throw error
  console.log(`Listening on port ${config.port}`)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    disconnectAll()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 5000).unref()
  })
}
