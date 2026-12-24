import { copyFileSync, cpSync, mkdirSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'dist',
  target: 'node18',
  format: ['esm'],
  splitting: false,
  sourcemap: false,
  dts: false,
  clean: true,
  onSuccess: async () => {
    mkdirSync('dist/fonts', { recursive: true })
    mkdirSync('fonts', { recursive: true })
    const fontSrc = path.resolve('node_modules/figlet/fonts/Block.flf')
    copyFileSync(fontSrc, 'dist/fonts/Block.flf')
    copyFileSync(fontSrc, 'fonts/Block.flf')

    // the modules this version installs
    cpSync('../../registry', 'dist/modules/registry', { recursive: true })
    for (const name of readdirSync('../../registry')) {
      for (const part of ['src', 'planConfig']) {
        cpSync(`../${name}/${part}`, `dist/modules/packages/${name}/${part}`, {
          recursive: true,
          filter: from => !from.includes('__tests__'),
        })
      }
    }
  },
})
