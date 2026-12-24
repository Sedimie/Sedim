import { createApp } from './app'

if (!process.env['AUTH_SECRET']) {
  console.error('AUTH_SECRET is not set. Refusing to start.')
  process.exit(1)
}

const port = Number(process.env['PORT'] ?? 3000)
createApp().listen(port, () => {
  console.log(`Kram backend listening on port ${port}`)
})
