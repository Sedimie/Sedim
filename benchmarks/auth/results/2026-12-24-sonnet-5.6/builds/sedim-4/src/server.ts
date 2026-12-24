import express, { type ErrorRequestHandler } from 'express'
import cookieParser from 'cookie-parser'
import { authRouter, inviteRouter, csrfGuard, sessionMiddleware, initAuth } from './sedim/auth'

const app = express()
app.disable('x-powered-by')
app.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next() })
app.use(express.json())
app.use(cookieParser())
app.use(csrfGuard)
app.use(sessionMiddleware)
app.use('/auth', authRouter)
app.use('/invites', inviteRouter)

app.use((_req, res) => { res.status(404).json({ error: 'not found' }) })

const onError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  const status = typeof err?.status === 'number' && err.status < 500 ? err.status : 500
  // the cause only: a query error's own message carries parameters such as password hashes
  if (status === 500) console.error(err instanceof Error ? (err.cause ?? err) : 'unknown error')
  res.status(status).json({ error: status === 500 ? 'internal error' : 'bad request' })
}
app.use(onError)

await initAuth()
const port = Number(process.env['PORT'] || 3000)
app.listen(port, error => {
  if (error) throw error
  console.log(`listening on ${port}`)
})
