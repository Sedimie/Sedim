import './env' // must come first: loads defaults before the modules below read the environment
import express, { type NextFunction, type Request, type Response } from 'express'
import { authRouter } from './sedim/auth'
import { chatRouter } from './sedim/chat'
import { classesRouter } from './classes'
import { clientIdGuard } from './chat-guard'
import { groupGuards } from './group-rule'

const app = express()
app.use(express.json())

app.use(classesRouter)
app.use('/auth', authRouter)
app.use('/chat', clientIdGuard, ...groupGuards, chatRouter)

// Every error answers as JSON: { error }.
const parseErrors: Record<string, string> = { 'entity.parse.failed': 'bad-json', 'entity.too.large': 'too-large' }
app.use((err: { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
  const status = err.status && err.status < 500 ? err.status : 500
  const error = status === 500 ? 'server-error' : (parseErrors[err.type ?? ''] ?? 'bad-request')
  res.status(status).json({ error })
})

const port = Number(process.env['PORT'] ?? 3000)
app.listen(port, () => console.log(`listening on ${port}`))
