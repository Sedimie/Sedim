import './env'
import express, { type ErrorRequestHandler } from 'express'
import { schoolRouter } from './school'
import { authRouter } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(express.json())

app.use('/auth', authRouter)
app.use('/chat', chatRouter)
app.use(schoolRouter)

// errors as JSON, for example for a body that is not valid JSON
const onError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  const status = typeof err?.status === 'number' && err.status < 500 ? err.status : 500
  if (status === 500) console.error(err)
  res.status(status).json({ error: status === 500 ? 'server-error' : 'bad-request' })
}
app.use(onError)

app.listen(Number(process.env['PORT'] ?? 3000))
