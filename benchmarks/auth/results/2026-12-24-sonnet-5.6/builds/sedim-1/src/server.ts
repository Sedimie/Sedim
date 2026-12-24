import cookieParser from 'cookie-parser'
import express from 'express'
import { authRouter, csrfProtection, errorHandler, inviteRouter, seedBootstrapInvite } from './sedim/auth'

const app = express()
app.disable('x-powered-by')
app.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store')
  next()
})
app.use(express.json())
app.use(cookieParser())
app.use(csrfProtection)
app.use('/auth', authRouter)
app.use('/invites', inviteRouter)
app.use((_req, res) => { res.status(404).json({ error: 'not found' }) })
app.use(errorHandler)

await seedBootstrapInvite()

const port = Number(process.env['PORT'] ?? 3000)
app.listen(port, error => {
  if (error) throw error
  console.log(`listening on ${port}`)
})
