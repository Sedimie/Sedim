// Imported first by server.ts: the other modules read the environment when they load.
import { existsSync } from 'node:fs'

if (existsSync('.env')) process.loadEnvFile('.env') // variables that are already set win
process.env['APP_URL'] ||= `http://localhost:${process.env['PORT'] || 3000}`
