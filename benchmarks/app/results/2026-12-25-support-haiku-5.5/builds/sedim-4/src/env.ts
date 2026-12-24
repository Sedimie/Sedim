import { existsSync } from 'node:fs'

// Settings come from the environment. In development, a .env file fills in what is missing.
// Variables that are already set win over the file. This module must be imported first.
if (existsSync('.env')) process.loadEnvFile('.env')
