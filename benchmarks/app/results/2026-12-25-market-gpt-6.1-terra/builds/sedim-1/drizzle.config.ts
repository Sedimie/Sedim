import 'dotenv/config'
import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'sqlite',
  // your own tables too: put them in any schema.ts
  schema: './src/**/schema.ts',
  dbCredentials: { url: process.env['DATABASE_URL']! },
})
