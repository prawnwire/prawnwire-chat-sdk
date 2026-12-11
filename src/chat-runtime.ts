import type * as ChatModule from 'chat'

/**
 * `chat` ships ESM only, so a CommonJS build cannot `require` it. The adapter loads it with a dynamic `import()` when the Chat SDK
 * calls `initialize`, and keeps it for the synchronous parts of the adapter interface.
 */
let loaded: typeof ChatModule | undefined

export async function loadChat(): Promise<typeof ChatModule> {
  loaded ??= await import('chat')
  return loaded
}

/** The `chat` module, once `loadChat` has run. */
export function chatRuntime(): typeof ChatModule {
  if (!loaded) throw new Error('The Prawnwire adapter is not initialized. The Chat SDK does that when it handles the first webhook; otherwise call adapter.initialize(chat).')
  return loaded
}
