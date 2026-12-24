import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'turso',
  schema: ['src/sedim/auth/schema.ts', 'src/sedim/chat/schema.ts', 'src/profiles.ts'],
  dbCredentials: { url: process.env['DATABASE_URL']! },
})
