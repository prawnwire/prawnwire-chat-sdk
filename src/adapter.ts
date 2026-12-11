import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  ChatInstance,
  EmojiValue,
  FetchOptions,
  FetchResult,
  Message,
  RawMessage,
  Root,
  StreamChunk,
  ThreadInfo,
  WebhookOptions,
} from 'chat'
import { Prawnwire, PrawnwireError, webhooks } from 'prawnwire'
import type { AgentMessageReceivedData, AgentThreadDetails, WebhookEvent } from 'prawnwire'
import { cardToText } from './card-text'
import { chatRuntime, loadChat } from './chat-runtime'
import { attachmentOf, sentToChatMessage, threadOfMessage, toChatMessage } from './message'
import { channelIdOf, decodeThreadId, encodeThreadId } from './thread-id'
import type { PrawnwireAdapterConfig, PrawnwireRawMessage, PrawnwireThreadId } from './types'

const DEFAULT_DEDUPE_TTL_MS = 48 * 60 * 60 * 1000
const DEFAULT_FETCH_LIMIT = 20
const SIGNATURE_HEADER = 'prawnwire-signature'

const json = (status: number, body: Record<string, unknown>): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/**
 * The Chat SDK adapter for a Prawnwire agent mailbox.
 *
 * Mail arrives by the `agent.message.received` webhook, which `handleWebhook` verifies and answers; the adapter then reads the
 * message by its id and gives it to the Chat SDK. A post goes out as a reply in the same conversation. A mailbox cannot edit or
 * delete sent mail, react, or show typing: those calls reject with the Chat SDK's `NotImplementedError`.
 */
export class PrawnwireAdapter implements Adapter<PrawnwireThreadId, PrawnwireRawMessage> {
  readonly name = 'prawnwire'
  readonly userName: string
  readonly botUserId: string
  readonly #mailbox: string
  readonly #client: Prawnwire
  readonly #secret: string
  readonly #toleranceSeconds: number | undefined
  readonly #dedupeTtlMs: number
  readonly #newThreadSubject: string
  #chat: ChatInstance | undefined

  constructor(config: PrawnwireAdapterConfig) {
    const mailbox = config.mailbox?.trim().toLowerCase()
    if (!mailbox || !mailbox.includes('@')) {
      throw new Error('PrawnwireAdapter needs the address of the agent mailbox: createPrawnwireAdapter({ mailbox: "agent@example.com" }).')
    }
    const secret = config.webhookSecret ?? process.env.PRAWNWIRE_WEBHOOK_SECRET
    if (!secret) {
      throw new Error('PrawnwireAdapter needs the webhook secret: pass webhookSecret or set PRAWNWIRE_WEBHOOK_SECRET.')
    }
    this.#mailbox = mailbox
    this.#secret = secret
    this.#toleranceSeconds = config.webhookToleranceSeconds
    this.#dedupeTtlMs = config.dedupeTtlMs ?? DEFAULT_DEDUPE_TTL_MS
    this.#newThreadSubject = config.newThreadSubject ?? 'New message'
    this.userName = config.userName ?? mailbox.split('@')[0] ?? mailbox
    this.botUserId = mailbox
    this.#client =
      config.client ??
      new Prawnwire(config.apiKey, {
        ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
        ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
        ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
      })
  }

  async initialize(chat: ChatInstance): Promise<void> {
    await loadChat()
    this.#chat = chat
  }

  encodeThreadId(thread: PrawnwireThreadId): string {
    return encodeThreadId(thread)
  }

  decodeThreadId(threadId: string): PrawnwireThreadId {
    return decodeThreadId(threadId)
  }

  channelIdFromThreadId(threadId: string): string {
    return channelIdOf(decodeThreadId(threadId).mailbox)
  }

  /** Email is a conversation between two parties, so every thread is a direct message. */
  isDM(): boolean {
    return true
  }

  // Webhook

