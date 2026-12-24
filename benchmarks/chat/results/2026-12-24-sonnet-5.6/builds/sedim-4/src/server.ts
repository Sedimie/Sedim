import express from 'express'
import { authRouter, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(sessionMiddleware)
// before express.json(): chat reads its own bodies, so that bad ones get its JSON errors and only after sign-in
app.use('/chat', chatRouter)
app.use(express.json())
app.use('/auth', authRouter)

app.listen(Number(process.env['PORT'] ?? 3000))
