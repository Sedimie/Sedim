// src/sedim/uploads-adapter.ts
// Connects uploads to your database.

import { createUploadsDb } from './uploads/db.js'
import { mongo } from './mongo.js'

export const uploadsDb = createUploadsDb(mongo)
