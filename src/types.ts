import type { AgentMessage, AgentSendResult, Prawnwire, PrawnwireOptions } from 'prawnwire'

/** Everything `createPrawnwireAdapter` takes. */
export interface PrawnwireAdapterConfig extends PrawnwireOptions {
  /** The kept agent mailbox the bot reads and answers from, such as `agent@example.com`. */
  mailbox: string
  /** The bot's name in the Chat SDK. Defaults to the part of the mailbox address before the `@`. */
  userName?: string
  /** A `pw_live_...` key with the `agent_mailboxes` scope. Defaults to the `PRAWNWIRE_API_KEY` environment variable. */
  apiKey?: string
  /** A client you already have. When set, `apiKey`, `baseUrl`, `fetch` and `timeoutMs` are not used. */
  client?: Prawnwire
  /** The `whsec_...` secret of the webhook endpoint. Defaults to the `PRAWNWIRE_WEBHOOK_SECRET` environment variable. */
  webhookSecret?: string
  /** The most seconds a webhook's signed time may differ from now. Defaults to 300. */
  webhookToleranceSeconds?: number
  /**
   * How long the adapter remembers the id of a webhook event it has taken in, so that a repeated delivery is not handled
   * twice. Prawnwire retries for 24 hours, so keep this above that. Defaults to 48 hours.
   */
  dedupeTtlMs?: number
  /** The subject of a message that starts a new conversation with `openDM`. Defaults to `New message`. */
  newThreadSubject?: string
}

/** What a thread id decodes to. */
export type PrawnwireThreadId =
  | { mailbox: string; kind: 'thread'; id: string }
  | { mailbox: string; kind: 'message'; id: string }
  | { mailbox: string; kind: 'new'; id: string }

/** The raw payload of a message the adapter read from the mailbox. */
export interface PrawnwireInboundRaw {
  kind: 'received'
  mailbox: string
  message: AgentMessage
}

/** The raw payload of a message the adapter sent. */
export interface PrawnwireSentRaw {
  kind: 'sent'
  mailbox: string
  /** The chat thread the message was posted to. */
  threadId: string
  text: string
  /** The reply target, or `null` for a message that starts a conversation. */
  replyToMessageId: string | null
  result: AgentSendResult
}

/** The `raw` of every message the adapter gives to the Chat SDK. */
export type PrawnwireRawMessage = PrawnwireInboundRaw | PrawnwireSentRaw
