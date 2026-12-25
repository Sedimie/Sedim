// src/sedim/chat/ui/Chat.tsx
// A complete chat screen. It has class names but no styles of its own: import chat.css, or write yours.

'use client'

import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { type ChatConversation, type ChatMessage, chatApi } from './chat-client'
// #if push
import { PushButton } from './PushButton'
// #endif
import { type UseChat, useChat } from './use-chat'

const ERRORS: Record<string, string> = {
  'network-error': 'No connection. Check your network and try again.',
  'rate-limited': 'That was a lot at once. Wait a minute and try again.',
  'user-not-found': 'Nobody with that email uses this chat.',
  'title-required': 'Give the group a name.',
  'too-long': 'That is too long. Messages can have 4,000 characters, and files 10 MB.',
  'group-full': 'This group is full.',
  'not-allowed': 'You may not do that here.',
  'reply-not-found': 'The message you answered is gone.',
  'file-empty': 'That file is empty.',
  'too-many-files': 'Send at most 10 files at once.',
  'too-many-reactions': 'This message has enough different reactions.',
  blocked: 'You cannot write to each other because one of you blocked the other.',
}

const explain = (err: unknown) => ERRORS[err instanceof Error ? err.message : String(err)] ?? 'Something went wrong. Try again.'

const nameIn = (conversation: ChatConversation, userId: string) =>
  conversation.members.find(m => m.userId === userId)?.name ?? 'Former member'

function titleOf(conversation: ChatConversation, me: string): string {
  return conversation.title ?? conversation.members.find(m => m.userId !== me)?.name ?? 'Conversation'
}

const REACTIONS = ['👍', '❤️', '😂', '🎉', '😮', '😢']

const timeOf = (date: string) => new Date(date).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
const dayOf = (date: string) => new Date(date).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })

