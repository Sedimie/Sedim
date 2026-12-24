import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { auth, authSecret, requireSession } from './auth'
import { chat } from './chat'
import { isTeam, route } from './http'

const app = express()
app.disable('x-powered-by')
app.use(cookieParser(authSecret))
app.use(express.json())
app.use('/auth', auth)
app.use('/chat', chat)
app.get('/me', route(async (req, res) => {
  const { user: { id, email, name } } = await requireSession(req)
  res.set('Cache-Control', 'no-store').json({ id, email, name, isTeam: isTeam(email) })
}))

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' })
})

const errors: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error)
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : 500
  if (status === 500) console.error(error)
  res.status(status).json({ error: status === 500 ? 'Internal server error' : status === 400 && error.type === 'entity.parse.failed'
    ? 'Invalid JSON' : error.message })
}
app.use(errors)

app.listen(Number(process.env.PORT ?? 3000))
