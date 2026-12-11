import { createHmac } from 'node:crypto'
import { createMemoryState } from '@chat-adapter/state-memory'
import { Chat, NotImplementedError, type Message, type Thread } from 'chat'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPrawnwireAdapter, decodeThreadId, encodeThreadId, type PrawnwireAdapter, type PrawnwireRawMessage } from '../src/index'
import { startMock, type Mock, type Recorded, type Reply } from './mock-server'

const MAILBOX = 'agent@example.com'
const SECRET = 'whsec_chat_adapter_test_secret_0123456789'
const BASE = `/v1/agent-mailboxes/${encodeURIComponent(MAILBOX)}`

const wireMessage = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  thread_id: 'th1',
  folder: 'inbox',
  from: [{ name: 'Grace Example', address: 'grace@example.org' }],
  to: [{ name: null, address: MAILBOX }],
  cc: [],
  subject: 'Hello',
  date: '2026-12-10T09:30:00.000Z',
  received_at: '2026-12-10T09:30:01.000Z',
  snippet: 'snippet',
  labels: [],
  text: `Text of ${id}`,
  html: null,
  links: [{ url: 'https://example.net/confirm', text: 'Confirm' }],
  attachments: [],
  ...over,
})

interface Fake {
  messages: Map<string, ReturnType<typeof wireMessage>>
  thread: string[]
  /** Answer the next message reads with this status first. */
  failReads: number
  messageReads: number
  threadReads: number
}

let mock: Mock
let fake: Fake
let adapter: PrawnwireAdapter
let chat: Chat

function route(request: Recorded): Reply {
  const path = request.url.split('?')[0] ?? ''
  const notFound: Reply = { status: 404, body: { error: { code: 'not_found', message: 'No such message.' } } }
  if (request.method === 'POST' && path === `${BASE}/messages`) {
    return { status: 202, body: { message_id: '<sent-1@example.com>', thread_key: '<sent-1@example.com>', to: ['grace@example.org'] } }
  }
  if (request.method === 'GET' && path.startsWith(`${BASE}/messages/`)) {
    const [id, kind, attachmentId] = path.slice(`${BASE}/messages/`.length).split('/') as [string, string?, string?]
    if (kind === 'attachments') {
      return { status: 200, headers: { 'content-type': 'text/plain', 'content-disposition': `attachment; filename="${attachmentId}.txt"` }, raw: `bytes of ${attachmentId}` }
    }
    fake.messageReads += 1
    if (fake.failReads > 0) {
      fake.failReads -= 1
      return { status: 500, body: { error: { code: 'unavailable', message: 'Try again.' } } }
    }
    const message = fake.messages.get(decodeURIComponent(id))
    return message ? { body: message } : notFound
  }
  if (request.method === 'GET' && path === `${BASE}/threads/th1`) {
    fake.threadReads += 1
    return {
      body: {
        id: 'th1',
        subject: 'Hello',
        participants: [{ name: 'Grace Example', address: 'grace@example.org' }],
        message_count: fake.thread.length,
        last_message_at: '2026-12-10T09:30:00.000Z',
        labels: [],
        messages: fake.thread.map((id) => fake.messages.get(id)),
      },
    }
  }
  return notFound
}

