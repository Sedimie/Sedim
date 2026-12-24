import { Router } from 'express'
import { currentUser } from '../middleware/session.js'

export const meRouter = Router()

meRouter.get('/', (req, res) => {
  const user = currentUser(req)
  res.json({
    id: user.id,
    name: user.name,
    role: user.role,
    classId: user.role === 'teacher' ? null : user.classId,
  })
})
