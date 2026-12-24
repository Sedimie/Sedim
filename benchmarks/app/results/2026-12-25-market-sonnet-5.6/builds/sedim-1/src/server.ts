import express, { type ErrorRequestHandler } from 'express'
import { marketRouter } from './market'
import { authRouter } from './sedim/auth'
import { chatRouter } from './sedim/chat'

for (const name of ['DATABASE_URL', 'AUTH_SECRET']) {
  if (!process.env[name]) throw new Error(`${name} is not set`)
}

const app = express()
app.disable('x-powered-by')
// Behind a reverse proxy set TRUST_PROXY=1, so that rate limits see the client's address
if (process.env['TRUST_PROXY']) app.set('trust proxy', Number(process.env['TRUST_PROXY']))
app.use(express.json())

app.use('/auth', authRouter)
app.use('/chat', chatRouter)
app.use(marketRouter)

app.use((_req, res) => void res.status(404).json({ error: 'not-found' }))
const onError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  // errors of the body parser carry their own 4xx status
  const status = err?.status >= 400 && err.status < 500 ? err.status : 500
  if (status === 500) console.error(err)
  res.status(status).json({ error: status === 500 ? 'server-error' : 'bad-request' })
}
app.use(onError)

app.listen(Number(process.env['PORT'] ?? 3000))
