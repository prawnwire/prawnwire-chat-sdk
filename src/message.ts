import type { Attachment, Author, Message, Root } from 'chat'
import type { AgentMessage, AgentSendResult, Prawnwire } from 'prawnwire'
import { chatRuntime } from './chat-runtime'
import { encodeThreadId } from './thread-id'
import type { PrawnwireRawMessage } from './types'

/** Plain text as an mdast tree: email text is not markdown, so it is kept as the writer wrote it. */
export function plainTextAst(text: string): Root {
  const paragraphs = text.split(/\n{2,}/).filter((paragraph) => paragraph.trim() !== '')
  return { type: 'root', children: paragraphs.map((value) => ({ type: 'paragraph', children: [{ type: 'text', value }] })) }
}

/** The chat thread an inbound message belongs to: its conversation, or itself when it has none. */
export const threadOfMessage = (mailbox: string, message: AgentMessage): string =>
  encodeThreadId(message.threadId === null ? { mailbox, kind: 'message', id: message.id } : { mailbox, kind: 'thread', id: message.threadId })

const attachmentType = (mimeType: string): Attachment['type'] => {
  if (mimeType.startsWith('image/')) return 'image'
  if (mimeType.startsWith('audio/')) return 'audio'
  if (mimeType.startsWith('video/')) return 'video'
  return 'file'
}

/** An attachment whose bytes are read from the mailbox when asked for. */
export function attachmentOf(
  client: Prawnwire,
  mailbox: string,
  messageId: string,
  attachment: AgentMessage['attachments'][number],
): Attachment {
  return {
    type: attachmentType(attachment.contentType),
    name: attachment.filename,
    mimeType: attachment.contentType,
    size: attachment.size,
    fetchMetadata: { mailbox, messageId, attachmentId: attachment.id },
    fetchData: async () => Buffer.from((await client.agentMailboxes.messages.downloadAttachment(mailbox, messageId, attachment.id)).content),
  }
}

const validDate = (value: string, fallback: string): Date => {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? new Date(fallback) : date
}

/** A message read from the mailbox, as the Chat SDK's `Message`. */
export function toChatMessage(client: Prawnwire, mailbox: string, message: AgentMessage): Message<PrawnwireRawMessage> {
  const sender = message.from[0]
  const address = sender?.address ?? ''
  const isMe = message.folder === 'sent' || address.toLowerCase() === mailbox
  const raw: PrawnwireRawMessage = { kind: 'received', mailbox, message }
  return new (chatRuntime().Message<PrawnwireRawMessage>)({
    id: message.id,
    threadId: threadOfMessage(mailbox, message),
    text: message.text,
    formatted: plainTextAst(message.text),
    raw,
    author: {
      userId: address,
      userName: address,
      fullName: sender?.name ?? address,
      email: address,
      isBot: isMe ? true : 'unknown',
      isMe,
    } satisfies Author,
    metadata: { dateSent: validDate(message.date, message.receivedAt), edited: false },
    attachments: message.attachments.map((attachment) => attachmentOf(client, mailbox, message.id, attachment)),
    links: message.links.map((link) => ({ url: link.url, ...(link.text ? { title: link.text } : {}) })),
    isMention: !isMe,
  })
}

/** The message the adapter just sent, as the Chat SDK's `Message`. */
export function sentToChatMessage(mailbox: string, threadId: string, text: string, result: AgentSendResult, replyToMessageId: string | null): Message<PrawnwireRawMessage> {
  return new (chatRuntime().Message<PrawnwireRawMessage>)({
    id: result.messageId,
    threadId,
    text,
    formatted: plainTextAst(text),
    raw: { kind: 'sent', mailbox, threadId, text, replyToMessageId, result },
    author: { userId: mailbox, userName: mailbox, fullName: mailbox, email: mailbox, isBot: true, isMe: true },
    metadata: { dateSent: new Date(), edited: false },
    attachments: [],
    isMention: false,
  })
}
