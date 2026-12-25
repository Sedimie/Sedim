// src/sedim/uploads/ui/uploads-client.ts
// Typed calls to the API of uploads, for the browser.

// If you change basePath in config.ts, change it here too. If the API is on another origin,
// it must allow this one with CORS and credentials.
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
const API_URL = (typeof process === 'undefined' ? undefined : process.env['NEXT_PUBLIC_API_URL']) ?? env?.['VITE_API_URL'] ?? ''
const BASE = `${API_URL}{{API_BASE_PATH}}`

export interface UploadedFile {
  id: string
  kind: string
  name: string
  type: string
  size: number
  createdAt: string
}

export class UploadRequestError extends Error {
  /** `code` is 'network-error' when the server could not be reached, and 'cancelled' after your signal. */
  constructor(public code: string) {
    super(code)
  }
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(BASE + path, {
    method,
    credentials: 'include',
    ...(signal && { signal }),
    ...(method === 'POST' && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
  }).catch(() => {
    throw new UploadRequestError(signal?.aborted ? 'cancelled' : 'network-error')
  })
  const answer = await response.json().catch(() => ({}))
  if (!response.ok) throw new UploadRequestError(answer.error ?? 'server-error')
  return answer as T
}

/** With XMLHttpRequest, because fetch does not tell how far it is. */
function put(url: string, file: File, { headers, withLogin, onProgress, signal }: { headers: Record<string, string>; withLogin: boolean; onProgress?: ((part: number) => void) | undefined; signal?: AbortSignal | undefined }) {
  return new Promise<void>((resolve, reject) => {
    const fail = (code: string) => reject(new UploadRequestError(code))
    if (signal?.aborted) return fail('cancelled')
    const request = new XMLHttpRequest()
    request.open('PUT', url)
    request.withCredentials = withLogin
    for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value)
    request.upload.onprogress = event => onProgress?.(event.loaded / file.size)
    // 412: the bytes are there already. The last step checks them
    request.onload = () => (request.status < 300 || request.status === 412 ? resolve() : fail(request.status === 401 ? 'unauthorized' : 'server-error'))
    request.onerror = () => fail('network-error')
    request.onabort = () => fail('cancelled')
    signal?.addEventListener('abort', () => request.abort(), { once: true })
    request.send(file)
  })
}

/** Uploads one file. Send the `id` of the answer to your own code, which has to check it with `uploads.own`. */
export async function uploadFile(file: File, { kind = 'file', onProgress, signal }: { kind?: string; /** From 0 to 1. */ onProgress?: (part: number) => void; signal?: AbortSignal } = {}): Promise<UploadedFile> {
  const { file: started, direct } = await call<{ file: UploadedFile; direct: { url: string; headers: Record<string, string> } | null }>('POST', '', { kind, name: file.name, type: file.type, size: file.size }, signal)
  try {
    if (direct) await put(direct.url, file, { headers: direct.headers, withLogin: false, onProgress, signal })
    else await put(`${BASE}/${started.id}`, file, { headers: { 'content-type': 'application/octet-stream' }, withLogin: true, onProgress, signal })
    return (await call<{ file: UploadedFile }>('POST', `/${started.id}/done`, {}, signal)).file
  } catch (err) {
    // gives its place in the limits back. If this fails too, it goes after a day
    void uploadsApi.remove(started.id).catch(() => {})
    throw err
  }
}

export const uploadsApi = {
  /** 30 at a time, the newest first. Pass `next` as `before` for older ones. */
  list: ({ kind, before }: { kind?: string | undefined; before?: string | undefined } = {}) =>
    call<{ files: UploadedFile[]; next: string | null }>('GET', `?${new URLSearchParams({ ...(kind && { kind }), ...(before && { before }) })}`),
  remove: (id: string) => call('DELETE', `/${id}`),
}

/** For `src` and `href`. */
export const fileUrl = (id: string) => `${BASE}/${id}`
