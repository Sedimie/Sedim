import express from 'express'
import cookieParser from 'cookie-parser'
import { config } from './config'
import { authRouter } from './auth/routes'
import { requireUser } from './auth/session'
import { chatRouter } from './chat/routes'
import { errorHandler, userDto } from './http'

const app = express()
app.disable('x-powered-by')
app.use(express.json({ limit: '64kb' }))
app.use(cookieParser())

app.use('/auth', authRouter)
app.use('/chat', chatRouter)
app.get('/me', requireUser, (req, res) => {
  res.json(userDto(req.auth!.user))
})

app.use((_req, res) => {
  res.status(404).json({ error: 'not found' })
})
app.use(errorHandler)

const server = app.listen(config.port, () => {
  console.log(`listening on port ${config.port}`)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close()
    server.closeAllConnections()
    process.exit(0)
  })
}
