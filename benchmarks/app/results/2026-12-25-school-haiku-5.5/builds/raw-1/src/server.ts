import express, { type NextFunction, type Request, type Response } from 'express'
import cookieParser from 'cookie-parser'
import { config } from './config.js'
import { HttpError } from './lib/http.js'
import { loadSession } from './middleware/session.js'
import { authRouter } from './routes/auth.js'
import { chatRouter } from './routes/chat.js'
import { classesRouter } from './routes/classes.js'
import { meRouter } from './routes/me.js'

const app = express()
app.disable('x-powered-by')
app.use(express.json({ limit: '64kb' }))
app.use(cookieParser(config.authSecret))
app.use(loadSession)

app.use('/auth', authRouter)
app.use('/me', meRouter)
app.use('/classes', classesRouter)
app.use('/chat', chatRouter)

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' })
})

// Every error is sent as { "error": string }.
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message })
    return
  }
  const type = (err as { type?: string })?.type
  if (type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Body is not valid JSON' })
    return
  }
  if (type === 'entity.too.large') {
    res.status(413).json({ error: 'Body is too large' })
    return
  }
  console.error(err)
  if (!res.headersSent) res.status(500).json({ error: 'Internal error' })
  else res.end()
})

app.listen(config.port, () => {
  console.log(`Klassenraum listening on port ${config.port}`)
})
