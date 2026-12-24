import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { config } from './config'
import { HttpError } from './http'
import { auth } from './routes/auth'
import { chat } from './routes/chat'
import { school } from './routes/school'

const app = express()
app.disable('x-powered-by')
app.use((_req, res, next) => {
  res.set({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  next()
})
app.use(express.json({ limit: '64kb' }))
app.use(cookieParser())

app.use('/auth', auth)
app.use('/chat', chat)
app.use(school)

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' })
})

const onError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error)
  // body-parser and the router put a 4xx status on errors caused by the request.
  const status: number = error instanceof HttpError ? error.status : error?.status ?? 500
  if (status >= 500) console.error(error)
  const message = error instanceof HttpError ? error.message : status >= 500 ? 'Internal error' : 'Invalid request'
  res.status(status).json({ error: message })
}
app.use(onError)

app.listen(config.port, error => {
  if (error) throw error
  console.log(`Listening on port ${config.port}`)
})
