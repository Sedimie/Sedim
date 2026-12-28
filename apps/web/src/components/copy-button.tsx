'use client'

import { useState } from 'react'

export function CopyButton({ text, label = 'Copy', className }: { text: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false)

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      /* clipboard unavailable */
    }
  }

  return (
    <button type="button" className={`copy-btn${className ? ` ${className}` : ''}`} onClick={handleCopy} aria-label={`Copy: ${text}`}>
      {copied ? 'Copied' : label}
    </button>
  )
}
