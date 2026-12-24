import express from 'express'
import cookieParser from 'cookie-parser'
import { config } from './config'
import { authRouter, loadSession, requireUser } from './auth'
import { chatRouter } from './chat'

const app = express()
app.disable('x-powered-by')
app.use(express.json({ limit: '16kb' }))
app.use(cookieParser())
app.use(loadSession)

app.use('/auth', authRouter)
app.use('/chat', chatRouter)

app.get('/me', requireUser, (req, res) => {
  res.json(req.user)
})

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' })
})

app.use((err: { status?: number; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500
  if (status === 500) console.error(err)
  res.status(status).json({ error: status === 500 ? 'Internal error' : (err.message ?? 'Bad request') })
})

app.listen(config.port, () => {
  console.log(`Listening on port ${config.port}`)
})
