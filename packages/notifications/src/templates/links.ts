// src/sedim/notifications/links.ts
// Connects notifications to the other Sedim modules in this app. `sedim add` keeps this file up to date.

import type { Kinds, Task } from './service.js'

export const linkedKinds = {
  // #if chat
  'chat.message': { label: 'Chat messages', channels: ['push'] },
  // #endif
  // #if payments
  // on every channel there is, and nobody can turn it off
  'payments.failed': { label: 'Failed payments', required: true },
  // #endif
} satisfies Kinds

// #if jobs
/** Emails and pushes become background jobs, so none is lost, and those that fail are tried again. */
export const queue = async (task: Task, key: string): Promise<unknown> => {
  // loaded when it is used, because jobs can import notifications too
  const [{ jobs }, { sealTask }] = await Promise.all([import('../jobs/index.js'), import('./jobs.js')])
  return jobs.add(`notifications.${task.channel}` as 'notifications.email', sealTask(task, key), { key })
}
// #endif
// #if alone
export const queue: ((task: Task, key: string) => Promise<unknown>) | undefined = undefined
// #endif
