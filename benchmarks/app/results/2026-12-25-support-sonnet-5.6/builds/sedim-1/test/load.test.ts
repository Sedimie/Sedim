import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startApp } from '../src/sedim/testing'

test('parallel writes', async () => {
  const app = await startApp({ env: { TEAM_DOMAIN: 'team.io', MAIL_FILE: '/dev/null' } })
  try {
    const people = await Promise.all(
      Array.from({ length: 20 }, (_, i) => app.signUp(`p${i}@team.io`, { name: `P${i}`, acceptTerms: true })),
    )
    const emails = people.slice(1).map((_, i) => `p${i + 1}@team.io`)
    const made = await people[0]!.post('/chat/conversations', { emails, title: 'all' })
    const url = `/chat/conversations/${made.body.conversation.id}/messages`
    const sent = await Promise.all(
      people.flatMap((p, i) => Array.from({ length: 10 }, (_, j) => p.post(url, { body: 'hi', clientId: `m${i}x${j}` }))),
    )
    assert.deepEqual(sent.filter(s => s.status >= 300).map(s => s.status), [], app.log().slice(-1500))
    assert.equal(new Set(sent.map(s => s.body.message.seq)).size, 200)
  } finally {
    app.stop()
  }
})
