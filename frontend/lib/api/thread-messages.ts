/**
 * Paginated thread messages API
 *
 * Talks to the custom `GET /threads/{id}/messages/page` endpoint added to
 * server.py 2026-09-14 -- NOT part of the LangGraph SDK contract, so this
 * bypasses `client` (the langgraph-sdk Client) and calls the same-origin
 * route directly, same pattern as lib/api/agent.ts / lib/api/files.ts.
 *
 * Exists because loading a thread via `client.threads.getState()` always
 * reads and returns the ENTIRE message history in one response -- fine for
 * most threads, but one thread on this deployment has a single 145MB
 * message and made the whole chat unusable to open. This endpoint lets the
 * UI load only the most recent page up front, then fetch older pages on
 * demand (infinite scroll) instead.
 */

import { LANGGRAPH_API_URL } from "../constants/api"

export interface ThreadMessagesPage {
  messages: any[]
  has_more: boolean
  next_before: number | null
}

function pageUrl(threadId: string, limit: number, before: number | null): string {
  const baseUrl = LANGGRAPH_API_URL.replace(/\/$/, "")
  const params = new URLSearchParams({ limit: String(limit) })
  if (before !== null) {
    params.set("before", String(before))
  }
  return `${baseUrl}/threads/${threadId}/messages/page?${params.toString()}`
}

/**
 * Fetch one page of a thread's messages.
 *
 * @param threadId Thread to load
 * @param limit Max messages in this page
 * @param before Cursor from a previous call's `next_before` (omit/null for
 *   the most recent page -- used on initial thread open)
 */
export async function fetchThreadMessagesPage(
  threadId: string,
  limit: number,
  before: number | null = null,
  signal?: AbortSignal
): Promise<ThreadMessagesPage> {
  const response = await fetch(pageUrl(threadId, limit, before), { signal })

  if (response.status === 404) {
    // Same contract as client.threads.getState() 404 handling in
    // chat-interface.tsx -- let the caller decide (thread doesn't exist /
    // no access), don't throw.
    const err: any = new Error("Thread not found")
    err.status = 404
    throw err
  }

  if (!response.ok) {
    throw new Error(`Failed to load thread messages page (${response.status})`)
  }

  return (await response.json()) as ThreadMessagesPage
}
