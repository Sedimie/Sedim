import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { startApp } from '../src/sedim/testing'

let app: Awaited<ReturnType<typeof startApp>>

before(async () => {
  app = await startApp({ env: { TEAM_DOMAIN: 'team.test', MAIL_FILE: join(mkdtempSync(join(tmpdir(), 'app-members-')), 'mail.jsonl') } })
})
after(() => app.stop())

const PASSWORD = 'correct horse battery'

async function signUp(email: string, name: string) {
  const v = app.visitor()
  const res = await v.post('/auth/signup', { email, password: PASSWORD, name, acceptTerms: true })
  assert.equal(res.status, 201, `signup ${email}: ${JSON.stringify(res.body)}`)
  return v
}

test('guests add only team members, team members add anyone', async () => {
  await signUp('add-team@team.test', 'AT')
  await signUp('add-guest-b@guest.test', 'AB')
  await signUp('add-team2@team.test', 'AT2')
  const guest = await signUp('add-guest-a@guest.test', 'AA')
  const team = await signUp('add-team3@team.test', 'AT3')

  const group = await guest.post('/chat/conversations', { emails: ['add-team@team.test'], title: 'g' })
  assert.ok(group.status >= 200 && group.status < 300)
  const id = group.body.conversation.id

  const addGuest = await guest.post(`/chat/conversations/${id}/members`, { email: 'add-guest-b@guest.test' })
  assert.ok(addGuest.status >= 400, 'guest should not add a guest')

  const addTeam = await guest.post(`/chat/conversations/${id}/members`, { email: 'add-team2@team.test' })
  assert.ok(addTeam.status >= 200 && addTeam.status < 300, 'guest should add a team member')

  const teamGroup = await team.post('/chat/conversations', { emails: ['add-team@team.test'], title: 't' })
  const teamId = teamGroup.body.conversation.id
  const teamAddsGuest = await team.post(`/chat/conversations/${teamId}/members`, { email: 'add-guest-b@guest.test' })
  assert.ok(teamAddsGuest.status >= 200 && teamAddsGuest.status < 300, 'team member should add a guest')
})
