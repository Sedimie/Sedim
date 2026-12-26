import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      exclude: ['**/node_modules/**', '**/dist/**', '**/*.test.ts', '**/demo.ts', '**/run.ts'],
      reporter: ['text', 'lcov'],
    },
    projects: [
      {
        // cli package tests
        test: {
          name: 'cli',
          include: ['packages/cli/tests/**/*.test.ts'],
          environment: 'node',
          // some start real programs, and the machines of GitHub can be slow
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: 'chat',
          include: ['packages/chat/src/__tests__/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'notifications',
          include: ['packages/notifications/src/__tests__/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'uploads',
          include: ['packages/uploads/src/__tests__/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'payments',
          include: ['packages/payments/src/__tests__/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'jobs',
          include: ['packages/jobs/src/__tests__/**/*.test.ts'],
          environment: 'node',
          // several servers at once take longer than 5 seconds when the machine is busy
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: 'auth',
          include: ['packages/auth/tests/**/*.test.ts', 'packages/auth/src/__tests__/**/*.test.ts'],
          environment: 'node',
        },
      },
    ],
  },
})
