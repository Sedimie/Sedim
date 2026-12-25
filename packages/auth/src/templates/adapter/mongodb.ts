// src/sedim/auth-adapter.ts
// Connects auth to your database.

import { createMongoAdapter } from './auth/adapters/mongodb.js'
import { mongo } from './mongo.js'

export const dbAdapter = createMongoAdapter(mongo)
