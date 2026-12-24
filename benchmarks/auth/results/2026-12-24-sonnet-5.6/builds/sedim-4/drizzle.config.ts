import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'turso',
  schema: './src/sedim/auth/schema.ts',
  dbCredentials: { url: process.env['DATABASE_URL']! },
})
