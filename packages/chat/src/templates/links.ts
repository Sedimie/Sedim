// src/sedim/chat/links.ts
// Connects chat to the other Sedim modules in this app. `sedim add` keeps this file up to date.

// #if notifications
import { notifications } from '../notifications/index.js'
// #endif
// #if uploads
import { uploadStore } from '../uploads/config.js'
// #endif
import type { ChatConfig } from './handler.js'

export const chatLinks: Partial<ChatConfig> = {
  // #if notifications
  // to the devices of the module notifications, where people can turn off the messages of the chat
  notify: (to, notice, messageId) => notifications.send('chat.message', { to, ...notice, key: messageId }),
  // #if push
  // the button in the chat turns on the same devices. Read when it is used, because the modules can load in any order
  push: {
    get publicKey() {
      return notifications.push.publicKey
    },
    set: (...input) => notifications.push.set(...input),
  },
  // #endif
  // #endif
  // #if uploads
  // new attachments go into the bucket of the module uploads. Older ones stay where they are, and can still be read
  sharedFiles: {
    save: (id, bytes) => uploadStore.save(`chat-${id}`, bytes),
    read: id => uploadStore.read(`chat-${id}`),
    remove: id => uploadStore.remove(`chat-${id}`),
  },
  // #endif
}
