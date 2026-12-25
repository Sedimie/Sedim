// src/sedim/chat/ui/PushButton.tsx

'use client'

import { useEffect, useState } from 'react'
import { type PushState, pushState, setPush } from './chat-client'

/** Turns notifications for this device on and off. Shows nothing where the browser has none. */
export function PushButton() {
  const [state, setState] = useState<PushState>('unsupported')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    pushState().then(setState, () => {})
  }, [])

  if (state === 'unsupported') return null

  async function toggle() {
    setBusy(true)
    setState(await setPush(state !== 'on').catch(() => state))
    setBusy(false)
  }
  return (
    <button
      type="button"
      aria-pressed={state === 'on'}
      disabled={busy || state === 'blocked'}
      title={state === 'blocked' ? 'Notifications are blocked in the settings of your browser' : undefined}
      onClick={() => void toggle()}
    >
      {state === 'on' ? 'Mute' : 'Notify me'}
    </button>
  )
}
