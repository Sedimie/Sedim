import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveRequestedFeatures } from '../../src/thinker/prompt-features'

const manifest = (name: string) =>
  JSON.parse(readFileSync(path.resolve(__dirname, `../../../../registry/${name}/latest.json`), 'utf8'))
const auth = manifest('auth')
const chat = manifest('chat')

describe('resolveRequestedFeatures', () => {
  it('fills in what was not asked for', () => {
    expect(resolveRequestedFeatures(chat, [])).toEqual(['sedim-auth', 'single-server', 'everyone', 'styled'])
    expect(resolveRequestedFeatures(auth, ['email-password'], [], 'headless')).toContain('headless')
    expect(resolveRequestedFeatures(auth, ['email-password', 'minimal'])).toContain('themed')
    expect(resolveRequestedFeatures(auth, ['email-password', 'themed'])).toContain('modern')
  })

  it('answers a question that is newer than the install, for upgrades', () => {
    expect(resolveRequestedFeatures(chat, [], ['redis', 'everyone', 'styled'])).toEqual(['sedim-auth'])
  })

  it('does not answer again what is installed', () => {
    expect(resolveRequestedFeatures(chat, ['redis'], ['sedim-auth', 'single-server', 'separate-companies', 'headless'])).toEqual(['redis'])
    expect(resolveRequestedFeatures(auth, [], ['email-password', 'tailwind', 'session-cookie'])).toEqual([])
  })

  it('explains what it cannot do', () => {
    expect(() => resolveRequestedFeatures(auth, ['paswords'])).toThrow(/no feature "paswords".*email-password/s)
    expect(() => resolveRequestedFeatures(auth, [])).toThrow('--with')
    expect(() => resolveRequestedFeatures(chat, ['redis', 'single-server'])).toThrow('Choose one delivery')
  })
})
