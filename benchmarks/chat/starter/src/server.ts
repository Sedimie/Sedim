import express from 'express'
import { authRouter, sessionMiddleware } from './sedim/auth'

const app = express()
app.use(express.json())
app.use(sessionMiddleware)
app.use('/auth', authRouter)

app.listen(Number(process.env['PORT'] ?? 3000))
