import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { auth } from './auth/routes'
import { purgeExpired, requireSession } from './auth/sessions'
import { closeStreams } from './chat/events'
import { chat } from './chat/routes'
import { exclusive } from './db/index'
import { env } from './env'
import { HttpError } from './http'
import { isTeam } from './team'

const app = express()
app.disable('x-powered-by')
if (env.trustProxy) app.set('trust proxy', env.trustProxy)
app.use((_req, res, next) => {
  res.set({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  next()
})
app.use(express.json())
app.use(cookieParser())

app.use('/auth', auth)
app.use('/chat', chat)

app.get('/me', async (req, res) => {
  const { user } = await requireSession(req)
  res.json({ id: user.id, email: user.email, name: user.name, isTeam: isTeam(user.email) })
})

app.use(() => {
  throw new HttpError(404, 'Not found')
})

const onError: ErrorRequestHandler = (error, req, res, _next) => {
  const status = error instanceof HttpError ? error.status : Number(error?.status ?? 500)
  // Drizzle puts query parameters in its message; log only the cause.
  if (status >= 500) console.error(req.method, req.path, error?.cause?.message ?? error?.name)
  if (res.headersSent) return void res.end()
  const message = error instanceof HttpError ? error.message : status < 500 ? 'Bad request' : 'Internal error'
  res.status(status).json({ error: message })
}
app.use(onError)

const purge = () => exclusive(purgeExpired).catch((error) => console.error('Purge failed:', error?.cause?.message ?? error?.name))
await purge()
setInterval(purge, 60_000).unref()

const server = app.listen(env.port, (error) => {
  if (error) throw error
  console.log(`Listening on ${env.port}`)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close(() => process.exit(0))
    closeStreams(() => true)
    setTimeout(() => process.exit(0), 5000).unref()
  })
}
