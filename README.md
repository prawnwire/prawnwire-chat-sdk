# @prawnwire/chat-sdk

[Chat SDK](https://chat-sdk.dev) adapter for a [Prawnwire](https://prawnwire.com) agent mailbox: your bot reads and answers
email. Mail arrives by the `agent.message.received` webhook, and a reply goes out in the same conversation.
It is the Prawnwire counterpart of [`@resend/chat-sdk-adapter`](https://github.com/resend/resend-chat-sdk), built on a mailbox
your software owns instead of a shared sending account.

```sh
pnpm add @prawnwire/chat-sdk prawnwire chat @chat-adapter/state-memory
```

`chat` and `prawnwire` (0.3.0 or newer) are peer dependencies. Node 20 or newer.

## Quick start

```ts
import { createPrawnwireAdapter } from '@prawnwire/chat-sdk'
import { MemoryStateAdapter } from '@chat-adapter/state-memory'
import { Chat } from 'chat'

const prawnwire = createPrawnwireAdapter({
  mailbox: 'agent@example.com', // a kept agent mailbox
  // apiKey: 'pw_live_...',          // or set PRAWNWIRE_API_KEY (needs the agent_mailboxes scope)
  // webhookSecret: 'whsec_...',     // or set PRAWNWIRE_WEBHOOK_SECRET
})

const chat = new Chat({
  userName: 'agent',
  adapters: { prawnwire },
  state: new MemoryStateAdapter(),
})

// A new email, in a conversation the bot is not in yet.
chat.onNewMention(async (thread, message) => {
  await thread.subscribe()
  await thread.post(`Got your email: ${message.text}`)
})

// A follow-up in a conversation the bot subscribed to.
chat.onSubscribedMessage(async (thread, message) => {
  await thread.post(`Reply: ${message.text}`)
})
```

Forward the webhook to your server and hand it to the adapter. Pass `waitUntil` so the handler can keep running after the
response (the webhook must be answered within 10 seconds):

```ts
// Next.js App Router: app/api/webhooks/prawnwire/route.ts
import { after } from 'next/server'

export async function POST(request: Request) {
  return chat.webhooks.prawnwire(request, { waitUntil: (task) => after(() => task) })
}
```

### Set up the mailbox and the webhook

1. Create a **kept** mailbox with the Node SDK (a throwaway mailbox only receives, so the bot could not answer):
   `await prawnwire.agentMailboxes.create({ localPart: 'agent', domain: 'example.com', name: 'Support agent', kind: 'kept' })`.
2. Add a webhook endpoint for `agent.message.received` that points at your route, and keep the `secret` it returns once:
   `await prawnwire.agentWebhooks.create({ url: 'https://bot.example.com/api/webhooks/prawnwire', events: ['agent.message.received'] })`.
   A key without `agent_mailboxes:all` hears only about the mailboxes it created.

## What happens to a webhook

1. The adapter checks `Prawnwire-Signature` on the raw body (default tolerance 300 seconds). A bad signature is answered 401.
2. It ignores other events, other mailboxes and mail that is not in the inbox (answered 200).
3. **A delivery it has already taken in is answered 200 and dropped.** The webhook event `id` is the same on every retry, and
   the adapter records it in the Chat SDK's state adapter (`dedupeTtlMs`, 48 hours by default, over the 24 hours Prawnwire
   retries). The check is atomic, so two deliveries that arrive together are handled once. Use a shared state adapter such as
   Redis when you run more than one server. The Chat SDK also drops a message id it has seen.
4. It reads the message by its id (`messages.get`), because the webhook carries no body. If that fails, it forgets the event id
   and answers 502, so the retry that Prawnwire sends is handled.
5. It gives the message to the Chat SDK and answers 200.

## Threads and replies

A chat thread is a Prawnwire conversation: `prawnwire:<mailbox>:t<thread id>`. A message that the API gives no thread id
becomes a thread of its own, `...:m<message id>`. Every thread is a direct message (`thread.isDM`), and the mail the bot
receives counts as a mention, so `onNewMention` and `onSubscribedMessage` work as in the quick start (or register
`onDirectMessage`).

`thread.post` sends from the mailbox as a reply (`replyToMessageId`, the API's `reply_to`) to the newest message the mailbox
received in that conversation. The API fills in the recipient and the `Re:` subject. Text, markdown, raw and card posts are
sent as plain text; a card becomes its title, text, fields and links (its `fallbackText` when it has one). A stream is
collected and sent as one message when it ends.

`adapter.openDM('someone@example.com')` starts a new conversation: the first post sends a new message (subject
`newThreadSubject`, default `New message`). The answer comes back as a new thread, because the API names a conversation
only once mail has arrived in it.

Reading works too: `fetchMessages` (both directions, with cursors), `fetchMessage`, `fetchThread`, and attachments as
`message.attachments` whose `fetchData()` downloads the bytes from the mailbox.

## What a mailbox cannot do

These reject with the Chat SDK's `NotImplementedError` (its `feature` names the call), and send nothing:

| Call | Why |
|---|---|
| `editMessage`, `sentMessage.edit()` | Sent mail cannot be changed. |
| `deleteMessage`, `sentMessage.delete()` | Sent mail cannot be recalled or deleted. |
| `addReaction`, `removeReaction` | Email has no reactions. |
| `startTyping` | Email has no typing indicator. |
| Files on a post (`files`, `attachments`) | The mailbox send takes text and HTML only. |

Templates are not part of a chat either: a post is text or a card. To send a template message, use `prawnwire`'s
`emails.sendWithTemplate` with the same API key.

Also not supported: buttons and other interactive card parts (a link button is kept as a link; tables, charts and inputs are
left out), ephemeral messages, modals, scheduled messages, and posting to a channel. Sending can still be refused by the
mailbox: the post rejects with a `PrawnwireError` whose `code` is `receive_only`, `paused`, `daily_cap`, `thread_cap`,
`recipient_blocked`, `loop_guard` and so on. The adapter never retries a send, because a send has no idempotency key.

## Configuration

| Option | Meaning |
|---|---|
| `mailbox` | Required. The kept mailbox address. |
| `userName` | The bot's name. Defaults to the part of the address before `@`. |
| `apiKey`, `baseUrl`, `fetch`, `timeoutMs` | Passed to the `prawnwire` client. `apiKey` defaults to `PRAWNWIRE_API_KEY`. |
| `client` | A `Prawnwire` client you already have. |
| `webhookSecret` | The `whsec_` secret. Defaults to `PRAWNWIRE_WEBHOOK_SECRET`. Required. |
| `webhookToleranceSeconds` | Default 300. |
| `dedupeTtlMs` | How long a handled event id is remembered. Default 48 hours. |
| `newThreadSubject` | Subject of a conversation that `openDM` starts. |

## ESM and CommonJS

The package ships both. `chat` itself is ESM only, so the adapter loads it with a dynamic `import()` when the Chat SDK
initializes it (on the first webhook, or `chat.initialize()`). Use `parseMessage` and the other synchronous calls after that.

## For maintainers

- This package needs `prawnwire` 0.3.0 or newer (webhook signatures, the mailbox calls). **Publish the Node SDK 0.3.0 to npm
  first.** Until then the dev dependency is a local tarball (`file:../prawnwire-node/prawnwire-0.3.0.tgz`, made with
  `npm pack` in the SDK) and there is no lockfile. After 0.3.0 is on npm: change the dev dependency to `^0.3.0`, run
  `pnpm install`, commit `pnpm-lock.yaml`, and switch the workflows to `--frozen-lockfile`.
- `pnpm run typecheck`, `pnpm test` (at most 3 workers; the tests run the adapter inside a real `Chat` instance against a local
  HTTP server) and `pnpm run build` are the checks. Releases are published from a `v*` tag by `.github/workflows/release.yml`.

## License

MIT
