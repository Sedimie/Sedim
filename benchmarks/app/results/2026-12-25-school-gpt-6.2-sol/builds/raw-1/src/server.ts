import { randomBytes } from 'node:crypto'
import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { auth } from './auth'
import { chat } from './chat'
import { HttpError } from './http'
import { school } from './school'

const app = express()
app.use(express.json())
app.use(cookieParser(process.env.AUTH_SECRET || randomBytes(32).toString('hex')))

app.use('/auth', auth)
app.use('/chat', chat)
app.use(school)
app.use((_req, res) => res.status(404).json({ error: 'Not found' }))

const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error)
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: error.message })
    return
  }
  if (typeof error.status === 'number' && error.status >= 400 && error.status < 500) {
    res.status(error.status).json({ error: 'Invalid request' })
    return
  }
  console.error(error)
  res.status(500).json({ error: 'Internal server error' })
}
app.use(handleError)

app.listen(Number(process.env.PORT ?? 3000))
