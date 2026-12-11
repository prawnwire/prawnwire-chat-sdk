import type { PrawnwireThreadId } from './types'

const PREFIX = 'prawnwire'
const KINDS = { t: 'thread', m: 'message', n: 'new' } as const
const CODES = { thread: 't', message: 'm', new: 'n' } as const

/**
 * `prawnwire:<mailbox>:<kind><id>`, each part percent-encoded so the `:` stays a separator. A `thread` is a conversation the
 * API gave an id; a `message` is one that has no thread id, named by its first message; `new` is a conversation that
 * `openDM` is about to start with an address.
 */
export function encodeThreadId(thread: PrawnwireThreadId): string {
  return `${PREFIX}:${encodeURIComponent(thread.mailbox)}:${CODES[thread.kind]}${encodeURIComponent(thread.id)}`
}

export function decodeThreadId(threadId: string): PrawnwireThreadId {
  const parts = threadId.split(':')
  const [prefix, mailbox, ref] = parts
  const kind = ref === undefined ? undefined : KINDS[ref.charAt(0) as keyof typeof KINDS]
  if (parts.length !== 3 || prefix !== PREFIX || !mailbox || !ref || !kind) {
    throw new Error(`Not a Prawnwire thread id: ${threadId}`)
  }
  return { mailbox: decodeURIComponent(mailbox), kind, id: decodeURIComponent(ref.slice(1)) }
}

export const channelIdOf = (mailbox: string): string => `${PREFIX}:${encodeURIComponent(mailbox)}`
