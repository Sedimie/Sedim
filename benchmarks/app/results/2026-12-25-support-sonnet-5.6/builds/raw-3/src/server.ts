import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { auth } from './auth'
import { chat } from './chat'
import { config, isTeam } from './config'
import { initDb, locked } from './db'
import { closeAll } from './events'
import { HttpError } from './http'
import { requireUser } from './session'

const app = express()
app.disable('x-powered-by')
app.set('trust proxy', config.trustProxy)
app.use((_req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
  next()
})
app.use(express.json({ limit: '32kb' }))
app.use(cookieParser())

app.use('/auth', auth)
app.use('/chat', chat)

app.get('/me', async (req, res) => {
  const { user } = await locked(() => requireUser(req))
  res.json({ id: user.id, email: user.email, name: user.name, isTeam: isTeam(user.email) })
})

app.use((_req, res) => {
  res.status(404).json({ error: 'not found' })
})

const onError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message })
  // Errors of the body parser carry their own 4xx status.
  const status: unknown = err?.status
  if (typeof status === 'number' && status >= 400 && status < 500)
    return void res.status(status).json({ error: 'bad request' })
  console.error(err)
  res.status(500).json({ error: 'internal error' })
}
app.use(onError)

await initDb()
const server = app.listen(config.port, (err?: Error) => {
  if (err) throw err
  console.log(`listening on ${config.port}`)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    closeAll()
    server.close(() => process.exit(0))
    server.closeIdleConnections()
    setTimeout(() => process.exit(0), 5000).unref()
  })
}
