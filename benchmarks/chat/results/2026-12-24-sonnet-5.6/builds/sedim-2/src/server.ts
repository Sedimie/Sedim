import express from 'express'
import { authRouter, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(sessionMiddleware)
// before the JSON parser: chat checks the login first, then reads and limits the body itself
app.use('/chat', chatRouter)
app.use(express.json())
app.use('/auth', authRouter)

app.listen(Number(process.env['PORT'] ?? 3000))
