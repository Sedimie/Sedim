import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { DiskFiles } from '../files'
import { createUploadsHandler } from '../handler'
import { S3Files } from '../s3'
import { PAGE_SIZE } from '../service'
import type { UploadedFile, UploadsDb } from '../types'
import { type Dialect, makeDb, makeUploads } from './setup'

const DAY = 86_400_000
const row = (id: string, change: Partial<UploadedFile> = {}): UploadedFile => ({ id, ownerId: 'x', kind: 'note', name: 'n', type: 'text/plain', size: 1, state: 'ready', createdAt: new Date(), ...change })

describe.each<Dialect>(['sqlite', 'postgres'])('uploads on %s', dialect => {
  let db: UploadsDb
  beforeAll(async () => void (db = await makeDb(dialect)), 60_000)

  it('lists page by page, also when many came at once', async () => {
    const createdAt = new Date()
    const total = PAGE_SIZE * 2 + 5
    for (let i = 0; i < total; i++) await db.add(row(`p${i}`, { ownerId: 'pages', createdAt, kind: i === 0 ? 'other' : 'note' }))
    const { uploads } = makeUploads(db)
    const seen: string[] = []
    for (let next: string | null | undefined; next !== null; ) {
      const page = await uploads.list('pages', { before: next })
      seen.push(...page.files.map(f => f.id))
      next = page.next
    }
    expect(new Set(seen).size).toBe(total)
    expect(seen).toHaveLength(total)
    expect((await uploads.list('pages', { kind: 'other' })).files.map(f => f.id)).toEqual(['p0'])
    await expect(uploads.list('pages', { before: 'nonsense' })).rejects.toMatchObject({ status: 400 })
  })

  it('counts sizes over 2 GB, and frees the place of removed files', async () => {
    const big = 3 * 1024 ** 3
    await db.add(row('b1', { ownerId: 'big', size: big }))
    await db.add(row('b2', { ownerId: 'big', size: big }))
    expect(await db.usage('big')).toEqual({ files: 2, bytes: big * 2 })
    await db.discard({ id: 'b1' })
    expect(await db.usage('big')).toEqual({ files: 2, bytes: big })
  })

  it('cleans up what is old and unfinished or removed, and nothing else', async () => {
    const { uploads, bytes, store } = makeUploads(db)
    const old = new Date(Date.now() - DAY - 1000)
    const rows = [row('c-old-pending', { state: 'pending', createdAt: old }), row('c-new-pending', { state: 'pending' }), row('c-old-ready', { createdAt: old }), row('c-new-removed', { state: 'removed' }), row('c-old-removed', { state: 'removed', createdAt: old })]
    for (const file of rows) {
      await db.add(file)
      bytes.set(file.id, Buffer.from('x'))
    }
    store.isDown = true
    await expect(uploads.cleanUp()).rejects.toThrow('could not be removed')
    // still known, so it can be tried again
    expect(await db.find('c-old-pending')).toMatchObject({ state: 'removed', name: '' })
    store.isDown = false
    await uploads.cleanUp()
    expect([...bytes.keys()].sort()).toEqual(['c-new-pending', 'c-new-removed', 'c-old-ready'])
    expect(await db.find('c-old-removed')).toBeNull()
    expect(await db.find('c-new-removed')).not.toBeNull()
  })

  it('a removed file is gone at once, also if the store is away, and never comes back', async () => {
    const { uploads, add, store } = makeUploads(db)
    const file = await add('r', 'text', '../\u0000evil\ud83d.txt')
    expect(file.name).toBe('..evil\ufffd.txt')
    const { file: pending } = await uploads.start('r', { kind: 'note', name: 'b', type: 'odd type', size: 2 })
    expect(pending.type).toBe('application/octet-stream')
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})
    store.isDown = true
    await uploads.remove('r', file.id)
    await expect(uploads.bytes(file.id)).rejects.toMatchObject({ status: 404 })
    store.isDown = false
    // the last step of an upload that was cancelled meanwhile
    await uploads.receive('r', pending.id, async () => Buffer.from('xx'))
    await uploads.remove('r', pending.id)
    await expect(uploads.finish('r', pending.id)).rejects.toMatchObject({ status: 404 })
    await expect(uploads.receive('r', pending.id, async () => Buffer.from('xx'))).rejects.toMatchObject({ status: 404 })
  })

  it('a slow second upload cannot swap a finished file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'uploads-test-'))
    const { uploads } = makeUploads(db, { store: new DiskFiles(dir), kinds: { note: { types: ['audio/*'] } } })
    const { file } = await uploads.start('s', { kind: 'note', name: 'a', type: 'audio/webm;codecs=opus', size: 4 })
    let send!: (bytes: Uint8Array) => void
    const slow = uploads.receive('s', file.id, () => new Promise(resolve => (send = resolve)))
    await uploads.receive('s', file.id, async () => Buffer.from('good'))
    await uploads.finish('s', file.id)
    send(Buffer.from('evil'))
    await slow
    expect(Buffer.from(await uploads.bytes(file.id)).toString()).toBe('good')
    rmSync(dir, { recursive: true })
  })

  it('leaves no row behind if the store has no address to give, and one stuck file does not stop the others', async () => {
    const { uploads, bytes, store } = makeUploads(db)
    const failing = makeUploads(db, { store: { ...store, putUrl: async () => { throw new Error('no key') } } })
    await expect(failing.uploads.start('n', { kind: 'note', name: 'a', type: '', size: 4 })).rejects.toThrow('no key')
    expect(await db.usage('n')).toEqual({ files: 0, bytes: 0 })
    const createdAt = new Date(Date.now() - DAY - 1000)
    for (const id of ['stuck', 'loose1', 'loose2']) {
      await db.add(row(id, { state: 'removed', createdAt }))
      bytes.set(id, Buffer.from('x'))
    }
    const { remove } = store
    store.remove = async id => (id === 'stuck' ? Promise.reject(new Error('locked')) : remove(id))
    await expect(uploads.cleanUp()).rejects.toThrow('1 files')
    expect([...bytes.keys()]).toEqual(['stuck'])
    store.remove = remove
    await uploads.cleanUp()
  })

  it('removes everything of a deleted account, and nothing of others', async () => {
    const { uploads, add, bytes } = makeUploads(db)
    for (let i = 0; i < 45; i++) await add('leaver')
    const other = await add('stayer')
    await uploads.removeUser('leaver')
    expect([...bytes.keys()]).toEqual([other.id])
    expect((await uploads.list('leaver')).files).toEqual([])
  })

  it('refuses forged and broken requests', async () => {
    const { uploads, store } = makeUploads(db)
    const handler = createUploadsHandler({ uploads, store, basePath: '/api/uploads', getUserId: async () => 'h' })
    const post = (body: string, type = 'application/json') => handler(new Request('http://x/api/uploads', { method: 'POST', headers: { 'content-type': type }, body }))
    expect((await post('{}', 'text/plain')).status).toBe(415)
    expect((await post('{')).status).toBe(400)
    expect((await post('{"kind":"note","name":"a","type":"","size":"5"}')).status).toBe(400)
    expect((await post(`{"kind":"${'x'.repeat(20_000)}"}`)).status).toBe(413)
    for (const size of [1.5, -1]) expect((await post(JSON.stringify({ kind: 'note', name: 'a', type: '', size }))).status).toBe(400)
  })
})

describe('S3Files', () => {
  it('signs the size, the header and how the file is shown, but never puts the secret into an address', async () => {
    vi.stubEnv('S3_BUCKET_URL', 'https://b.s3.eu-central-1.amazonaws.com/')
    vi.stubEnv('S3_KEY', '')
    expect(() => new S3Files()).not.toThrow() // a build has no secrets
    await expect(new S3Files().putUrl('a', 5)).rejects.toThrow('S3_KEY')
    vi.stubEnv('S3_KEY', 'key')
    vi.stubEnv('S3_SECRET', 'top-secret')
    const { url } = await new S3Files().putUrl('a', 5)
    expect(new URL(url).searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;host;if-none-match')
    expect(url).toContain('eu-central-1')
    const get = await new S3Files().getUrl('a', { type: 'image/png', disposition: "inline; filename*=UTF-8''a%20b" })
    expect(new URL(get).searchParams.get('response-content-disposition')).toBe("inline; filename*=UTF-8''a%20b")
    expect(url + get).not.toContain('top-secret')
    vi.unstubAllEnvs()
  })
})
