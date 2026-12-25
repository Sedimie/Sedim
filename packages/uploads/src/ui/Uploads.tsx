// src/sedim/uploads/ui/Uploads.tsx
// A place to pick or drop files, and the list of them. They have class names but no styles of their own:
// import uploads.css, or write yours.

'use client'

import { type DragEvent, useRef, useState } from 'react'
import { type Sending, useSending, useUploads } from './use-uploads'
import { fileUrl, type UploadedFile } from './uploads-client'

const PROBLEMS: Record<string, string> = {
  'file-too-big': 'This file is too big.',
  'file-empty': 'This file is empty.',
  'type-not-allowed': 'This type of file does not work here.',
  'storage-full': 'Your storage is full. Delete something first.',
  'not-allowed': 'You cannot upload files here.',
  unauthorized: 'Your session ended. Sign in again.',
}
const problemOf = (code: string) => PROBLEMS[code] ?? 'That did not work. Check your connection and try again.'

function sizeOf(bytes: number): string {
  const step = Math.min(3, Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1000)))
  const number = bytes / 1000 ** step
  return `${number.toLocaleString([], { maximumFractionDigits: number < 10 ? 1 : 0 })} ${['B', 'KB', 'MB', 'GB'][step]}`
}

interface PickerProps {
  /** Which files the picker offers, such as "image/*". What is allowed is decided in kinds.ts. */
  accept?: string | undefined
  multiple?: boolean | undefined
  label?: string | undefined
}

function Picker({ accept, multiple = true, label, onFiles }: PickerProps & { onFiles(files: File[]): void }) {
  const input = useRef<HTMLInputElement>(null)
  const [isOver, setIsOver] = useState(false)
  function drop(event: DragEvent) {
    event.preventDefault()
    setIsOver(false)
    const files = [...event.dataTransfer.files]
    if (files.length > 0) onFiles(multiple ? files : files.slice(0, 1))
  }
  return (
    <div
      className="uploads-picker"
      data-over={isOver ? '' : undefined}
      onDragOver={event => {
        event.preventDefault()
        setIsOver(true)
      }}
      onDragLeave={() => setIsOver(false)}
      onDrop={drop}
    >
      <button type="button" onClick={() => input.current?.click()}>
        {label ?? (multiple ? 'Choose files' : 'Choose a file')}
      </button>
      <span>or drop {multiple ? 'them' : 'it'} here</span>
      <input
        ref={input}
        type="file"
        hidden
        accept={accept}
        multiple={multiple}
        onChange={event => {
          onFiles([...(event.target.files ?? [])])
          event.target.value = '' // so the same file can be picked again
        }}
      />
    </div>
  )
}

function OnTheWay({ sending, retry, cancel }: Pick<ReturnType<typeof useSending>, 'sending' | 'retry' | 'cancel'>) {
  if (sending.length === 0) return null
  return (
    <ul aria-label="Uploading">
      {sending.map((one: Sending) => (
        <li key={one.key}>
          <div>
            <strong>{one.file.name}</strong>
            {one.error ? <span role="alert">{problemOf(one.error)}</span> : <progress value={one.progress} aria-label={`Uploading ${one.file.name}`} />}
          </div>
          {/* the others would only fail again */}
          {one.error && (!PROBLEMS[one.error] || one.error === 'storage-full') && (
            <button type="button" aria-label={`Try ${one.file.name} again`} onClick={() => retry(one)}>
              Try again
            </button>
          )}
          <button type="button" aria-label={`${one.error ? 'Dismiss' : 'Cancel'} ${one.file.name}`} onClick={() => cancel(one.key)}>
            {one.error ? 'Dismiss' : 'Cancel'}
          </button>
        </li>
      ))}
    </ul>
  )
}

/** For your own forms: calls `onUploaded` with each file that has arrived. */
export function UploadButton({ kind = 'file', onUploaded, ...picker }: PickerProps & { kind?: string; onUploaded(file: UploadedFile): void }) {
  const { send, ...rest } = useSending(kind, onUploaded)
  return (
    <div className="uploads">
      <Picker {...picker} onFiles={send} />
      <OnTheWay {...rest} />
    </div>
  )
}

/** The files of the signed-in user, with a place to add more. */
export function Uploads({ kind = 'file', ...picker }: PickerProps & { kind?: string }) {
  const { status, files, hasMore, load, loadMore, remove, send, ...rest } = useUploads(kind)
  const [asking, setAsking] = useState<string | null>(null)
  const [error, setError] = useState('')
  const attempt = (work: Promise<unknown>) => {
    setError('')
    work.catch(() => setError(problemOf('')))
  }

  if (status === 'loading') return <p className="uploads">Loading...</p>
  if (status === 'signed-out') return <p className="uploads">{problemOf('unauthorized')}</p>
  if (status === 'failed') {
    return (
      <p className="uploads">
        Your files could not be loaded.{' '}
        <button type="button" onClick={() => void load()}>
          Try again
        </button>
      </p>
    )
  }
  return (
    <section className="uploads" aria-label="Files">
      <h2>Files</h2>
      <Picker {...picker} onFiles={send} />
      <OnTheWay {...rest} />
      {error && <p role="alert">{error}</p>}
      {files.length === 0 && <p>Nothing here yet.</p>}
      <ul>
        {files.map(file => (
          <li key={file.id}>
            {/^image\/(png|jpeg|gif|webp|avif)$/.test(file.type) ? <img src={fileUrl(file.id)} alt="" loading="lazy" /> : <i aria-hidden="true">{file.name.split('.').slice(1).at(-1)?.slice(0, 4) ?? ''}</i>}
            <div>
              <a href={fileUrl(file.id)} target="_blank" rel="noreferrer">
                {file.name}
              </a>
              <span>
                {sizeOf(file.size)}, {new Date(file.createdAt).toLocaleDateString()}
              </span>
            </div>
            {asking === file.id && (
              <button type="button" onClick={() => setAsking(null)}>
                Keep
              </button>
            )}
            <button
              type="button"
              data-danger={asking === file.id ? '' : undefined}
              aria-label={asking === file.id ? `Delete ${file.name} for good` : `Delete ${file.name}`}
              onClick={() => (asking === file.id ? attempt(remove(file.id)) : setAsking(file.id))}
            >
              {asking === file.id ? 'Delete for good' : 'Delete'}
            </button>
          </li>
        ))}
      </ul>
      {hasMore && (
        <button type="button" onClick={() => attempt(loadMore())}>
          Show older ones
        </button>
      )}
    </section>
  )
}