export function Chat() {
  const chat = useChat()
  const [starting, setStarting] = useState(false)
  const [found, setFound] = useState<ChatMessage[] | null>(null)

  if (chat.status === 'signed-out') return <p className="chat-notice">Your session ended. Sign in again to use the chat.</p>

  return (
    <div className="chat" data-open={chat.active || starting ? '' : undefined}>
      <aside className="chat-list" aria-label="Conversations">
        <header>
          <h2>Messages</h2>
          {
            // #if push
            <PushButton />
            // #endif
          }
          <button type="button" onClick={() => setStarting(true)}>
            New
          </button>
        </header>
        <Search onResult={setFound} />
        {chat.status === 'connecting' && (
          <p className="chat-notice" role="status">
            Connecting…
          </p>
        )}
        {chat.status === 'online' && chat.conversations.length === 0 && (
          <p className="chat-notice">No conversations yet. Press New and enter someone’s email.</p>
        )}
        {found && (
          <ul aria-label="Found messages">
            {found.length === 0 && <li className="chat-notice">No message has these words.</li>}
            {found.map(m => {
              const c = chat.conversations.find(known => known.id === m.conversationId)
              return (
                <li key={m.id}>
                  <button type="button" onClick={() => void chat.open(m.conversationId).catch(() => {})}>
                    <strong>{c ? titleOf(c, chat.me) : 'Older conversation'}</strong>
                    <time dateTime={m.createdAt}>{new Date(m.createdAt).toLocaleDateString()}</time>
                    <span className="chat-found">{m.body}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
        <ul hidden={found !== null}>
          {chat.conversations.map(c => (
            <li key={c.id}>
              <button
                type="button"
                aria-current={c.id === chat.active?.id || undefined}
                onClick={() => {
                  setStarting(false)
                  chat.open(c.id).catch(() => {})
                }}
              >
                <strong>{titleOf(c, chat.me)}</strong>
                {c.unread > 0 && (
                  <b className="chat-unread">
                    {c.unread > 99 ? '99+' : c.unread}
                    <span className="chat-hidden"> unread</span>
                  </b>
                )}
                <span className="chat-preview">{preview(c, chat.me)}</span>
              </button>
            </li>
          ))}
        </ul>
        {chat.hasMoreConversations && !found && (
          <button type="button" onClick={() => void chat.loadMoreConversations().catch(() => {})}>
            Show older conversations
          </button>
        )}
      </aside>

      {starting ? (
        <StartForm
          onClose={() => setStarting(false)}
          onStart={async (emails, title, announcement) => {
            await chat.start(emails, title, announcement)
            setStarting(false)
          }}
        />
      ) : chat.active ? (
        <Thread key={chat.active.id} chat={chat} conversation={chat.active} />
      ) : (
        <p className="chat-notice chat-main">Pick a conversation to read it here.</p>
      )}
    </div>
  )
}

function Search({ onResult }: { onResult: (found: ChatMessage[] | null) => void }) {
  const [text, setText] = useState('')
  useEffect(() => {
    if (!text.trim()) return onResult(null)
    let isLatest = true
    const timer = setTimeout(() => {
      chatApi.search(text).then(
        r => isLatest && onResult(r.messages),
        () => isLatest && onResult([]),
      )
    }, 300)
    return () => {
      isLatest = false
      clearTimeout(timer)
    }
  }, [text, onResult])
  return <input type="search" className="chat-search" aria-label="Search messages" placeholder="Search" value={text} maxLength={100} onChange={e => setText(e.target.value)} />
}

/** The text of a message, or its files if it has none. */
const textOf = (m: ChatMessage) => m.body || m.files.map(f => f.name).join(', ')

function preview({ lastMessage, isDirect, ...rest }: ChatConversation, me: string): string {
  if (!lastMessage) return 'No messages yet'
  const text = lastMessage.deletedAt ? 'Message deleted' : textOf(lastMessage)
  if (lastMessage.senderId === me) return `You: ${text}`
  return isDirect ? text : `${nameIn({ lastMessage, isDirect, ...rest }, lastMessage.senderId)}: ${text}`
}

function StartForm({ onStart, onClose }: { onStart: (emails: string[], title?: string, announcement?: boolean) => Promise<void>; onClose: () => void }) {
  const [emails, setEmails] = useState('')
  const [title, setTitle] = useState('')
  const [announcement, setAnnouncement] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const list = emails.split(/[\s,;]+/).filter(Boolean)
  const isGroup = list.length > 1 || title.trim() !== ''

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError('')
    await onStart(list, isGroup ? title : undefined, isGroup && announcement).catch(err => {
      setError(explain(err))
      setBusy(false)
    })
  }

  return (
    <form className="chat-main chat-start" onSubmit={submit}>
      <h2>New conversation</h2>
      <label>
        Email addresses
        <input value={emails} onChange={e => setEmails(e.target.value)} placeholder="sam@example.com, kim@example.com" autoComplete="off" autoCapitalize="none" required autoFocus />
      </label>
      <label>
        Group name{list.length > 1 ? '' : ' (only for a group)'}
        <input value={title} onChange={e => setTitle(e.target.value)} maxLength={100} required={list.length > 1} />
      </label>
      {isGroup && (
        <label className="chat-check">
          <input type="checkbox" checked={announcement} onChange={e => setAnnouncement(e.target.checked)} />
          Only I can write
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      <div>
        <button type="submit" disabled={busy}>
          Start
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  )
}

function Thread({ chat, conversation }: { chat: UseChat; conversation: ChatConversation }) {
  const { me, messages, outgoing, typing } = chat
  const [hasOlder, setHasOlder] = useState(true)
  const [error, setError] = useState('')
  const [showDetails, setShowDetails] = useState(false)
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null)
  // where the reader was when they opened it
  const [readUntil] = useState(conversation.lastSeq - conversation.unread)
  const attempt = (work: Promise<unknown>) => work.then(() => setError(''), err => setError(explain(err)))

  const first = messages[0]
  const others = conversation.members.filter(m => m.userId !== me)
  const isOwner = conversation.members.some(m => m.userId === me && m.role === 'owner')
  const mayWrite = !conversation.announcement || isOwner
  const lastOwn = messages.findLast(m => m.senderId === me && !m.deletedAt)
  const seenBy = lastOwn ? others.filter(m => m.lastReadSeq >= lastOwn.seq) : []

  return (
    <section className="chat-main" aria-label={titleOf(conversation, me)}>
      <header>
        <button type="button" className="chat-back" onClick={() => void chat.open(null)}>
          Back
        </button>
        <h2>{titleOf(conversation, me)}</h2>
        <button type="button" aria-expanded={showDetails} onClick={() => setShowDetails(!showDetails)}>
          Details
        </button>
      </header>
      {showDetails && <Details conversation={conversation} me={me} attempt={attempt} />}

      {/* the reversed column keeps the newest message in view, also when older ones are added */}
      <div className="chat-scroll">
        <div className="chat-messages" role="log" aria-label="Messages">
          {first && first.seq > 1 && hasOlder && (
            <button type="button" onClick={() => void attempt(chat.loadOlder().then(setHasOlder))}>
              Show older messages
            </button>
          )}
          {messages.map((message, i) => {
            const previous = messages[i - 1]
            const next = messages[i + 1]
            const newDay = !previous || dayOf(previous.createdAt) !== dayOf(message.createdAt)
            const firstUnread = message.seq > readUntil && (previous?.seq ?? 0) <= readUntil && message.senderId !== me
            return (
              <div key={message.id}>
                {newDay && <p className="chat-divider">{dayOf(message.createdAt)}</p>}
                {firstUnread && readUntil > 0 && <p className="chat-divider chat-new">New</p>}
                <MessageRow
                  message={message}
                  sender={nameIn(conversation, message.senderId)}
                  isOwn={message.senderId === me}
                  canDelete={message.senderId === me || isOwner}
                  answered={message.replyTo && quote(message.replyTo.senderId && nameIn(conversation, message.replyTo.senderId), message.replyTo.body)}
                  onReply={mayWrite ? () => setReplyTo(message) : undefined}
                  startsGroup={newDay || firstUnread || previous?.senderId !== message.senderId}
                  endsGroup={next?.senderId !== message.senderId || Date.parse(next.createdAt) - Date.parse(message.createdAt) > 300_000}
                  onEdit={body => chat.edit(message.id, body)}
                  onDelete={() => void attempt(chat.remove(message.id))}
                  onReact={emoji => void attempt(chat.react(message, emoji))}
                  me={me}
                  names={ids => ids.map(id => nameIn(conversation, id)).join(', ')}
                />
              </div>
            )
          })}
          {outgoing.map(o => (
            <div key={o.clientId} className="chat-message" data-own="" data-state={o.error ? 'failed' : 'sending'}>
              <p>{[o.body, ...(o.files ?? []).map(f => f.name)].filter(Boolean).join('\n')}</p>
              {o.error && (
                <div role="alert">
                  Not sent. {explain(o.error)}{' '}
                  <button type="button" onClick={() => void chat.resend(o)}>
                    Send again
                  </button>
                  <button type="button" onClick={() => chat.discard(o.clientId)}>
                    Discard
                  </button>
                </div>
              )}
            </div>
          ))}
          {seenBy.length > 0 && lastOwn === messages.at(-1) && (
            <p className="chat-seen">{conversation.isDirect ? 'Seen' : `Seen by ${seenBy.map(m => m.name).join(', ')}`}</p>
          )}
        </div>
      </div>

      <p className="chat-typing" role="status">
        {typing.length > 0 && `${typing.map(id => nameIn(conversation, id)).join(', ')} ${typing.length > 1 ? 'are' : 'is'} typing`}
      </p>
      {error && (
        <p className="chat-error" role="alert">
          {error}
        </p>
      )}
      {replyTo && (
        <p className="chat-replying">
          <span>Answering {quote(nameIn(conversation, replyTo.senderId), textOf(replyTo))}</span>
          <button type="button" onClick={() => setReplyTo(null)}>
            Cancel
          </button>
        </p>
      )}
      {mayWrite ? (
        <Composer
          label={`Message ${titleOf(conversation, me)}`}
          isReply={replyTo !== null}
          onSend={(body, files) => {
            chat.send(body, replyTo?.id, files)
            setReplyTo(null)
          }}
          onType={chat.noteTyping}
        />
      ) : (
        <p className="chat-notice">Only the owner writes here.</p>
      )}
    </section>
  )
}

const quote = (name: string | null, body: string) => (name ? `${name}: ${body || 'a file'}` : 'a message you cannot see')

const sizeOf = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`)

interface MessageRowProps {
  message: ChatMessage
  sender: string
  isOwn: boolean
  canDelete: boolean
  startsGroup: boolean
  endsGroup: boolean
  /** The message it answers, as text. */
  answered: string | null
  onReply: (() => void) | undefined
  onEdit: (body: string) => Promise<void>
  onDelete: () => void
  onReact: (emoji: string) => void
  me: string
  names: (userIds: string[]) => string
}

function MessageRow({ message, sender, isOwn, canDelete, startsGroup, endsGroup, answered, onReply, onEdit, onDelete, onReact, me, names }: MessageRowProps) {
  const [draft, setDraft] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [error, setError] = useState('')

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!draft?.trim()) return
    await onEdit(draft).then(
      () => setDraft(null),
      err => setError(explain(err)),
    )
  }

  return (
    <article className="chat-message" data-own={isOwn ? '' : undefined} data-first={startsGroup ? '' : undefined} data-last={endsGroup ? '' : undefined}>
      {startsGroup && !isOwn && <strong>{sender}</strong>}
      {answered && !message.deletedAt && <blockquote>{answered}</blockquote>}
      {message.deletedAt ? (
        <p className="chat-deleted">Message deleted</p>
      ) : draft === null ? (
        message.body && <p>{message.body}</p>
      ) : (
        <form onSubmit={save}>
          <textarea aria-label="Edit message" value={draft} onChange={e => setDraft(e.target.value)} maxLength={4000} autoFocus />
          {error && <span role="alert">{error}</span>}
          <button type="submit">Save</button>
          <button type="button" onClick={() => setDraft(null)}>
            Cancel
          </button>
        </form>
      )}
      {message.files.length > 0 && (
        <ul className="chat-files">
          {message.files.map(file => (
            <li key={file.id}>
              <a href={chatApi.fileUrl(file.id)} target="_blank" rel="noreferrer">
                {/^image\/(png|jpeg|gif|webp|avif)$/.test(file.type) ? (
                  <img src={chatApi.fileUrl(file.id)} alt={file.name} loading="lazy" />
                ) : (
                  `${file.name} (${sizeOf(file.size)})`
                )}
              </a>
            </li>
          ))}
        </ul>
      )}
      {(message.reactions.length > 0 || picking) && (
        <div className="chat-reactions">
          {message.reactions.map(r => (
            <button key={r.emoji} type="button" aria-pressed={r.userIds.includes(me)} title={names(r.userIds)} onClick={() => onReact(r.emoji)}>
              {r.emoji} {r.userIds.length}
            </button>
          ))}
          {picking &&
            REACTIONS.filter(emoji => !message.reactions.some(r => r.emoji === emoji)).map(emoji => (
              <button
                key={emoji}
                type="button"
                aria-label={`React with ${emoji}`}
                onClick={() => {
                  setPicking(false)
                  onReact(emoji)
                }}
              >
                {emoji}
              </button>
            ))}
        </div>
      )}
      <footer>
        <time dateTime={message.createdAt}>{timeOf(message.createdAt)}</time>
        {message.editedAt && !message.deletedAt && <span>edited</span>}
        {!message.deletedAt && draft === null && (
          <button type="button" aria-expanded={picking} onClick={() => setPicking(!picking)}>
            React
          </button>
        )}
        {!message.deletedAt && draft === null && onReply && (
          <button type="button" onClick={onReply}>
            Reply
          </button>
        )}
        {!message.deletedAt && draft === null && isOwn && (
          <button type="button" onClick={() => setDraft(message.body)}>
            Edit
          </button>
        )}
        {!message.deletedAt && canDelete && (
          <button type="button" onClick={() => window.confirm('Delete this message for everyone?') && onDelete()}>
            Delete
          </button>
        )}
      </footer>
    </article>
  )
}

function Composer({ label, isReply, onSend, onType }: { label: string; isReply: boolean; onSend: (body: string, files: File[]) => void; onType: () => void }) {
  const [body, setBody] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const field = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)

  // grows with the text, up to the max-height in the styles
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again for each text
  useEffect(() => {
    const el = field.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [body])

  useEffect(() => {
    if (isReply) field.current?.focus()
  }, [isReply])

  function submit(event?: FormEvent) {
    event?.preventDefault()
    if (!body.trim() && files.length === 0) return
    onSend(body, files)
    setBody('')
    setFiles([])
    field.current?.focus()
  }

  function onKeyDown(event: KeyboardEvent) {
    // Enter also confirms a word in Japanese, Chinese and Korean input
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    submit()
  }

  return (
    <form className="chat-composer" onSubmit={submit}>
      {files.length > 0 && (
        <ul aria-label="Files to send">
          {files.map((file, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the same file can be picked twice
            <li key={i}>
              {file.name}{' '}
              <button type="button" aria-label={`Remove ${file.name}`} onClick={() => setFiles(files.filter(f => f !== file))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={event => {
          setFiles([...files, ...(event.target.files ?? [])])
          event.target.value = '' // so the same file can be picked again
        }}
      />
      <button type="button" onClick={() => picker.current?.click()}>
        Attach
      </button>
      <textarea
        ref={field}
        rows={1}
        aria-label={label}
        placeholder={label}
        value={body}
        maxLength={4000}
        onKeyDown={onKeyDown}
        onChange={event => {
          setBody(event.target.value)
          onType()
        }}
      />
      <button type="submit" disabled={!body.trim() && files.length === 0}>
        Send
      </button>
    </form>
  )
}

function Details({ conversation, me, attempt }: { conversation: ChatConversation; me: string; attempt: (work: Promise<unknown>) => Promise<void> }) {
  const [email, setEmail] = useState('')
  const [blocked, setBlocked] = useState<string[] | null>(null) // stays null when blocking is off
  const isOwner = conversation.members.some(m => m.userId === me && m.role === 'owner')
  useEffect(() => void chatApi.blocked().then(setBlocked, () => {}), [])

  const toggleBlock = (userId: string) =>
    attempt(
      (blocked?.includes(userId) ? chatApi.unblock(userId) : chatApi.block(userId)).then(() => chatApi.blocked()).then(setBlocked),
    )

  return (
    <div className="chat-details">
      <ul>
        {conversation.members.map(m => (
          <li key={m.userId}>
            <span>
              {m.name}
              {m.userId === me ? ' (you)' : m.role === 'owner' ? ' (owner)' : ''}
            </span>
            {m.userId !== me && blocked && (
              <button type="button" onClick={() => void toggleBlock(m.userId)}>
                {blocked.includes(m.userId) ? 'Unblock' : 'Block'}
              </button>
            )}
            {!conversation.isDirect && (isOwner || m.userId === me) && (
              <button type="button" onClick={() => void attempt(chatApi.removeMember(conversation.id, m.userId))}>
                {m.userId === me ? 'Leave group' : 'Remove'}
              </button>
            )}
          </li>
        ))}
      </ul>
      {isOwner && (
        <form
          onSubmit={event => {
            event.preventDefault()
            void attempt(chatApi.addMember(conversation.id, email).then(() => setEmail('')))
          }}
        >
          <input type="email" aria-label="Email of the person to add" placeholder="kim@example.com" value={email} onChange={e => setEmail(e.target.value)} required />
          <button type="submit">Add</button>
        </form>
      )}
    </div>
  )
}
