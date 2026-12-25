// src/sedim/auth/passkey-device.ts
// A passkey device in software, for tests. No browser or fingerprint needed.

import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest()
const b64 = (data: Buffer | string) => Buffer.from(data).toString('base64url')

export function passkeyDevice(origin: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const id = randomBytes(16)
  let counter = 0

  const clientData = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
  const authData = (rpId: string, flags: number, extra = Buffer.alloc(0)) => {
    const count = Buffer.alloc(4)
    count.writeUInt32BE(++counter)
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), count, extra])
  }
  const credential = (response: Record<string, string>) => ({ id: b64(id), rawId: b64(id), type: 'public-key', clientExtensionResults: {}, response })

  return {
    /** Answers the options of `passkeys/options`. */
    register(options: { challenge: string; rp: { id?: string } }) {
      const { x, y } = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
      const key = Buffer.concat([
        Buffer.from('a5010203262001215820', 'hex'), Buffer.from(x, 'base64url'), Buffer.from('225820', 'hex'), Buffer.from(y, 'base64url'),
      ])
      const data = authData(options.rp.id!, 0x45, Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, key]))
      const attestation = Buffer.concat([
        Buffer.from('a363666d74646e6f6e656761747453746d74a068617574684461746158', 'hex'), Buffer.from([data.length]), data,
      ])
      return credential({ clientDataJSON: b64(clientData('webauthn.create', options.challenge)), attestationObject: b64(attestation) })
    },
    /** Answers the options of `passkeys/login/options`. */
    signIn(options: { challenge: string; rpId?: string }, flags = 0x05) {
      const data = authData(options.rpId!, flags)
      const client = clientData('webauthn.get', options.challenge)
      const signature = sign('sha256', Buffer.concat([data, sha256(client)]), privateKey)
      return credential({ clientDataJSON: b64(client), authenticatorData: b64(data), signature: b64(signature) })
    },
  }
}
