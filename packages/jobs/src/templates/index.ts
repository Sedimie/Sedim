// src/sedim/jobs/index.ts
// Import `jobs` from here to add work:  await jobs.add('send-report', { userId })

import { jobsClient } from '../jobs-adapter.js'
import { createJobsDb } from './db.js'
import { createJobs } from './engine.js'
import { appJobs, settings } from './jobs.js'
import { linkedJobs } from './links.js'

export const jobs = createJobs({
  definitions: { ...linkedJobs, ...appJobs },
  client: jobsClient,
  connect: createJobsDb,
  // #if serverless
  serverless: true,
  // #endif
  ...settings,
})