const now = () => Math.floor(Date.now() / 1000)
const sign = (body: string, t = now(), secret = SECRET) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`

let eventCounter = 0
const receivedEvent = (messageId: string, over: Record<string, unknown> = {}) => ({
  id: `evt_${(eventCounter += 1)}`,
  type: 'agent.message.received',
  createdAt: '2026-12-10T09:31:04.000Z',
  orgId: '0b7f3c1e-5a2d-4c8e-9f10-6d3e2a1b4c5d',
  data: { contactId: null, ref: null, approximate: false, detail: { mailbox: MAILBOX, messageId, folder: 'inbox', from: 'grace@example.org', subject: 'Hello' } },
  ...over,
})

const webhookRequest = (event: unknown, signature?: string) => {
  const body = JSON.stringify(event)
  return new Request('https://bot.example.com/webhooks/prawnwire', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'prawnwire-signature': signature ?? sign(body) },
    body,
  })
}

/** Deliver a webhook the way a host does, then wait for the background handler to finish. */
async function deliver(request: Request): Promise<{ status: number; body: Record<string, unknown> }> {
  const background: Promise<unknown>[] = []
  const response = await chat.webhooks.prawnwire!(request, { waitUntil: (task) => void background.push(task) })
  await Promise.all(background)
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

const seen: { thread: Thread; message: Message }[] = []

beforeEach(async () => {
  eventCounter = 0
  seen.length = 0
  fake = {
    messages: new Map([
      ['m1', wireMessage('m1')],
      ['m2', wireMessage('m2')],
    ]),
    thread: ['m1'],
    failReads: 0,
    messageReads: 0,
    threadReads: 0,
  }
  mock = await startMock(route)
  adapter = createPrawnwireAdapter({ mailbox: MAILBOX, webhookSecret: SECRET, apiKey: 'pw_test_chat_adapter', baseUrl: mock.url })
  chat = new Chat({ userName: 'agent', adapters: { prawnwire: adapter }, state: createMemoryState(), logger: 'silent' })
})

afterEach(async () => {
  await chat.shutdown()
  await mock.close()
})

const sends = () => mock.requests.filter((r) => r.method === 'POST')

describe('receiving mail', () => {
  it('reads the message by its id and hands it to the Chat SDK as a new mention, then a subscribed message', async () => {
    chat.onNewMention(async (thread, message) => {
      seen.push({ thread, message })
      await thread.subscribe()
      await thread.post(`Got: ${message.text}`)
    })
    chat.onSubscribedMessage(async (thread, message) => {
      seen.push({ thread, message })
      await thread.post(`Again: ${message.text}`)
    })

    const first = await deliver(webhookRequest(receivedEvent('m1')))
    expect(first).toEqual({ status: 200, body: { ok: true } })
    expect(seen).toHaveLength(1)
    const { message, thread } = seen[0]!
    expect(message.id).toBe('m1')
    expect(message.text).toBe('Text of m1')
    expect(message.isMention).toBe(true)
    expect(message.author).toMatchObject({ userId: 'grace@example.org', fullName: 'Grace Example', email: 'grace@example.org', isMe: false })
    expect(message.metadata.dateSent.toISOString()).toBe('2026-12-10T09:30:00.000Z')
    expect(message.links).toEqual([{ url: 'https://example.net/confirm', title: 'Confirm' }])
    expect(thread.id).toBe('prawnwire:agent%40example.com:tth1')
    expect(thread.isDM).toBe(true)
    expect(decodeThreadId(thread.id)).toEqual({ mailbox: MAILBOX, kind: 'thread', id: 'th1' })

    // The read used the key; the reply names the message it answers and carries the text only.
    const read = mock.requests.find((r) => r.url === `${BASE}/messages/m1`)
    expect(read?.headers.authorization).toBe('Bearer pw_test_chat_adapter')
    expect(sends()).toHaveLength(1)
    expect(sends()[0]?.json).toEqual({ reply_to: 'm1', text: 'Got: Text of m1' })

    // A second mail in the same, now subscribed, conversation: the reply answers the newest mail received.
    fake.thread = ['m1', 'm2']
    expect((await deliver(webhookRequest(receivedEvent('m2')))).status).toBe(200)
    expect(seen).toHaveLength(2)
    expect(seen[1]?.message.id).toBe('m2')
    expect(sends()[1]?.json).toEqual({ reply_to: 'm2', text: 'Again: Text of m2' })
  })

  it('answers the newest message it received, not one it sent', async () => {
    fake.messages.set('s1', wireMessage('s1', { folder: 'sent', from: [{ name: null, address: MAILBOX }] }))
    fake.thread = ['m1', 's1']
    chat.onNewMention(async (thread) => void (await thread.post('hi')))
    await deliver(webhookRequest(receivedEvent('m1')))
    expect(sends()[0]?.json).toEqual({ reply_to: 'm1', text: 'hi' })
  })

  it('handles a message with no thread id by answering it directly', async () => {
    fake.messages.set('solo', wireMessage('solo', { thread_id: null }))
    chat.onNewMention(async (thread, message) => {
      seen.push({ thread, message })
      await thread.post('hi')
    })
    await deliver(webhookRequest(receivedEvent('solo')))
    expect(seen[0]?.thread.id).toBe('prawnwire:agent%40example.com:msolo')
    expect(sends()[0]?.json).toEqual({ reply_to: 'solo', text: 'hi' })
    expect(fake.threadReads).toBe(0)
  })

  it('does not handle a repeated delivery twice, nor read the message again', async () => {
    chat.onNewMention(async (thread, message) => void seen.push({ thread, message }))
    const event = receivedEvent('m1')
    expect(await deliver(webhookRequest(event))).toEqual({ status: 200, body: { ok: true } })
    expect(await deliver(webhookRequest(event))).toEqual({ status: 200, body: { ok: true, duplicate: true } })
    // A retry is signed again with a later time but names the same event.
    expect((await deliver(webhookRequest(event, sign(JSON.stringify(event), now() + 5)))).body).toEqual({ ok: true, duplicate: true })
    expect(seen).toHaveLength(1)
    expect(fake.messageReads).toBe(1)
  })

  it('handles one of two deliveries that arrive together', async () => {
    chat.onNewMention(async (thread, message) => void seen.push({ thread, message }))
    const event = receivedEvent('m1')
    const results = await Promise.all([deliver(webhookRequest(event)), deliver(webhookRequest(event))])
    expect(results.map((r) => r.status)).toEqual([200, 200])
    expect(results.filter((r) => r.body.duplicate === true)).toHaveLength(1)
    expect(seen).toHaveLength(1)
    expect(fake.messageReads).toBe(1)
  })

  it('asks Prawnwire to retry when the message cannot be read, and handles that retry', async () => {
    chat.onNewMention(async (thread, message) => void seen.push({ thread, message }))
    const event = receivedEvent('m1')
    fake.failReads = 1
    const failed = await deliver(webhookRequest(event))
    expect(failed.status).toBe(502)
    expect(seen).toHaveLength(0)
    expect((await deliver(webhookRequest(event))).body).toEqual({ ok: true })
    expect(seen).toHaveLength(1)
    expect((await deliver(webhookRequest(event))).body).toEqual({ ok: true, duplicate: true })
    expect(seen).toHaveLength(1)
  })
})

describe('refusing and ignoring webhooks', () => {
  it.each([
    ['a changed body', (event: object) => webhookRequest({ ...event, id: 'evt_other' }, sign(JSON.stringify(event)))],
    ['a wrong secret', (event: object) => webhookRequest(event, sign(JSON.stringify(event), now(), 'whsec_other'))],
    ['a stale signature', (event: object) => webhookRequest(event, sign(JSON.stringify(event), now() - 1000))],
    ['no signature header', (event: object) => new Request('https://bot.example.com/w', { method: 'POST', body: JSON.stringify(event) })],
  ])('answers 401 and reads nothing for %s', async (_name, build) => {
    chat.onNewMention(async (thread, message) => void seen.push({ thread, message }))
    const response = await deliver(build(receivedEvent('m1')))
    expect(response).toEqual({ status: 401, body: { error: 'invalid_signature' } })
    expect(mock.requests).toHaveLength(0)
    expect(seen).toHaveLength(0)
  })

  it('answers 400 to a signed body that is not an event', async () => {
    const body = 'not json'
    const response = await deliver(new Request('https://bot.example.com/w', { method: 'POST', headers: { 'prawnwire-signature': sign(body) }, body }))
    expect(response.status).toBe(400)
  })

  it('answers 200 and does nothing for events it does not take in', async () => {
    chat.onNewMention(async (thread, message) => void seen.push({ thread, message }))
    const delivered = receivedEvent('m1', { type: 'agent.message.delivered' })
    const test = receivedEvent('m1', { type: 'webhook.test', data: {} })
    const otherMailbox = receivedEvent('m1')
    otherMailbox.data.detail.mailbox = 'someone@example.com'
    const junk = receivedEvent('m1')
    junk.data.detail.folder = 'junk'
    for (const event of [delivered, test, otherMailbox, junk]) {
      const response = await deliver(webhookRequest(event))
      expect(response.status).toBe(200)
      expect(response.body.ok).toBe(true)
    }
    expect(mock.requests).toHaveLength(0)
    expect(seen).toHaveLength(0)
  })
})

describe('what a mailbox cannot do', () => {
  it('rejects edit, delete, reactions and typing with NotImplementedError', async () => {
    const outcomes: Record<string, unknown> = {}
    const settle = async (name: string, call: () => Promise<unknown>) => {
      outcomes[name] = await call().then(
        () => 'resolved',
        (error: unknown) => error,
      )
    }
    chat.onNewMention(async (thread) => {
      const sent = await thread.post('first')
      await settle('edit', () => sent.edit('second'))
      await settle('delete', () => sent.delete())
      await settle('addReaction', () => sent.addReaction('thumbs_up'))
      await settle('removeReaction', () => sent.removeReaction('thumbs_up'))
      await settle('startTyping', () => thread.startTyping())
    })
    await deliver(webhookRequest(receivedEvent('m1')))

    expect(Object.keys(outcomes)).toEqual(['edit', 'delete', 'addReaction', 'removeReaction', 'startTyping'])
    for (const [name, outcome] of Object.entries(outcomes)) {
      expect(outcome, name).toBeInstanceOf(NotImplementedError)
      expect((outcome as NotImplementedError).feature, name).toBe(name === 'edit' ? 'editMessage' : name === 'delete' ? 'deleteMessage' : name)
    }
    // None of them sent anything: only the first post went out.
    expect(sends()).toHaveLength(1)
  })

  it('refuses to attach files, because a mailbox send has no attachments', async () => {
    await chat.initialize()
    const threadId = encodeThreadId({ mailbox: MAILBOX, kind: 'thread', id: 'th1' })
    const files = [{ filename: 'a.txt', data: Buffer.from('a') }]
    await expect(adapter.postMessage(threadId, { markdown: 'x', files } as never)).rejects.toBeInstanceOf(NotImplementedError)
    await expect(adapter.postMessage(threadId, { markdown: 'x', attachments: [{ type: 'file', name: 'a.txt' }] })).rejects.toBeInstanceOf(NotImplementedError)
    expect(mock.requests).toHaveLength(0)
  })
})

describe('sending', () => {
  beforeEach(async () => {
    await chat.initialize()
  })
  const threadId = encodeThreadId({ mailbox: MAILBOX, kind: 'thread', id: 'th1' })

  it('sends the text of markdown, ast, raw and card posts', async () => {
    await adapter.postMessage(threadId, { markdown: '**Hi** there' })
    await adapter.postMessage(threadId, { raw: 'raw text' })
    await adapter.postMessage(threadId, {
      card: { type: 'card', title: 'Order', children: [{ type: 'text', content: 'Shipped.' }, { type: 'actions', children: [{ type: 'link-button', label: 'Track', url: 'https://example.com/t/1' }] }] },
    })
    await adapter.postMessage(threadId, { card: { type: 'card', children: [] }, fallbackText: 'Fallback' })
    expect(sends().map((r) => (r.json as { text: string }).text)).toEqual(['**Hi** there', 'raw text', 'Order\n\nShipped.\n\nTrack: https://example.com/t/1', 'Fallback'])
  })

  it('returns the Message-ID of the sent message and a Message for it', async () => {
    const raw = await adapter.postMessage(threadId, 'hello')
    expect(raw).toMatchObject({ id: '<sent-1@example.com>', threadId })
    const message = adapter.parseMessage(raw.raw)
    expect(message).toMatchObject({ id: '<sent-1@example.com>', text: 'hello', threadId })
    expect(message.author).toMatchObject({ isMe: true, isBot: true, userId: MAILBOX })
  })

  it('collects a stream into one message', async () => {
    async function* chunks() {
      yield 'Hello, '
      yield { type: 'markdown_text' as const, text: 'Grace' }
      yield { type: 'task_update' as const, id: 't', status: 'complete' as const, title: 'ignored' }
    }
    await adapter.stream(threadId, chunks())
    expect(sends()).toHaveLength(1)
    expect((sends()[0]?.json as { text: string }).text).toBe('Hello, Grace')
  })

  it('opens a conversation with an address and sends the first message to it', async () => {
    const opened = await adapter.openDM(' Grace@Example.org ')
    expect(decodeThreadId(opened)).toEqual({ mailbox: MAILBOX, kind: 'new', id: 'grace@example.org' })
    await adapter.postMessage(opened, 'Your order shipped.')
    expect(sends()[0]?.json).toEqual({ to: ['grace@example.org'], subject: 'New message', text: 'Your order shipped.' })
    await expect(adapter.openDM('not an address')).rejects.toThrow(/email address/)
  })

  it('surfaces the API refusal of a send', async () => {
    mock.requests.length = 0
    const refusing = await startMock(() => ({ status: 403, body: { error: { code: 'receive_only', message: 'This mailbox only receives.' } } }))
    try {
      const receiveOnly = createPrawnwireAdapter({ mailbox: MAILBOX, webhookSecret: SECRET, apiKey: 'pw_test_x', baseUrl: refusing.url })
      await receiveOnly.initialize(chat as never)
      await expect(receiveOnly.postMessage(encodeThreadId({ mailbox: MAILBOX, kind: 'message', id: 'm1' }), 'x')).rejects.toMatchObject({ status: 403, code: 'receive_only' })
    } finally {
      await refusing.close()
    }
  })
})

describe('reading history', () => {
  beforeEach(async () => {
    for (const n of [3, 4, 5]) fake.messages.set(`m${n}`, wireMessage(`m${n}`))
    fake.thread = ['m1', 'm2', 'm3', 'm4', 'm5']
    await chat.initialize()
  })
  const threadId = encodeThreadId({ mailbox: MAILBOX, kind: 'thread', id: 'th1' })
  const ids = (messages: Message<PrawnwireRawMessage>[]) => messages.map((m) => m.id)

  it('pages backward from the newest, oldest first within a page', async () => {
    const first = await adapter.fetchMessages(threadId, { limit: 2 })
    expect(ids(first.messages)).toEqual(['m4', 'm5'])
    const second = await adapter.fetchMessages(threadId, { limit: 2, cursor: first.nextCursor! })
    expect(ids(second.messages)).toEqual(['m2', 'm3'])
    const third = await adapter.fetchMessages(threadId, { limit: 2, cursor: second.nextCursor! })
    expect(ids(third.messages)).toEqual(['m1'])
    expect(third.nextCursor).toBeUndefined()
  })

  it('pages forward from the oldest', async () => {
    const first = await adapter.fetchMessages(threadId, { limit: 3, direction: 'forward' })
    expect(ids(first.messages)).toEqual(['m1', 'm2', 'm3'])
    const second = await adapter.fetchMessages(threadId, { limit: 3, direction: 'forward', cursor: first.nextCursor! })
    expect(ids(second.messages)).toEqual(['m4', 'm5'])
    expect(second.nextCursor).toBeUndefined()
    await expect(adapter.fetchMessages(threadId, { cursor: 'x' })).rejects.toThrow(/cursor/)
  })

  it('fetches one message, or null when the mailbox has none', async () => {
    expect((await adapter.fetchMessage(threadId, 'm2'))?.text).toBe('Text of m2')
    expect(await adapter.fetchMessage(threadId, 'nope')).toBeNull()
  })

  it('describes a thread and its channel', async () => {
    expect(await adapter.fetchThread(threadId)).toEqual({
      id: threadId,
      channelId: 'prawnwire:agent%40example.com',
      isDM: true,
      metadata: { mailbox: MAILBOX, subject: 'Hello', participants: [{ name: 'Grace Example', address: 'grace@example.org' }], messageCount: 5 },
    })
    expect(adapter.channelIdFromThreadId(threadId)).toBe('prawnwire:agent%40example.com')
  })

  it('downloads an attachment when its data is asked for', async () => {
    fake.messages.set(
      'att',
      wireMessage('att', { attachments: [{ id: 'a1', filename: 'report.txt', content_type: 'text/plain', size: 15 }, { id: 'a2', filename: 'logo.png', content_type: 'image/png', size: 3 }] }),
    )
    const message = (await adapter.fetchMessage(threadId, 'att'))!
    expect(message.attachments.map((a) => [a.type, a.name, a.mimeType, a.size])).toEqual([
      ['file', 'report.txt', 'text/plain', 15],
      ['image', 'logo.png', 'image/png', 3],
    ])
    const data = await message.attachments[0]!.fetchData!()
    expect(new TextDecoder().decode(data)).toBe('bytes of a1')
    // After serialisation the closure is gone; the adapter rebuilds it from the metadata.
    const rebuilt = adapter.rehydrateAttachment({ ...message.attachments[1]!, fetchData: undefined })
    expect(new TextDecoder().decode(await rebuilt.fetchData!())).toBe('bytes of a2')
  })
})

describe('configuration', () => {
  const saved = process.env.PRAWNWIRE_WEBHOOK_SECRET
  afterEach(() => {
    if (saved === undefined) delete process.env.PRAWNWIRE_WEBHOOK_SECRET
    else process.env.PRAWNWIRE_WEBHOOK_SECRET = saved
  })

  it('needs a mailbox address and a webhook secret', () => {
    delete process.env.PRAWNWIRE_WEBHOOK_SECRET
    expect(() => createPrawnwireAdapter({ mailbox: 'agent', webhookSecret: SECRET, apiKey: 'pw_test_x' })).toThrow(/mailbox/)
    expect(() => createPrawnwireAdapter({ mailbox: MAILBOX, apiKey: 'pw_test_x' })).toThrow(/webhook secret/)
  })

  it('reads the secret from the environment and names the bot after the mailbox by default', () => {
    process.env.PRAWNWIRE_WEBHOOK_SECRET = SECRET
    const fromEnv = createPrawnwireAdapter({ mailbox: 'Agent@Example.com', apiKey: 'pw_test_x' })
    expect(fromEnv.userName).toBe('agent')
    expect(fromEnv.botUserId).toBe('agent@example.com')
    expect(fromEnv.name).toBe('prawnwire')
  })

  it('round-trips thread ids with characters that need encoding', () => {
    const thread = { mailbox: 'a+b@example.com', kind: 'thread', id: 'th:1/2=' } as const
    expect(decodeThreadId(encodeThreadId(thread))).toEqual(thread)
    expect(() => decodeThreadId('slack:C1:123')).toThrow(/Not a Prawnwire thread id/)
  })
})
