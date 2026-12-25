import { expect, it, vi } from 'vitest'
import { S3Files } from '../s3'

// Needs S3_BUCKET_URL, S3_KEY and S3_SECRET, for example of MinIO in Docker
it.skipIf(!process.env['S3_BUCKET_URL'])('works with a real bucket', async () => {
  const s3 = new S3Files()
  const id = crypto.randomUUID()
  expect([await s3.size(id), await s3.read(id)]).toEqual([null, null])
  const put = async (size: number, body: string, headers?: Record<string, string>) => {
    const to = await s3.putUrl(id, size)
    return (await fetch(to.url, { method: 'PUT', headers: headers ?? to.headers, body })).ok
  }
  expect([await put(5, '123456'), await put(5, '1234'), await put(5, '12345', {})]).toEqual([false, false, false])
  expect([await put(5, '12345'), await put(5, 'abcde')]).toEqual([true, false]) // once
  expect(await s3.size(id)).toBe(5)

  const disposition = "inline; filename*=UTF-8''%C3%9C%20b%27.png"
  const part = await fetch(await s3.getUrl(id, { type: 'image/png', disposition }), { headers: { range: 'bytes=1-2' } })
  expect([part.status, await part.text(), part.headers.get('content-type'), part.headers.get('content-disposition')]).toEqual([206, '23', 'image/png', disposition])
  expect((await fetch(`${process.env['S3_BUCKET_URL']}/${id}`)).status).toBe(403)

  await s3.save(id, Buffer.from('other'))
  expect(Buffer.from((await s3.read(id))!).toString()).toBe('12345')
  await s3.remove(id)
  await s3.remove(id)
  expect(await s3.read(id)).toBeNull()
  vi.stubEnv('S3_SECRET', 'wrong')
  await expect(s3.read(id)).rejects.toThrow('403')
  vi.unstubAllEnvs()
}, 30_000)
