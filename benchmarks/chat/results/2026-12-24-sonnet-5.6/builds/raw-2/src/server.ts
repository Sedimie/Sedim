import express from 'express'
import { chatRouter } from './chat/router'
import { authRouter, sessionMiddleware } from './sedim/auth'

const app = express()
app.use(sessionMiddleware)
// before the body parser: a logged-out request gets 401 whatever its body is
app.use('/chat', chatRouter)
app.use(express.json())
app.use('/auth', authRouter)

app.listen(Number(process.env['PORT'] ?? 3000))
