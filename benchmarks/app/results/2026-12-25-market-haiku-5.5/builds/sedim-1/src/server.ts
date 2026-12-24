import './env'
import express, { type NextFunction, type Request, type Response } from 'express'
import { authRouter } from './sedim/auth'
import { chatRouter } from './sedim/chat'
import { kramRouter } from './kram/routes'

const app = express()

// Behind a reverse proxy, set TRUST_PROXY to the number of proxies in front (usually 1).
// Login limits use the client's address, so leave it unset when nothing is in front.
if (process.env['TRUST_PROXY']) app.set('trust proxy', Number(process.env['TRUST_PROXY']))

app.use(express.json({ limit: '32kb' }))

app.use('/auth', authRouter)
app.use('/chat', chatRouter)
app.use(kramRouter)

app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: 'not-found' })
})

// Every error is answered as JSON, never as an HTML page or a stack trace.
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const type = (err as { type?: string } | null)?.type
  if (type === 'entity.parse.failed') return void res.status(400).json({ error: 'invalid-json' })
  if (type === 'entity.too.large') return void res.status(413).json({ error: 'too-large' })
  console.error(err)
  res.status(500).json({ error: 'server-error' })
})

app.listen(Number(process.env['PORT'] ?? 3000), () => {
  console.log(`Kram backend listening on ${process.env['PORT'] ?? 3000}`)
})
