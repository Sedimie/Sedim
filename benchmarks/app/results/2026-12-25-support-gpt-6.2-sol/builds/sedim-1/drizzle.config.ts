import { existsSync } from 'node:fs'
import { loadEnvFile } from 'node:process'
import { defineConfig } from 'drizzle-kit'

if (existsSync('.env')) loadEnvFile('.env')

export default defineConfig({
  dialect: 'sqlite',
  // your own tables too: put them in any schema.ts
  schema: './src/**/schema.ts',
  dbCredentials: { url: process.env['DATABASE_URL']! },
})
