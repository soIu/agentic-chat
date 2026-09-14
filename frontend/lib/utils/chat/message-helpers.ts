/**
 * Message Creation and Manipulation Utilities
 *
 * Functions for creating and updating messages in chat conversations.
 */

import type { Message } from "../../types"
import { extractTextFromContent } from "./content-helpers"

// ============================================================================
// Message ID Generation
// ============================================================================

let messageIdCounter = 0

/**
 * Generate a unique message ID.
 * Uses timestamp + counter to ensure uniqueness even for rapid message creation.
 */
export const generateMessageId = (): string => {
  const timestamp = Date.now()
  const counter = messageIdCounter++
  return `${timestamp}-${counter}`
}

// ============================================================================
// Message Creation
// ============================================================================

/**
 * Create a new user message.
 */
export const createUserMessage = (content: string): Message => ({
  id: generateMessageId(),
  role: "user",
  content,
  timestamp: new Date(),
})

// ============================================================================
// Message List Manipulation
// ============================================================================

/**
 * Update a specific message in a message list.
 * Returns a new array with the updated message.
 */
export const updateMessageInList = (
  messages: Message[],
  messageId: string,
  updates: Partial<Message>
): Message[] => {
  return messages.map((m) => (m.id === messageId ? { ...m, ...updates } : m))
}

/**
 * Ensure a message exists in the list.
 * If the message doesn't exist, appends it to the end.
 */
export const ensureMessageExists = (
  messages: Message[],
  messageId: string,
  baseMessage: Message
): Message[] => {
  const existing = messages.find((m) => m.id === messageId)
  return existing ? messages : [...messages, baseMessage]
}

// ============================================================================
// Raw backend message -> UI Message conversion
// ============================================================================

/**
 * Convert a raw backend message array (LangChain-shaped: msg.type/role,
 * msg.content, etc.) into the UI's Message[] shape -- filters to
 * human/ai only and drops empty content. Does NOT collapse consecutive
 * assistant messages -- see collapseConsecutiveAssistant for why that has
 * to run on the full combined list, not per-batch.
 *
 * Extracted 2026-09-14 so the same conversion runs both for the initial
 * thread-history load AND for infinite-scroll "load older page" -- keeping
 * one implementation guarantees both code paths render messages identically.
 *
 * `msg._index` (a stable, file-wide line index the backend attaches on the
 * paginated /messages/page endpoint) is preferred over a locally-scoped
 * `idx` for the historical-message id fallback -- with pagination, `idx`
 * restarts at 0 for every page, so two different pages could otherwise
 * produce colliding fallback ids for id-less messages.
 */
export const convertRawMessagesToUi = (rawMessages: any[], threadId: string): Message[] => {
  return rawMessages
    .filter((msg: any) => {
      const msgType = msg.type || msg.role
      return ["human", "user", "ai", "assistant"].includes(msgType)
    })
    .map((msg: any, idx: number) => {
      // Create a stable ID for historical messages
      const fallbackPosition = msg._index ?? idx
      const messageId = msg.id || `history-${threadId}-${fallbackPosition}-${msg.content?.slice(0, 20)}`

      const role = (msg.type === "ai" || msg.role === "assistant") ? "assistant" : "user"

      return {
        id: messageId,
        role,
        content: extractTextFromContent(msg.content),
        timestamp: msg.created_at ? new Date(msg.created_at) : new Date(),
        toolCalls: msg.tool_calls,
        runId: msg.run_id,
        thinkingDuration: msg.response_metadata?.thinking_duration,
        usageMetadata: msg.usage_metadata,
        shareUrl: msg.response_metadata?.share_url,
        // Preserve images/attachments
        images: msg.images,
      } as Message
    })
    .filter((msg: Message) => msg.content.trim().length > 0)
}

/**
 * Collapse consecutive assistant messages down to just the last one in each
 * run (an agent turn with multiple tool calls can produce several
 * intermediate AI-with-text messages before its final answer; only the
 * last should render as a bubble).
 *
 * MUST run on the full, currently-loaded message list -- not per-page --
 * because a burst of consecutive assistant messages within one turn can
 * straddle a pagination page boundary. Collapsing per-page independently
 * would keep the last assistant message of EACH page instead of the last
 * one in the true (cross-page) run, showing an extra bubble that a
 * non-paginated load would have collapsed away.
 */
export const collapseConsecutiveAssistant = (messages: Message[]): Message[] => {
  return messages.reduce((acc: Message[], msg: Message, idx: number, arr: Message[]) => {
    if (msg.role === "assistant") {
      const nextMsg = arr[idx + 1]
      if (nextMsg && nextMsg.role === "assistant") {
        return acc
      }
    }
    return [...acc, msg]
  }, [])
}