  async handleWebhook(request: Request, options?: WebhookOptions): Promise<Response> {
    const body = await request.text()
    const signature = request.headers.get(SIGNATURE_HEADER)
    const verifyOptions = this.#toleranceSeconds === undefined ? {} : { toleranceSeconds: this.#toleranceSeconds }
    if (!signature || !webhooks.verifySignature(body, signature, this.#secret, verifyOptions)) {
      return json(401, { error: 'invalid_signature' })
    }

    let event: WebhookEvent<Partial<AgentMessageReceivedData>>
    try {
      event = JSON.parse(body) as WebhookEvent<Partial<AgentMessageReceivedData>>
    } catch {
      return json(400, { error: 'invalid_json' })
    }
    if (typeof event.id !== 'string' || typeof event.type !== 'string') return json(400, { error: 'invalid_event' })
    if (event.type !== 'agent.message.received') return json(200, { ok: true, ignored: event.type })

    const chat = this.#chat
    if (!chat) return json(500, { error: 'not_initialized' })
    const detail = event.data?.detail
    if (typeof detail?.mailbox !== 'string' || typeof detail.messageId !== 'string') return json(400, { error: 'invalid_event' })
    if (detail.mailbox.toLowerCase() !== this.#mailbox) return json(200, { ok: true, ignored: 'other_mailbox' })
    if (detail.folder !== undefined && detail.folder !== 'inbox') return json(200, { ok: true, ignored: 'folder' })

    // A delivery that was already taken in is answered and dropped. The claim is released when the message cannot be read,
    // so that the retry Prawnwire sends is handled.
    const state = chat.getState()
    const claim = `prawnwire:event:${event.id}`
    if (!(await state.setIfNotExists(claim, true, this.#dedupeTtlMs))) return json(200, { ok: true, duplicate: true })

    let message: Message<PrawnwireRawMessage>
    try {
      message = await this.#readMessage(detail.messageId)
    } catch (error) {
      await state.delete(claim)
      const reason = error instanceof PrawnwireError ? `${error.status} ${String(error.code)}` : 'unknown'
      return json(502, { error: 'message_unavailable', reason })
    }

    // The handler runs in the background (give the Chat SDK a waitUntil), so the webhook is answered within its time limit.
    // The Chat SDK logs a handler error itself; the catch only stops it from surfacing as an unhandled rejection.
    chat.processMessage(this, message.threadId, message, options).catch(() => undefined)
    return json(200, { ok: true })
  }

  // Reading

  async #readMessage(messageId: string): Promise<Message<PrawnwireRawMessage>> {
    return toChatMessage(this.#client, this.#mailbox, await this.#client.agentMailboxes.messages.get(this.#mailbox, messageId))
  }

  parseMessage(raw: PrawnwireRawMessage): Message<PrawnwireRawMessage> {
    return raw.kind === 'received'
      ? toChatMessage(this.#client, raw.mailbox, raw.message)
      : sentToChatMessage(raw.mailbox, raw.threadId, raw.text, raw.result, raw.replyToMessageId)
  }

  rehydrateAttachment(attachment: Attachment): Attachment {
    const { mailbox, messageId, attachmentId } = attachment.fetchMetadata ?? {}
    if (!mailbox || !messageId || !attachmentId) return attachment
    return {
      ...attachment,
      fetchData: async () => Buffer.from((await this.#client.agentMailboxes.messages.downloadAttachment(mailbox, messageId, attachmentId)).content),
    }
  }

  /** The conversation behind a chat thread, or `undefined` for one that has no thread id or is not started. */
  async #conversation(thread: PrawnwireThreadId): Promise<AgentThreadDetails | undefined> {
    return thread.kind === 'thread' ? this.#client.agentMailboxes.threads.get(thread.mailbox, thread.id) : undefined
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const thread = decodeThreadId(threadId)
    const conversation = await this.#conversation(thread)
    return {
      id: threadId,
      channelId: channelIdOf(thread.mailbox),
      isDM: true,
      metadata: {
        mailbox: thread.mailbox,
        ...(conversation === undefined
          ? {}
          : { subject: conversation.subject, participants: conversation.participants, messageCount: conversation.messageCount }),
      },
    }
  }

  async fetchMessages(threadId: string, options: FetchOptions = {}): Promise<FetchResult<PrawnwireRawMessage>> {
    const thread = decodeThreadId(threadId)
    const conversation = await this.#conversation(thread)
    const ids = conversation ? conversation.messages.map((message) => message.id) : thread.kind === 'message' ? [thread.id] : []

    const limit = options.limit ?? DEFAULT_FETCH_LIMIT
    const cursor = options.cursor === undefined ? undefined : Number(options.cursor)
    if (cursor !== undefined && (!Number.isInteger(cursor) || cursor < 0 || cursor > ids.length)) throw new Error('Invalid cursor.')

    // The thread lists oldest first. A page is always oldest first too; the cursor is a position in that list.
    const backward = (options.direction ?? 'backward') === 'backward'
    const end = backward ? (cursor ?? ids.length) : Math.min(ids.length, (cursor ?? 0) + limit)
    const start = backward ? Math.max(0, end - limit) : (cursor ?? 0)
    const messages = await Promise.all(ids.slice(start, end).map((id) => this.#readMessage(id)))
    const nextCursor = backward ? (start > 0 ? String(start) : undefined) : end < ids.length ? String(end) : undefined
    return nextCursor === undefined ? { messages } : { messages, nextCursor }
  }

  async fetchMessage(_threadId: string, messageId: string): Promise<Message<PrawnwireRawMessage> | null> {
    try {
      return await this.#readMessage(messageId)
    } catch (error) {
      if (error instanceof PrawnwireError && error.status === 404) return null
      throw error
    }
  }

  // Sending

  /** A message to answer: the newest the mailbox received in the conversation, or the newest of any kind when it sent them all. */
  async #replyTarget(thread: PrawnwireThreadId): Promise<string> {
    if (thread.kind === 'message') return thread.id
    const conversation = await this.#conversation(thread)
    const messages = conversation?.messages ?? []
    const target = messages.findLast((message) => message.folder !== 'sent') ?? messages.at(-1)
    if (!target) throw new Error(`The conversation ${thread.id} has no message to reply to.`)
    return target.id
  }

  #unsupported(feature: string, what: string): never {
    throw new (chatRuntime().NotImplementedError)(`A Prawnwire agent mailbox cannot ${what}.`, feature)
  }

  #text(message: AdapterPostableMessage): string {
    if (typeof message === 'string') return message
    if ('files' in message && message.files && message.files.length > 0) this.#unsupported('files', 'attach files to a message')
    if ('attachments' in message && message.attachments && message.attachments.length > 0) {
      this.#unsupported('attachments', 'attach files to a message')
    }
    if ('raw' in message) return message.raw
    if ('markdown' in message) return message.markdown
    if ('ast' in message) return this.renderFormatted(message.ast)
    if ('card' in message) return message.fallbackText ?? cardToText(message.card)
    return cardToText(message)
  }

  async postMessage(threadId: string, message: AdapterPostableMessage): Promise<RawMessage<PrawnwireRawMessage>> {
    const thread = decodeThreadId(threadId)
    const text = this.#text(message)
    const replyToMessageId = thread.kind === 'new' ? null : await this.#replyTarget(thread)
    const result = await this.#client.agentMailboxes.messages.send(
      thread.mailbox,
      replyToMessageId === null ? { to: thread.id, subject: this.#newThreadSubject, text } : { replyToMessageId, text },
    )
    return { id: result.messageId, threadId, raw: { kind: 'sent', mailbox: thread.mailbox, threadId, text, replyToMessageId, result } }
  }

  /** A mailbox cannot update a sent message, so a stream is collected and sent as one message when it ends. */
  async stream(threadId: string, textStream: AsyncIterable<string | StreamChunk>): Promise<RawMessage<PrawnwireRawMessage>> {
    let text = ''
    for await (const chunk of textStream) {
      if (typeof chunk === 'string') text += chunk
      else if (chunk.type === 'markdown_text') text += chunk.text
    }
    return this.postMessage(threadId, { markdown: text })
  }

  /** Start a conversation with an email address. The first post sends a new message to it. */
  async openDM(userId: string): Promise<string> {
    const address = userId.trim().toLowerCase()
    if (!address.includes('@')) throw new Error('openDM takes an email address.')
    return encodeThreadId({ mailbox: this.#mailbox, kind: 'new', id: address })
  }

  renderFormatted(content: Root): string {
    return chatRuntime().stringifyMarkdown(content)
  }

  // What a mailbox cannot do

  async editMessage(): Promise<never> {
    return this.#unsupported('editMessage', 'edit a message it has sent')
  }

  async deleteMessage(): Promise<never> {
    return this.#unsupported('deleteMessage', 'delete a message it has sent')
  }

  async addReaction(_threadId: string, _messageId: string, _emoji: EmojiValue | string): Promise<never> {
    return this.#unsupported('addReaction', 'react to a message')
  }

  async removeReaction(_threadId: string, _messageId: string, _emoji: EmojiValue | string): Promise<never> {
    return this.#unsupported('removeReaction', 'react to a message')
  }

  async startTyping(): Promise<never> {
    return this.#unsupported('startTyping', 'show that it is typing')
  }
}

/** Make the adapter. Pass it to `new Chat({ adapters: { prawnwire } })`. */
export const createPrawnwireAdapter = (config: PrawnwireAdapterConfig): PrawnwireAdapter => new PrawnwireAdapter(config)
