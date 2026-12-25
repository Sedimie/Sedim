// src/sedim/uploads/ui/use-uploads.ts
// The files of the signed-in user, and those on their way. Build your own screen on it, or use the components in Uploads.tsx.

'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { type UploadedFile, uploadFile, UploadRequestError, uploadsApi } from './uploads-client'

/** More would only slow each other down. */
const AT_ONCE = 3

export interface Sending {
  key: number
  kind: string
  file: File
  /** From 0 to 1. */
  progress: number
  /** The code of what went wrong. */
  error: string | null
}
const codeOf = (err: unknown) => (err instanceof UploadRequestError ? err.code : 'server-error')

/** Uploads files and knows how far they are. */
export function useSending(kind: string, onUploaded: (file: UploadedFile) => unknown) {
  const [sending, setSending] = useState<Sending[]>([])
  const nextKey = useRef(0)
  const waiting = useRef<Sending[]>([])
  const running = useRef(0)
  const stops = useRef(new Map<number, AbortController>())
  const latest = useRef(onUploaded)
  useEffect(() => void (latest.current = onUploaded))
  // leaving the page ends them
  useEffect(() => {
    const all = stops.current
    return () => {
      waiting.current = []
      for (const stop of all.values()) stop.abort()
    }
  }, [])

  const change = (key: number, to: Partial<Sending>) => setSending(all => all.map(s => (s.key === key ? { ...s, ...to } : s)))
  const drop = (key: number) => setSending(all => all.filter(s => s.key !== key))

  const work = useCallback(async () => {
    if (running.current >= AT_ONCE) return
    running.current++
    for (let next = waiting.current.shift(); next; next = waiting.current.shift()) {
      const { key, kind, file } = next
      const stop = new AbortController()
      stops.current.set(key, stop)
      try {
        const uploaded = await uploadFile(file, { kind, signal: stop.signal, onProgress: progress => change(key, { progress }) })
        drop(key)
        latest.current(uploaded)
      } catch (err) {
        if (codeOf(err) !== 'cancelled') change(key, { error: codeOf(err) })
      }
      stops.current.delete(key)
    }
    running.current--
  }, [])

  const add = (some: Sending[]) => {
    waiting.current.push(...some)
    for (const _ of some.slice(0, AT_ONCE)) void work()
  }
  return {
    sending,
    send(files: Iterable<File>) {
      const some = [...files].map(file => ({ key: nextKey.current++, kind, file, progress: 0, error: null }))
      setSending(all => [...all, ...some])
      add(some)
    },
    retry(one: Sending) {
      change(one.key, { progress: 0, error: null })
      add([one])
    },
    /** Stops an upload, or takes a failed one off the list. */
    cancel(key: number) {
      waiting.current = waiting.current.filter(s => s.key !== key)
      stops.current.get(key)?.abort()
      drop(key)
    },
  }
}

export type FilesStatus = 'loading' | 'ready' | 'failed' | 'signed-out'

export function useUploads(kind: string) {
  const [status, setStatus] = useState<FilesStatus>('loading')
  const [files, setFiles] = useState<UploadedFile[]>([])
  const [next, setNext] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const page = await uploadsApi.list({ kind })
      setFiles(page.files)
      setNext(page.next)
      setStatus('ready')
    } catch (err) {
      setStatus(codeOf(err) === 'unauthorized' ? 'signed-out' : 'failed')
    }
  }, [kind])
  useEffect(() => void load(), [load])

  const known = (all: UploadedFile[], more: UploadedFile[]) => [...all, ...more.filter(f => !all.some(a => a.id === f.id))]
  return {
    status,
    files,
    hasMore: next !== null,
    load,
    async loadMore() {
      if (!next) return
      const page = await uploadsApi.list({ kind, before: next })
      setFiles(all => known(all, page.files))
      setNext(page.next)
    },
    async remove(id: string) {
      await uploadsApi.remove(id)
      setFiles(all => all.filter(f => f.id !== id))
    },
    // one of another kind can still arrive after the kind has changed
    ...useSending(kind, file => file.kind === kind && setFiles(all => known([file], all))),
  }
}
