import express from 'express'
import { authRouter, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './chat/router'
import { errorHandler } from './chat/http'

const app = express()
app.use(sessionMiddleware)
// before the body parser: a request without a login gets 401, whatever its body
app.use('/chat', chatRouter)
app.use(express.json())
app.use('/auth', authRouter)
app.use(errorHandler)

app.listen(Number(process.env['PORT'] ?? 3000))
