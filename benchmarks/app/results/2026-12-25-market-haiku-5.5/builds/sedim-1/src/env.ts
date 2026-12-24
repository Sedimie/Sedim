// Loads .env for local development. Variables already set in the environment win,
// so on a server the host's settings are used. Import this before anything that reads env.
import { existsSync } from 'node:fs'

if (existsSync('.env')) process.loadEnvFile('.env')
