// src/sedim/uploads/check.ts
// Checks uploads with your database: npx tsx --test {{SRC_DIR}}/sedim/uploads/check.ts
// Its files go into a folder of their own, which is removed afterwards.
// #if postgres | mysql | mongodb
// It uses DATABASE_URL and updates the tables there, so point that to a test database.
// #endif

import assert from 'node:assert/strict'
// #if drizzle | prisma
import { execSync } from 'node:child_process'
// #endif
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import type { Uploads } from './service'

const dir = mkdtempSync(path.join(tmpdir(), 'uploads-check-'))
// #if sqlite
process.env['DATABASE_URL'] = `file:${path.join(dir, 'test.db')}`
// #endif
const API = '{{API_BASE_PATH}}'
/** New people in each run, because the database can keep those of the last. */
const RUN = Date.now().toString(36)
const [ann, ben, cat] = [`ann-${RUN}`, `ben-${RUN}`, `cat-${RUN}`]
const PNG = 'image/png'

let uploads: Uploads
let ask: (user: string | null, method: string, path: string, body?: object | string, headers?: Record<string, string>) => Promise<{ status: number; headers: Headers; text: string; body: any }> // eslint-disable-line @typescript-eslint/no-explicit-any
/** All three steps, as a browser does them. */
async function upload(user: string, text: string, { kind = 'note', name = 'a.txt', type = 'text/plain' } = {}) {
  const { status, body } = await ask(user, 'POST', '', { kind, name, type, size: Buffer.byteLength(text) })
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal((await ask(user, 'PUT', `/${body.file.id}`, text)).status, 200)
  const done = await ask(user, 'POST', `/${body.file.id}/done`, {})
  assert.equal(done.status, 200)
  return done.body.file as { id: string; name: string }
}

before(async () => {
  // #if drizzle
  execSync('npx drizzle-kit push --force', { stdio: ['ignore', 'ignore', 'pipe'] })
  // #endif
  // #if prisma
  execSync('npx prisma db push', { stdio: ['ignore', 'ignore', 'pipe'] })
  // #endif
  // loaded now, because it connects to the database
  const [{ createUploads }, { createUploadsHandler }, { DiskFiles }, { uploadsDb: db }] = await Promise.all([import('./service'), import('./handler'), import('./files'), import('../uploads-adapter')])
  // your own rules load, and are not used here
  await import('./config')
  const store = new DiskFiles(path.join(dir, 'files'))
  uploads = createUploads({
    db,
    store,
    kinds: { note: { maxBytes: 100 }, avatar: { types: ['image/*'], canRead: () => true } },
    limitsOf: user => (user === cat ? { files: 5, bytes: 10 } : { files: 100, bytes: 10_000 }),
  })
  const handler = createUploadsHandler({ uploads, store, basePath: API, getUserId: async request => request.headers.get('x-user') })
  ask = async (user, method, path, body, headers) => {
    const type = typeof body === 'string' ? 'application/octet-stream' : 'application/json'
    const response = await handler(
      new Request(`http://localhost${API}${path}`, {
        method,
        headers: { ...(body !== undefined && { 'content-type': type }), ...(user && { 'x-user': user }), ...headers },
        ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      }),
    )
    const text = await response.text()
    return { status: response.status, headers: response.headers, text, body: text.startsWith('{') ? JSON.parse(text) : text }
  }
})
after(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  // the database connection would keep this open
  setTimeout(() => process.exit(), 100).unref()
})

test('a file arrives, and only its owner can read, list and remove it', async () => {
  const file = await upload(ann, 'some text', { name: 'Übung 👋.txt' })
  const read = await ask(ann, 'GET', `/${file.id}`)
  assert.equal(read.text, 'some text')
  assert.match(read.headers.get('content-disposition')!, /^attachment; filename\*=UTF-8''%C3%9Cbung/)
  assert.equal((await ask(ann, 'GET', '')).body.files[0].name, 'Übung 👋.txt')
  assert.deepEqual((await ask(ben, 'GET', '')).body.files, [])
  for (const user of [ben, null]) assert.equal((await ask(user, 'GET', `/${file.id}`)).status, 404)
  assert.equal((await ask(ben, 'DELETE', `/${file.id}`)).status, 404)
  await assert.rejects(uploads.own(ben, file.id))
  assert.equal((await uploads.own(ann, file.id)).id, file.id)
  assert.equal((await ask(ann, 'DELETE', `/${file.id}`)).status, 200)
  assert.equal((await ask(ann, 'GET', `/${file.id}`)).status, 404)
})

test('canRead opens a kind, and images are shown', async () => {
  const file = await upload(ann, 'not really a png', { kind: 'avatar', name: 'me.png', type: PNG })
  const read = await ask(null, 'GET', `/${file.id}`)
  assert.equal(read.headers.get('content-type'), PNG)
  assert.match(read.headers.get('content-disposition')!, /^inline/)
  const part = await ask(null, 'GET', `/${file.id}`, undefined, { range: 'bytes=4-9' })
  assert.deepEqual([part.status, part.text, part.headers.get('content-range')], [206, 'really', 'bytes 4-9/16'])
  // a page or an SVG could run scripts with the login of the reader
  const svg = await upload(ann, '<svg/>', { kind: 'avatar', name: 'x.svg', type: 'image/svg+xml' })
  assert.equal((await ask(null, 'GET', `/${svg.id}`)).headers.get('content-type'), 'application/octet-stream')
})

test('limits: size, type, kind and the total of a person', async () => {
  const start = (user: string | null, size: number, change = {}) => ask(user, 'POST', '', { kind: 'note', name: 'a', type: 'text/plain', size, ...change })
  assert.equal((await start(null, 1)).status, 401)
  assert.equal((await start(ann, 101)).body.error, 'file-too-big')
  assert.equal((await start(ann, 0)).body.error, 'file-empty')
  assert.equal((await start(ann, 5, { kind: 'avatar' })).body.error, 'type-not-allowed')
  assert.equal((await start(ann, 5, { kind: 'toString' })).body.error, 'unknown-kind')
  // it has to be as long as announced
  const { file } = (await start(ann, 5)).body
  assert.equal((await ask(ann, 'POST', `/${file.id}/done`, {})).body.error, 'not-uploaded')
  assert.equal((await ask(ann, 'PUT', `/${file.id}`, '123456')).status, 413)
  assert.equal((await ask(ann, 'PUT', `/${file.id}`, '1234')).status, 400)
  assert.equal((await ask(ben, 'PUT', `/${file.id}`, '12345')).status, 404)
  // at the same moment, and 4 + 4 + 4 is more than 10
  const answers = await Promise.all([start(cat, 4), start(cat, 4), start(cat, 4)])
  assert.ok(answers.filter(a => a.status === 200).length <= 2)
})

test('a deleted account leaves nothing', async () => {
  const file = await upload(ben, 'gone soon')
  await uploads.removeUser(ben)
  await assert.rejects(uploads.bytes(file.id))
  assert.deepEqual((await ask(ben, 'GET', '')).body, { files: [], next: null })
})
// #if testing

test('the routes are in your app, and ask for a login', async () => {
  const { startApp } = await import('../testing')
  const running = await startApp()
  try {
    // not with GET, because an app can serve a folder of its own at the same address
    assert.equal((await running.visitor().post(API, {})).status, 401)
  } finally {
    running.stop()
  }
})
// #endif
