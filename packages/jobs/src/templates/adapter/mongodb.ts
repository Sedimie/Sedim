// src/sedim/jobs-adapter.ts
// Connects background jobs to your database.

import { mongo } from './mongo.js'

export const jobsClient = mongo
