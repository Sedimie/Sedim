import express, { type ErrorRequestHandler } from 'express'
import { schoolRouter } from './school-routes'
import { authRouter } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(express.json())

app.use('/auth', authRouter)
app.use('/chat', chatRouter)
app.use(schoolRouter)

const jsonErrors: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error)
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 500
    ? error.status : 500
  if (status === 500) console.error(error)
  res.status(status).json({ error: status === 500 ? 'internal-error' : 'invalid-request' })
}
app.use(jsonErrors)
app.listen(Number(process.env['PORT'] ?? 3000))
