// src/sedim/people.ts
// How the checks of Sedim sign someone up in your app. If your signup needs more, such as an invitation
// or a role, add it here. The people of one check have to be allowed to chat with each other.

import type { Person, startApp } from './testing'

export type App = Awaited<ReturnType<typeof startApp>>

export function newPerson(app: App, email: string): Promise<Person> {
  return app.signUp(email, {})
}
