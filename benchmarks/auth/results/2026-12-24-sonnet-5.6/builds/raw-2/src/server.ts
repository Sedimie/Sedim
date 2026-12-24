import cookieParser from 'cookie-parser'
import express from 'express'
import { seedBootstrapInvite } from './bootstrap'
import { config } from './config'
import { errorHandler } from './http'
import { auth } from './routes/auth'
import { inviteRoutes } from './routes/invites'
import { csrfProtection } from './session'

const app = express()
app.disable('x-powered-by')
app.set('trust proxy', config.trustProxy)
app.use((_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
  next()
})
app.use(cookieParser())
app.use(csrfProtection)
app.use(express.json({ limit: '16kb' }))
app.use('/auth', auth)
app.use('/invites', inviteRoutes)
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' })
})
app.use(errorHandler)

await seedBootstrapInvite()

app.listen(config.port, (err) => {
  if (err) throw err
  console.log(`Listening on port ${config.port}`)
})
