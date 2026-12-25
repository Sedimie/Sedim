// src/sedim/uploads/s3.ts
// Keeps files in a bucket of S3, or of anything that speaks its language, such as Cloudflare R2 and MinIO.
// Browsers send and load them directly, with addresses that this server signs.

import { AwsClient, AwsV4Signer } from 'aws4fetch'
import type { FileStore } from './files.js'
import type { DirectStore } from './types.js'

/** Large files on slow lines need time, and a store checks this only when the upload starts. */
const PUT_SECONDS = 3600
/** The browser may use an address again for 4 minutes, see handler.ts. */
const GET_SECONDS = 300
/** The store refuses a second file with the same id. */
const ONCE = { 'if-none-match': '*' }

export class S3Files implements FileStore, DirectStore {
  async save(id: string, bytes: Uint8Array): Promise<void> {
    await send('PUT', id, new Uint8Array(bytes), ONCE)
  }
  async read(id: string): Promise<Uint8Array | null> {
    const response = await send('GET', id)
    return response && new Uint8Array(await response.arrayBuffer())
  }
  async remove(id: string): Promise<void> {
    await send('DELETE', id)
  }
  async size(id: string): Promise<number | null> {
    const response = await send('HEAD', id)
    return response && Number(response.headers.get('content-length'))
  }

  /** The size is signed, so the store refuses anything longer. And it can be used once, so a file never changes. */
  async putUrl(id: string, size: number): Promise<{ url: string; headers: Record<string, string> }> {
    return { url: await sign('PUT', id, { 'X-Amz-Expires': String(PUT_SECONDS) }, { ...ONCE, 'content-length': String(size) }), headers: ONCE }
  }
  getUrl(id: string, { type, disposition }: { type: string; disposition: string }): Promise<string> {
    return sign('GET', id, { 'X-Amz-Expires': String(GET_SECONDS), 'response-content-type': type, 'response-content-disposition': disposition })
  }
}

// read when it is used, because a build has no secrets
function need(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Uploads need ${name}, see sedim/uploads/AGENTS.md`)
  return value
}
const account = () => ({
  accessKeyId: need('S3_KEY'),
  secretAccessKey: need('S3_SECRET'),
  service: 's3',
  // AWS and Cloudflare have it in the address
  ...(process.env['S3_REGION'] && { region: process.env['S3_REGION'] }),
})
const addressOf = (id: string) => new URL(`${need('S3_BUCKET_URL').replace(/\/$/, '')}/${id}`)

/** Null if it is not there. */
async function send(method: string, id: string, body?: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}): Promise<Response | null> {
  const response = await new AwsClient({ ...account(), retries: 3 }).fetch(addressOf(id).href, { method, headers, ...(body && { body }) })
  // 412: this id has its file already
  if (response.ok || response.status === 412) return response
  // for HEAD there is no body with the reason
  const reason = await response.text()
  if (response.status === 404) return null
  throw new Error(`The file store answered ${response.status} to ${method}. ${reason.slice(0, 300)}`)
}

async function sign(method: string, id: string, query: Record<string, string>, headers: Record<string, string> = {}): Promise<string> {
  const url = addressOf(id)
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value)
  const signed = await new AwsV4Signer({ ...account(), method, url: url.href, headers, signQuery: true, allHeaders: true }).sign()
  return signed.url.href
}
