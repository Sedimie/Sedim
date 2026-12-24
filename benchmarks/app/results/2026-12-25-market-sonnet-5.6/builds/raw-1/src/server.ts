import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { auth } from './auth'
import { chat } from './chat'
import { HttpError, fail } from './lib'
import { market } from './listings'
import { removeExpired } from './session'

const app = express()
app.disable('x-powered-by')
// A reverse proxy on the same machine may tell us the client's address and protocol.
app.set('trust proxy', 'loopback')
app.use((_req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
  next()
})
app.use(express.json())
app.use(cookieParser())

app.use('/auth', auth)
app.use('/chat', chat)
app.use(market)
app.use(() => fail(404, 'Not found'))

const onError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error)
  if (error instanceof HttpError) return void res.status(error.status).json({ error: error.message })
  // Errors from parsing the request (bad JSON, too large, bad URL).
  const status = (error as { status?: number }).status
  if (status && status >= 400 && status < 500) return void res.status(status).json({ error: 'Bad request' })
  // Only the cause: database errors otherwise print their parameters.
  console.error((error as Error).cause ?? error)
  res.status(500).json({ error: 'Something went wrong' })
}
app.use(onError)

await removeExpired()
setInterval(() => removeExpired().catch(console.error), 60 * 60 * 1000).unref()

const port = Number(process.env['PORT'] ?? 3000)
app.listen(port, (error) => {
  if (error) throw error
  console.log(`Kram listening on ${port}`)
})
