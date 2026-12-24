import { afterEach, describe, it, expect, vi } from 'vitest'
import { buildMagicLinkEmail, buildPasswordResetEmail, sendEmail, signAws } from '../core/email-transport.js'

describe('email transport', () => {
  describe('buildMagicLinkEmail', () => {
    it('builds email with html and text', () => {
      const email = buildMagicLinkEmail({
        email: 'alice@example.com',
        magicLinkUrl: 'https://example.com/auth/magic-link/verify?token=abc123',
      })
      expect(email.to).toBe('alice@example.com')
      expect(email.subject).toBe('Your sign-in link')
      expect(email.html).toContain('alice@example.com')
      expect(email.html).toContain('https://example.com/auth/magic-link/verify?token=abc123')
      expect(email.text).toContain('alice@example.com')
      expect(email.text).toContain('https://example.com/auth/magic-link/verify?token=abc123')
    })

    it('handles missing email gracefully', () => {
      const email = buildMagicLinkEmail({
        email: '',
        magicLinkUrl: 'https://example.com/auth/magic-link/verify?token=abc123',
      })
      expect(email.html).not.toContain('undefined')
      expect(email.text).not.toContain('undefined')
    })
  })

  describe('buildPasswordResetEmail', () => {
    it('builds email with html and text', () => {
      const email = buildPasswordResetEmail({
        email: 'alice@example.com',
        resetUrl: 'https://example.com/auth/password-reset/confirm?token=xyz',
      })
      expect(email.to).toBe('alice@example.com')
      expect(email.subject).toBe('Reset your password')
      expect(email.html).toContain('alice@example.com')
      expect(email.html).toContain('https://example.com/auth/password-reset/confirm?token=xyz')
      expect(email.text).toContain('alice@example.com')
    })
  })
})
describe('AWS SES', () => {
  afterEach(() => void (vi.unstubAllGlobals(), vi.unstubAllEnvs()))
  const keys = { region: 'us-east-1', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }

  it('signs like the two examples AWS publishes', () => {
    const date = { 'x-amz-date': '20150830T123600Z' }
    const plain = { method: 'GET', path: '/', headers: { host: 'example.amazonaws.com', ...date }, body: '' }
    expect(signAws(plain, { ...keys, service: 'service' })).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    )
    const listUsers = {
      method: 'GET',
      path: '/',
      query: 'Action=ListUsers&Version=2010-05-08',
      headers: { host: 'iam.amazonaws.com', 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', ...date },
      body: '',
    }
    expect(signAws(listUsers, { ...keys, service: 'iam' })).toContain('Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7')
  })

  it('sends a signed request, and refuses to start without keys', async () => {
    const fetched = vi.fn(async (_url: string, _init: RequestInit) => new Response('{}'))
    vi.stubGlobal('fetch', fetched)
    const mail = { to: 'ann@x.io', subject: 'Hi', html: '<p>Hi</p>' }
    await sendEmail(mail, { transport: 'ses', ses: { ...keys, from: 'us@x.io' } })
    const [url, init] = fetched.mock.calls[0]!
    expect(url).toBe('https://email.us-east-1.amazonaws.com/v2/email/outbound-emails')
    expect(init.headers).toMatchObject({ authorization: expect.stringMatching(/^AWS4-HMAC-SHA256 .*\/us-east-1\/ses\/aws4_request, .*Signature=[0-9a-f]{64}$/) })
    expect(JSON.parse(init.body as string)).toMatchObject({ FromEmailAddress: 'us@x.io', Destination: { ToAddresses: ['ann@x.io'] } })

    vi.stubEnv('AWS_ACCESS_KEY_ID', '')
    await expect(sendEmail(mail, { transport: 'ses', ses: { region: 'us-east-1', from: 'us@x.io' } })).rejects.toThrow('AWS_ACCESS_KEY_ID')
  })
})
