"use client"

import { useState, useEffect, useCallback, useRef, useMemo } from "react"
import type { ClientProfile } from "@/lib/hooks"
import { readRun, shareRun, type LangSmithAuth } from "@/lib/api/langsmith"
import type { Message, ImageAttachment } from "@/lib/types"
import { createUserMessage, generateMessageId, convertRawMessagesToUi, collapseConsecutiveAssistant } from "@/lib/utils/chat"
import { fetchThreadMessagesPage } from "@/lib/api/thread-messages"
import { truncate } from "@/lib/utils/string"
import { useStreamHandler, useFeedback, useChatState } from "@/lib/hooks/chat"
import { useAuth } from "@/lib/auth"
import type { AuthRegion } from "@/lib/auth"
import { useFileUpload, useVoiceInput } from "@/lib/hooks/files"
import { MessageList } from "./message-list"
import { WelcomeScreen } from "./features/welcome-screen"
import { ChatInput } from "./chat-input"
import { createLangGraphClient } from "@/lib/api/langgraph-client"
import { LANGGRAPH_API_URL } from "@/lib/constants/api"
import {
  INPUT_TOO_LONG_MESSAGE,
  MAX_INPUT_CHARS,
} from "@/lib/constants/features"

// Messages per page for the initial thread-history load and each
// infinite-scroll "load older" fetch (see lib/api/thread-messages.ts).
const MESSAGES_PAGE_SIZE = 40

// Enhanced scrollbar styles with smooth transitions
const scrollbarStyles = `
  .custom-scrollbar {
    scroll-behavior: smooth;
    will-change: scroll-position;
  }
  .custom-scrollbar::-webkit-scrollbar {
    width: 6px;
  }
  .custom-scrollbar::-webkit-scrollbar-track {
    background: transparent;
  }
  .custom-scrollbar::-webkit-scrollbar-thumb {
    background: #7FC8FF;
    border-radius: 3px;
    transition: background 0.2s ease;
  }
  .custom-scrollbar::-webkit-scrollbar-thumb:hover {
    background: #7FC8FF;
  }
  .custom-scrollbar::-webkit-scrollbar-thumb:active {
    background: #7FC8FF;
  }
`

interface ChatInterfaceProps {
  showToolCalls?: boolean
  threadId: string
  userId: string | null
  authToken: string | null
  authRegion?: AuthRegion
  onThreadUpdate?: (threadId: string, title: string, lastMessage: string, client?: ClientProfile, messageCount?: number) => void
  onThreadNotFound?: () => void
  isNewThread?: boolean
  customTitle?: string | null
  /** Pre-fill or auto-send a message. Use with autoSend to control behavior. */
  initialMessage?: string | null
  /** If true, initialMessage is sent immediately. If false, it just populates the input. */
  autoSend?: boolean
  /** Called after auto-send completes (use to clear URL params, etc.) */
  onInitialMessageSent?: () => void
}

interface QueuedMessage {
  content: string
  files: ImageAttachment[]
  userMessage: Message
}

interface ActiveRun {
  runId?: string
  assistantMessageId: string
  cancelRequested?: boolean
}

export function ChatInterface({
  showToolCalls = false,
  threadId,
  userId,
  authToken,
  authRegion,
  onThreadUpdate,
  onThreadNotFound,
  initialMessage,
  customTitle,
  isNewThread = false,
  autoSend = false,
  onInitialMessageSent,
}: ChatInterfaceProps) {
  // ============================================================================
  // State Management
  // ============================================================================

  const [messages, setMessages] = useState<Message[]>([])

  // UI state with reducer
  const { state: uiState, dispatch: uiDispatch, setInput } = useChatState(threadId)
  const [inputError, setInputError] = useState<string | null>(null)
  const inputLengthRef = useRef(uiState.input.length)

  // File upload state
  const {
    attachedFiles,
    uploadError,
    isDragging,
    handleFileSelect,
    handlePaste,
    handleDrop,
    handleDragOver,
    handleDragLeave,
    removeFile,
    clearFiles,
  } = useFileUpload({
    getInputLength: () => inputLengthRef.current,
  })
  const attachedTextLength = attachedFiles.reduce((total, file) => {
    if (file.mimeType?.startsWith('image/')) return total
    return total + (file.textLength ?? 0)
  }, 0)
  const attachedTextLengthRef = useRef(attachedTextLength)
  attachedTextLengthRef.current = attachedTextLength

  // Infinite-scroll pagination state for thread history (2026-09-14).
  // hasMoreOlderMessages/isLoadingOlder are state (drive MessageList props
  // / re-render); oldestCursorRef is a ref since it's only read inside the
  // load-older callback, never rendered.
  const [hasMoreOlderMessages, setHasMoreOlderMessages] = useState(false)
  const [isLoadingOlder, setIsLoadingOlder] = useState(false)
  const oldestCursorRef = useRef<number | null>(null)

  // Message queue for sending while AI is responding
  const messageQueueRef = useRef<QueuedMessage[]>([])
  const isProcessingQueueRef = useRef(false)
  const [queuedMessagesDisplay, setQueuedMessagesDisplay] = useState<{ content: string; id: string }[]>([])

  // Track the "base" input text (before voice input started + finalized transcripts)
  const baseInputRef = useRef(uiState.input)

  const setLimitedInput = useCallback((value: string) => {
    const maxInputLength = Math.max(0, MAX_INPUT_CHARS - attachedTextLengthRef.current)
    if (value.length > maxInputLength) {
      setInputError(INPUT_TOO_LONG_MESSAGE)
      setInput(value.slice(0, maxInputLength))
      return
    }

    setInputError(null)
    setInput(value)
  }, [setInput])

  // Voice input - append transcribed text to current input
  const {
    isListening: isVoiceListening,
    isSupported: isVoiceSupported,
    error: voiceError,
    interimTranscript,
    toggleListening: handleVoiceToggle,
  } = useVoiceInput({
    onTranscript: (text) => {
      // When final transcript comes in, add it to the base and update input
      const newBase = baseInputRef.current ? `${baseInputRef.current} ${text}` : text
      const maxInputLength = Math.max(0, MAX_INPUT_CHARS - attachedTextLength)
      const cappedBase = newBase.slice(0, maxInputLength)
      baseInputRef.current = cappedBase
      if (newBase.length > maxInputLength) {
        setInputError(INPUT_TOO_LONG_MESSAGE)
      }
      setInput(cappedBase)
    },
  })

  // Update base input ref when user types manually (not from voice)
  useEffect(() => {
    // Only update base if we're not listening or interim hasn't changed
    // This prevents overwriting during voice input
    if (!isVoiceListening && !interimTranscript) {
      baseInputRef.current = uiState.input
    }
  }, [uiState.input, isVoiceListening, interimTranscript])

  // Combine base input with interim transcript for display
  const displayInput = isVoiceListening && interimTranscript
    ? (baseInputRef.current ? `${baseInputRef.current} ${interimTranscript}` : interimTranscript)
    : uiState.input
  const maxDisplayInputLength = Math.max(0, MAX_INPUT_CHARS - attachedTextLength)
  const cappedDisplayInput = displayInput.slice(0, maxDisplayInputLength)
  inputLengthRef.current = cappedDisplayInput.length

  // Custom toggle that captures current input as base when starting
  const toggleVoiceListening = useCallback(() => {
    if (!isVoiceListening) {
      // Starting - capture current input as base
      baseInputRef.current = uiState.input
    }
    handleVoiceToggle()
  }, [isVoiceListening, uiState.input, handleVoiceToggle])

  // ============================================================================
  // Refs
  // ============================================================================

  // Create a ref to control stream interruption
  const shouldInterruptRef = useRef(false)
  const activeRunRef = useRef<ActiveRun | null>(null)

  // File input ref for triggering file selection
  const fileInputRef = useRef<HTMLInputElement>(null)

  // Textarea ref for auto-focus
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // Track previous loading state to detect completion of AI response
  const prevIsLoadingRef = useRef(false)

  // ============================================================================
  // User Information
  // ============================================================================

  // Get user information for tracking in LangSmith
  const { user } = useAuth()

  // Create stable client instance with the current thread owner's credential.
  const client = useMemo(() => {
    if (!authToken) {
      return null
    }

    return createLangGraphClient(authToken, authRegion)
  }, [authRegion, authToken])

  const langsmithAuth = useMemo<LangSmithAuth>(
    () => ({ token: authToken, region: authRegion }),
    [authToken, authRegion]
  )

  // Memoize user metadata to prevent unnecessary re-renders
  const userEmail = useMemo(
    () => user?.email || userId || null,
    [user?.email, userId]
  )
  const userName = useMemo(
    () =>
      user?.user_metadata?.full_name ||
      user?.email ||
      (userId ? `Guest ${userId.slice(0, 8)}` : null),
    [user?.email, user?.user_metadata?.full_name, userId]
  )

  const handleRunCreated = useCallback((runId: string) => {
    if (!activeRunRef.current) return
    activeRunRef.current.runId = runId

    if (activeRunRef.current.cancelRequested && client) {
      void client.runs.cancel(threadId, runId).catch((error) => {
        console.warn("Unable to cancel LangGraph run:", error)
      })
    }
  }, [client, threadId])

  // ============================================================================
  // Custom Hooks
  // ============================================================================

  const { processStream, resumeStream } = useStreamHandler({
    client,
    threadId,
    setMessages,
    shouldInterruptRef,
    onRunCreated: handleRunCreated,
    userId,
    userEmail,
    userName,
    auth: langsmithAuth,
  })

  const {
    feedbackComment,
    showCommentInput,
    handleFeedback,
    handleSubmitComment,
    handleCancelComment,
    handleToggleComment,
    setFeedbackComment,
  } = useFeedback({
    messages,
    setMessages,
    auth: langsmithAuth,
    threadId,
  })

  // ============================================================================
  // Effects
  // ============================================================================

  // Restore draft when switching threads
  useEffect(() => {
    if (typeof window === 'undefined') return

    // Check if there's an initial message (from ticket page, etc.)
    // If so, let that take precedence on first load
    if (initialMessage && !uiState.hasAutoSent) {
      return
    }

    const draft = localStorage.getItem(`draft-${threadId}`)
    if (draft) {
      setLimitedInput(draft)
    } else {
      // Clear input when switching to thread with no draft
      setLimitedInput('')
    }
  }, [threadId, initialMessage, uiState.hasAutoSent, setLimitedInput])

  // Track if we've sent a message on the current thread to skip unnecessary reloads
  const hasSentMessageRef = useRef<string | null>(null)

  // Load conversation history when threadId changes
  useEffect(() => {
    // Capture the current threadId to prevent race conditions
    const currentThreadId = threadId

    const loadThreadHistory = async () => {
      // Skip loading for new threads - they don't exist in backend yet
      if (isNewThread) {
        console.log('New thread detected - skipping backend load')
        setMessages([])
        setHasMoreOlderMessages(false)
        oldestCursorRef.current = null
        uiDispatch({ type: 'SET_LOADING_THREAD', payload: false })
        return
      }

      // Skip reload if we just sent a message on this thread - client state is authoritative
      // This prevents race conditions where history reload overwrites trace URLs
      if (hasSentMessageRef.current === currentThreadId) {
        console.log('Skipping reload - we just sent a message on this thread')
        uiDispatch({ type: 'SET_LOADING_THREAD', payload: false })
        return
      }

      if (!LANGGRAPH_API_URL) {
        console.error("Missing NEXT_PUBLIC_LANGGRAPH_API_URL; cannot load thread history")
        uiDispatch({ type: 'SET_LOADING_THREAD', payload: false })
        return
      }

      // Wait for client to be ready (userId must be loaded first)
      if (!client) {
        console.log('Client not ready yet (waiting for userId)')
        uiDispatch({ type: 'SET_LOADING_THREAD', payload: false })
        return
      }

      try {
        console.log('Loading thread history for:', currentThreadId)
        // Only the most recent MESSAGES_PAGE_SIZE messages up front -- NOT
        // client.threads.getState(), which reads and returns the entire
        // history in one response. That was fine for most threads, but one
        // thread on this deployment has a single 145MB message and made
        // opening it (and the whole chat, since the response had to be
        // fully buffered/parsed) unusable. Older messages are fetched on
        // demand via infinite scroll -- see loadOlderMessages below.
        const page = await fetchThreadMessagesPage(currentThreadId, MESSAGES_PAGE_SIZE, null).catch((err) => {
          // 403 means auth issue (shouldn't happen after our fixes, but handle gracefully)
          if (err?.response?.status === 403 || err?.status === 403) {
            console.error('Authorization error loading thread:', err)
            // Notify parent to navigate to most recent thread
            onThreadNotFound?.()
            return null
          }

          // 404 means thread doesn't exist OR user doesn't have access
          if (err?.response?.status === 404 || err?.status === 404) {
            console.log('Thread not found (404) - may not exist or access denied')
            // Notify parent to navigate to most recent thread
            onThreadNotFound?.()
            return null
          }

          // Other errors - log but continue with empty thread
          console.error('Error fetching thread messages page:', err)
          return null
        })

        if (!page) {
          // Thread doesn't exist or wasn't accessible - start fresh
          console.log('No thread page found - starting with empty thread')
          setMessages([])
          setHasMoreOlderMessages(false)
          oldestCursorRef.current = null
          uiDispatch({ type: 'SET_LOADING_THREAD', payload: false })
          return
        }

        const threadMessages = page.messages || []
        oldestCursorRef.current = page.next_before
        setHasMoreOlderMessages(page.has_more)

        if (threadMessages.length === 0) {
          // Thread exists but has no messages - clear messages
          console.log('Thread exists but has no messages')
          setMessages([])
          uiDispatch({ type: 'SET_LOADING_THREAD', payload: false })
          return
        }

        const convertedMessages: Message[] = collapseConsecutiveAssistant(
          convertRawMessagesToUi(threadMessages, threadId)
        )

        console.log(`SUCCESS: Loaded ${convertedMessages.length} messages from thread history`)

        // Only set messages if we're still on the same thread (prevent race conditions)
        if (currentThreadId === threadId) {
          // Merge with existing messages to preserve client-side metadata (shareUrl, usageMetadata, thinkingDuration)
          // This prevents race conditions where generateShareLink() updates get overwritten by history reload
          setMessages(prev => {
            // Build lookup maps by message ID, runId, and content hash (for matching when IDs differ)
            // Client-generated IDs differ from backend IDs, and backend doesn't always have runId
            const existingById = new Map(
              prev.map(m => [m.id, { shareUrl: m.shareUrl, usageMetadata: m.usageMetadata, thinkingDuration: m.thinkingDuration, runId: m.runId }])
            )
            const existingByRunId = new Map(
              prev.filter(m => m.runId).map(m => [m.runId!, { shareUrl: m.shareUrl, usageMetadata: m.usageMetadata, thinkingDuration: m.thinkingDuration, runId: m.runId }])
            )
            // Match by role + content prefix (first 100 chars) as fallback when IDs don't match
            const existingByContent = new Map(
              prev.filter(m => m.role === 'assistant').map(m => [
                `${m.role}:${m.content.slice(0, 100)}`,
                { shareUrl: m.shareUrl, usageMetadata: m.usageMetadata, thinkingDuration: m.thinkingDuration, runId: m.runId }
              ])
            )

            return convertedMessages.map((msg, idx) => {
              // Try to find existing metadata by ID first, then by runId, then by content
              const existingByIdMatch = existingById.get(msg.id)
              const existingByRunIdMatch = msg.runId ? existingByRunId.get(msg.runId) : undefined
              const contentKey = `${msg.role}:${msg.content.slice(0, 100)}`
              const existingByContentMatch = msg.role === 'assistant' ? existingByContent.get(contentKey) : undefined
              const existing = existingByIdMatch || existingByRunIdMatch || existingByContentMatch

              if (existing) {
                return {
                  ...msg,
                  // Preserve runId from existing if backend doesn't have it
                  runId: msg.runId || existing.runId,
                  shareUrl: msg.shareUrl || existing.shareUrl,
                  usageMetadata: msg.usageMetadata || existing.usageMetadata,
                  thinkingDuration: msg.thinkingDuration || existing.thinkingDuration,
                }
              }
              return msg
            })
          })
          uiDispatch({ type: 'SET_LOADING_THREAD', payload: false })
        } else {
          console.log(`Discarding messages for ${currentThreadId} - now on ${threadId}`)
          return
        }

        // Fetch metadata from LangSmith for messages that have runIds but missing metadata
        // Use Promise.all to batch all updates and prevent race conditions
        const messagesNeedingMetadata = convertedMessages.filter(
          (msg): msg is Message & { runId: string } =>
            !!msg.runId && msg.role === 'assistant' && (!msg.usageMetadata || !msg.shareUrl)
        )

        if (messagesNeedingMetadata.length > 0) {
          const metadataUpdates = await Promise.all(
            messagesNeedingMetadata.map(async (msg) => {
              try {
                console.log(`Fetching metadata from LangSmith for message ${msg.id} with runId ${msg.runId}`)

                let usageMetadata = msg.usageMetadata
                let thinkingDuration = msg.thinkingDuration
                let shareUrl = msg.shareUrl

                if (!msg.usageMetadata) {
                  const run = await readRun(msg.runId, threadId, langsmithAuth)

                  if (run) {
                    usageMetadata = {
                      input_tokens: run.prompt_tokens || 0,
                      output_tokens: run.completion_tokens || 0,
                      total_tokens: run.total_tokens || 0,
                      input_cost: (run as any).prompt_cost || 0,
                      output_cost: (run as any).completion_cost || 0,
                      total_cost: (run as any).total_cost || 0,
                    }

                    thinkingDuration = run.end_time && run.start_time
                      ? new Date(run.end_time).getTime() - new Date(run.start_time).getTime()
                      : undefined
                  }
                }

                if (!msg.shareUrl) {
                  try {
                    shareUrl = await shareRun(msg.runId, threadId, langsmithAuth)
                  } catch {
                    // Share URL might not exist yet, that's ok
                  }
                }

                if (!usageMetadata && !thinkingDuration && !shareUrl) {
                  return null
                }

                return {
                  messageId: msg.id,
                  usageMetadata,
                  thinkingDuration,
                  shareUrl,
                }
              } catch (error) {
                console.log(`Could not fetch metadata for run ${msg.runId}:`, error)
                return null
              }
            })
          )

          // Apply all metadata updates in a single state update
          // Check thread ID again to prevent race conditions
          if (currentThreadId === threadId) {
            const validUpdates = metadataUpdates.filter((u): u is NonNullable<typeof u> => u !== null)
            if (validUpdates.length > 0) {
              setMessages(prev => prev.map(m => {
                const update = validUpdates.find(u => u.messageId === m.id)
                return update
                  ? {
                      ...m,
                      usageMetadata: update.usageMetadata || m.usageMetadata,
                      thinkingDuration: update.thinkingDuration || m.thinkingDuration,
                      shareUrl: update.shareUrl || m.shareUrl,
                    }
                  : m
              }))
            }
          }
        }
      } catch (error) {
        console.error("Unexpected error loading thread history:", error)
        uiDispatch({ type: 'SET_LOADING_THREAD', payload: false })
      }
    }

    // Start loading state
    console.log('Thread ID changed to:', threadId)
    uiDispatch({ type: 'SET_LOADING_THREAD', payload: true })

    // Clear the "sent message" flag if we're switching to a completely different thread
    // (but keep it if it's the same thread - that's the case we want to skip reload)
    if (hasSentMessageRef.current && hasSentMessageRef.current !== threadId) {
      hasSentMessageRef.current = null
    }

    // Load new thread immediately
    loadThreadHistory()
  }, [threadId, client, uiDispatch, isNewThread, langsmithAuth])

  /**
   * Fetch and prepend the next older page of thread history (infinite
   * scroll, triggered by MessageList when the user scrolls near the top).
   * Scroll-position preservation happens inside MessageList itself; this
   * just needs to fetch and merge into `messages` state.
   */
  const loadOlderMessages = useCallback(async () => {
    if (isLoadingOlder || !hasMoreOlderMessages || oldestCursorRef.current === null) return

    const loadingThreadId = threadId
    const cursor = oldestCursorRef.current
    setIsLoadingOlder(true)
    try {
      const page = await fetchThreadMessagesPage(loadingThreadId, MESSAGES_PAGE_SIZE, cursor)

      // User switched threads while this was in flight -- discard, the
      // effect above already reset pagination state for the new thread.
      if (loadingThreadId !== threadId) return

      oldestCursorRef.current = page.next_before
      setHasMoreOlderMessages(page.has_more)

      const olderMessages = convertRawMessagesToUi(page.messages || [], loadingThreadId)
      if (olderMessages.length > 0) {
        setMessages(prev => collapseConsecutiveAssistant([...olderMessages, ...prev]))
      }
    } catch (error) {
      console.error('Failed to load older messages:', error)
      // Leave hasMoreOlderMessages/cursor untouched so the user can retry
      // by scrolling again instead of silently losing access to older history.
    } finally {
      // Always reset, even if the user switched threads mid-request -- if
      // we only reset when threads still match, switching away while a
      // fetch was in flight would leave this stuck `true` forever, quietly
      // disabling infinite-scroll for every thread opened afterwards too
      // (both the handleScroll gate and the guard above check it).
      setIsLoadingOlder(false)
    }
  }, [threadId, isLoadingOlder, hasMoreOlderMessages])

  // Reattach to a run that's still executing on the backend when this thread
  // is (re)opened. Without this, refreshing the page (or switching threads
  // and back) while the agent is mid-response leaves the UI looking "done"
  // even though the run keeps going server-side — this picks it back up and
  // keeps streaming into the chat instead of leaving it stuck.
  const resumedThreadIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (isNewThread || !client || !threadId) return
    if (uiState.isLoadingThread) return // wait for history to finish loading first
    if (resumedThreadIdRef.current === threadId) return // already checked this thread
    if (activeRunRef.current) return // we're already actively streaming something

    resumedThreadIdRef.current = threadId
    const myThreadId = threadId

    // CATATAN RACE (ditemukan 2026-08-29 via test Playwright dari server #2):
    // efek ini dulu memakai flag `cancelled` di cleanup. Karena
    // uiState.isLoadingThread ada di deps, load history yang set isLoadingThread
    // TEPAT saat runs.list() sedang berjalan me-trigger re-run efek ->
    // cleanup membatalkan resume yang sedang jalan -> hasil runs.list dibuang
    // diam-diam -> re-run berikutnya keluar di guard resumedThreadIdRef di
    // atas -> resume mati total tanpa error (joinStream tak pernah dipanggil).
    // Fix: cleanup tidak lagi membatalkan; resume jalan sampai tuntas dan
    // hanya berhenti sendiri kalau user pindah thread (cek ref di bawah).
    const resumeActiveRun = async () => {
      try {
        const runs = await client.runs.list(threadId, { limit: 10 })
        const activeRun = runs
          .filter((run) => run.status === "pending" || run.status === "running")
          .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())[0]

        if (!activeRun) return
        if (resumedThreadIdRef.current !== myThreadId) return // user pindah thread

        console.log('Resuming in-progress run on thread open:', activeRun.run_id)

        const assistantMessageId = generateMessageId()
        activeRunRef.current = { runId: activeRun.run_id, assistantMessageId }
        shouldInterruptRef.current = false
        uiDispatch({ type: 'SET_LOADING', payload: true })

        try {
          await resumeStream(activeRun.run_id, assistantMessageId)
        } finally {
          // Jangan bersih-bersih kalau thread sudah berganti (milik resume
          // thread yang BARU -- jangan menimpa state-nya).
          if (resumedThreadIdRef.current === myThreadId) {
            activeRunRef.current = null
            uiDispatch({ type: 'FINISH_SEND' })
          }
        }
      } catch (error) {
        console.warn('Unable to check for in-progress runs on thread open:', error)
      }
    }

    resumeActiveRun()
  }, [threadId, client, isNewThread, uiState.isLoadingThread, resumeStream, uiDispatch])

  // Auto-focus textarea when loading completes and userId is available
  useEffect(() => {
    if (!uiState.isLoadingThread && userId && textareaRef.current) {
      // Small delay to ensure DOM is ready
      const timeoutId = setTimeout(() => {
        textareaRef.current?.focus()
      }, 100)
      return () => clearTimeout(timeoutId)
    }
  }, [uiState.isLoadingThread, userId])

  // Auto-focus textarea after AI finishes responding
  useEffect(() => {
    // Detect transition from loading (true) to not loading (false)
    const wasLoading = prevIsLoadingRef.current
    const isCurrentlyLoading = uiState.isLoading || uiState.isRegenerating

    // Update the ref for next render
    prevIsLoadingRef.current = isCurrentlyLoading

    // Focus only when transitioning from loading to not loading
    if (wasLoading && !isCurrentlyLoading && userId && textareaRef.current && messages.length > 0) {
      // Small delay to ensure DOM is ready and smooth transition
      const timeoutId = setTimeout(() => {
        textareaRef.current?.focus()
      }, 100)
      return () => clearTimeout(timeoutId)
    }
  }, [uiState.isLoading, uiState.isRegenerating, userId, messages.length])

  // ============================================================================
  // Event Handlers
  // ============================================================================

  // Process a single message (used for both immediate send and queue processing)
  const processMessage = useCallback(async (content: string, files: ImageAttachment[], userMessage: Message) => {
    uiDispatch({ type: 'START_SEND' })
    shouldInterruptRef.current = false
    hasSentMessageRef.current = threadId

    try {
      const assistantMessageId = generateMessageId()
      activeRunRef.current = { assistantMessageId }
      const { assistantContent } = await processStream(content, assistantMessageId, files)

      if (onThreadUpdate && assistantContent) {
        const firstUserMsg = messages.find((m) => m.role === "user") || userMessage
        const title = customTitle || truncate(firstUserMsg.content, 60) || "New conversation"
        const messageCount = messages.length + 2
        onThreadUpdate(threadId, title, truncate(assistantContent, 100), undefined, messageCount)
      }
    } catch (error) {
      if (activeRunRef.current?.cancelRequested) {
        return
      }
      console.error("Error streaming from LangGraph:", error)
      const errorMessage = createUserMessage(`Error: ${error instanceof Error ? error.message : "Failed to connect to the agent"}`)
      errorMessage.role = "assistant"
      setMessages((prev) => [...prev, errorMessage])

      if (onThreadUpdate) {
        const messageCount = messages.length + 2
        onThreadUpdate(threadId, customTitle || truncate(userMessage.content, 60) || "New conversation", truncate(errorMessage.content, 100), undefined, messageCount)
      }
    } finally {
      activeRunRef.current = null
      uiDispatch({ type: 'FINISH_SEND' })
    }
  }, [threadId, onThreadUpdate, processStream, messages, customTitle, uiDispatch])

  // Process queued messages one by one
  const processQueue = useCallback(async () => {
    if (isProcessingQueueRef.current || messageQueueRef.current.length === 0) return

    isProcessingQueueRef.current = true
    const nextMessage = messageQueueRef.current.shift()!

    // Remove from queue display and add to chat
    setQueuedMessagesDisplay(prev => prev.filter(m => m.id !== nextMessage.userMessage.id))
    setMessages((prev) => [...prev, nextMessage.userMessage])

    await processMessage(nextMessage.content, nextMessage.files, nextMessage.userMessage)

    isProcessingQueueRef.current = false

    // Process next in queue if any
    if (messageQueueRef.current.length > 0) {
      processQueue()
    }
  }, [processMessage])

  // Process queue when AI finishes responding
  useEffect(() => {
    const wasLoading = prevIsLoadingRef.current
    const isCurrentlyLoading = uiState.isLoading || uiState.isRegenerating

    // When loading finishes and there are queued messages, process them
    if (wasLoading && !isCurrentlyLoading && messageQueueRef.current.length > 0) {
      processQueue()
    }
  }, [uiState.isLoading, uiState.isRegenerating, processQueue])

  // Auto-send initial message (for ?q= URL param)
  useEffect(() => {
    const trimmedMessage = initialMessage?.trim()
    if (!trimmedMessage || uiState.hasAutoSent || uiState.isLoadingThread || !userId || !client) {
      return
    }

    uiDispatch({ type: 'SET_AUTO_SENT', payload: true })
    const cappedMessage = trimmedMessage.slice(0, MAX_INPUT_CHARS)
    if (trimmedMessage.length > MAX_INPUT_CHARS) {
      setInputError(INPUT_TOO_LONG_MESSAGE)
    }

    if (autoSend) {
      const userMessage = createUserMessage(cappedMessage)
      setMessages((prev) => [...prev, userMessage])
      processMessage(cappedMessage, [], userMessage)
        .then(() => onInitialMessageSent?.())
        .catch((error) => {
          console.error('Failed to auto-send initial message:', error)
          onInitialMessageSent?.() // Clear URL param even on error to prevent retry loops
        })
    } else {
      // Just populate input (existing behavior for ticket page, etc.)
      setLimitedInput(trimmedMessage)
    }
  }, [initialMessage, autoSend, uiState.hasAutoSent, uiState.isLoadingThread, userId, client, setLimitedInput, uiDispatch, processMessage, onInitialMessageSent])

  const handleSend = useCallback(async () => {
    if (!uiState.input.trim() && attachedFiles.length === 0) {
      return
    }

    if (!userId || !client) {
      return
    }

    // Block send while any attachment is still mid-upload. Sending early
    // used to make use-stream-handler.ts fall back to inlining the raw
    // (undecoded, often binary) file bytes straight into the prompt --
    // confirmed 2026-09-14 on a real thread where a 145MB .xlsx landed
    // in a single message because the user hit send before /uploadFile
    // finished. That inline fallback is being removed entirely, so this
    // guard is now the only thing standing between "still uploading" and
    // a stuck send -- don't remove one without the other.
    if (attachedFiles.some(f => f.uploadStatus === "uploading")) {
      setInputError("Masih ada file yang sedang diupload, tunggu sebentar sebelum kirim.")
      return
    }

    const userMessage = createUserMessage(uiState.input)
    if (attachedFiles.length > 0) {
      userMessage.images = attachedFiles
    }

    const currentInput = uiState.input
    const currentFiles = [...attachedFiles]

    // Clear input and files immediately
    setInput("")
    setInputError(null)
    clearFiles()

    // If currently loading, queue the message (don't show in chat yet)
    if (uiState.isLoading || uiState.isRegenerating) {
      const queuedItem = {
        content: currentInput,
        files: currentFiles,
        userMessage,
      }
      messageQueueRef.current.push(queuedItem)
      setQueuedMessagesDisplay(prev => [...prev, { content: currentInput, id: userMessage.id }])
      return
    }

    // Show message in chat and process immediately
    setMessages((prev) => [...prev, userMessage])
    await processMessage(currentInput, currentFiles, userMessage)

    // Check if anything was queued while processing
    if (messageQueueRef.current.length > 0) {
      processQueue()
    }
  }, [uiState.input, uiState.isLoading, uiState.isRegenerating, attachedFiles, userId, client, setInput, clearFiles, processMessage, processQueue])

  const handleStop = useCallback(async () => {
    console.log('User requested stop')
    uiDispatch({ type: 'SET_STOPPING', payload: true })
    shouldInterruptRef.current = true
    const activeRun = activeRunRef.current

    if (activeRun) {
      activeRun.cancelRequested = true
    }

    // Selalu coba cancel selama kita tahu threadId, walau activeRunRef belum
    // terisi (race dengan resume-effect) -- runId boleh null, backend
    // PID-kill (upload_server.py) mencocokkan proses cuma lewat thread_id
    // jadi tetap berhasil; server.py sendiri juga tidak error kalau run_id
    // tidak cocok (cuma no-op 202). String KOSONG tidak boleh dipakai di
    // sini -- jadi "/runs//cancel" (slash ganda) yang gagal di-route nginx
    // maupun FastAPI (keduanya butuh >=1 karakter di segmen run_id), beda
    // dengan `null` yang tetap ter-serialize jadi segmen "null" (non-kosong).
    if (client && threadId) {
      try {
        await client.runs.cancel(threadId, (activeRun?.runId ?? null) as string)
      } catch (error) {
        console.warn("Unable to cancel LangGraph run:", error)
      }
    }
  }, [client, threadId, uiDispatch])

  const handleRegenerate = useCallback(async () => {
    if (uiState.isLoading || uiState.isRegenerating) return

    const lastUserMessage = [...messages].reverse().find((m) => m.role === "user")
    if (!lastUserMessage) return

    const messagesUpToLastUser = messages.slice(0, messages.findIndex((m) => m.id === lastUserMessage.id) + 1)
    setMessages(messagesUpToLastUser)
    uiDispatch({ type: 'START_REGENERATE' })
    shouldInterruptRef.current = false

    try {
      const assistantMessageId = generateMessageId()
      activeRunRef.current = { assistantMessageId }
      const { assistantContent } = await processStream(lastUserMessage.content, assistantMessageId)

      if (onThreadUpdate && assistantContent) {
        const firstUserMsg = messagesUpToLastUser.find((m) => m.role === "user")
        const title = customTitle || (firstUserMsg ? truncate(firstUserMsg.content, 60) : "New conversation")
        const messageCount = messagesUpToLastUser.length + 1
        onThreadUpdate(threadId, title, truncate(assistantContent, 100), undefined, messageCount)
      }
    } catch (error) {
      if (activeRunRef.current?.cancelRequested) {
        return
      }
      console.error("Error regenerating:", error)
      const errorMessage = createUserMessage(`Error: ${error instanceof Error ? error.message : "Failed to regenerate response"}`)
      errorMessage.role = "assistant"
      setMessages((prev) => [...prev, errorMessage])
    } finally {
      activeRunRef.current = null
      uiDispatch({ type: 'FINISH_REGENERATE' })
    }
  }, [uiState.isLoading, uiState.isRegenerating, messages, processStream, onThreadUpdate, threadId, uiDispatch])

  const handleEditAndRerun = useCallback(async (messageId: string, newContent: string) => {
    console.log('Edit and rerun from message:', messageId, 'new content:', newContent.slice(0, 50))

    if (uiState.isLoading || uiState.isRegenerating) return

    const messageIndex = messages.findIndex((m) => m.id === messageId)
    if (messageIndex === -1) return

    const messagesUpToEdit = messages.slice(0, messageIndex)
    const updatedMessage = {
      ...messages[messageIndex],
      content: newContent,
    }

    setMessages([...messagesUpToEdit, updatedMessage])
    uiDispatch({ type: 'SET_LOADING', payload: true })
    shouldInterruptRef.current = false

    try {
      const assistantMessageId = generateMessageId()
      console.log('Rerunning from edited message with assistantMessageId:', assistantMessageId)
      activeRunRef.current = { assistantMessageId }
      const { assistantContent } = await processStream(newContent, assistantMessageId)

      if (onThreadUpdate && assistantContent) {
        const firstUserMsg = messagesUpToEdit.find((m) => m.role === "user") || updatedMessage
        const title = customTitle || truncate(firstUserMsg.content, 60) || "New conversation"
        const messageCount = messagesUpToEdit.length + 2
        onThreadUpdate(threadId, title, truncate(assistantContent, 100), undefined, messageCount)
      }
    } catch (error) {
      if (activeRunRef.current?.cancelRequested) {
        return
      }
      console.error("Error rerunning from edit:", error)
      const errorMessage = createUserMessage(`Error: ${error instanceof Error ? error.message : "Failed to rerun from edit"}`)
      errorMessage.role = "assistant"
      setMessages((prev) => [...prev, errorMessage])
    } finally {
      activeRunRef.current = null
      uiDispatch({ type: 'SET_LOADING', payload: false })
      uiDispatch({ type: 'SET_STOPPING', payload: false })
    }
  }, [uiState.isLoading, uiState.isRegenerating, messages, processStream, onThreadUpdate, threadId, uiDispatch])

  const handleCopy = useCallback(async (content: string, messageId: string) => {
    await navigator.clipboard.writeText(content)
    uiDispatch({ type: 'SET_COPIED_ID', payload: messageId })
    setTimeout(() => uiDispatch({ type: 'SET_COPIED_ID', payload: null }), 2000)
  }, [uiDispatch])

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      if (userId) {
        handleSend()
      }
    }
  }, [userId, handleSend])

  const handleFileButtonClick = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (fileInputRef.current) {
      fileInputRef.current.click()
    }
  }, [])

  const handleInputBeforeInput = useCallback((e: React.FormEvent<HTMLTextAreaElement>) => {
    const nativeEvent = e.nativeEvent as InputEvent
    const insertedText = nativeEvent.data
    if (!insertedText) return

    const target = e.currentTarget
    const selectionLength = target.selectionEnd - target.selectionStart
    const nextLength = target.value.length - selectionLength + insertedText.length

    if (nextLength + attachedTextLength > MAX_INPUT_CHARS) {
      e.preventDefault()
      setInputError(INPUT_TOO_LONG_MESSAGE)
    }
  }, [attachedTextLength])

  const handleInputPaste = useCallback(async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedText = e.clipboardData?.getData("text") ?? ""
    if (pastedText) {
      const target = e.currentTarget
      const selectionLength = target.selectionEnd - target.selectionStart
      const nextLength = target.value.length - selectionLength + pastedText.length

      if (nextLength + attachedTextLength > MAX_INPUT_CHARS) {
        e.preventDefault()
        setInputError(INPUT_TOO_LONG_MESSAGE)
        return
      }
    }

    await handlePaste(e)
  }, [attachedTextLength, handlePaste])

  // ============================================================================
  // Computed Values
  // ============================================================================

  // Check if this is a new chat (no messages yet)
  const isNewChat = messages.length === 0 && !uiState.isLoadingThread

  // ============================================================================
  // Render
  // ============================================================================

  return (
    <>
      <style>{scrollbarStyles}</style>
      <main className="flex-1 flex flex-col overflow-hidden relative">
        <MessageList
          messages={messages}
          threadId={threadId}
          showToolCalls={showToolCalls}
          isRegenerating={uiState.isRegenerating}
          copiedId={uiState.copiedId}
          onCopy={handleCopy}
          onRegenerate={handleRegenerate}
          onEditAndRerun={handleEditAndRerun}
          feedbackComment={feedbackComment}
          showCommentInput={showCommentInput}
          onFeedback={handleFeedback}
          onSubmitComment={handleSubmitComment}
          onCancelComment={handleCancelComment}
          onToggleComment={handleToggleComment}
          setFeedbackComment={setFeedbackComment}
          hasMoreOlder={hasMoreOlderMessages}
          isLoadingOlder={isLoadingOlder}
          onLoadOlder={loadOlderMessages}
        />

        {isNewChat ? (
          <WelcomeScreen
            input={cappedDisplayInput}
            onInputChange={setLimitedInput}
            onBeforeInput={handleInputBeforeInput}
            onSend={handleSend}
            onKeyDown={handleKeyDown}
            isLoading={uiState.isLoading}
            isStopping={uiState.isStopping}
            onStop={handleStop}
            userId={userId}
            attachedFiles={attachedFiles}
            uploadError={uploadError}
            inputError={inputError}
            isDragging={isDragging}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            onPaste={handleInputPaste}
            onRemoveFile={removeFile}
            onFileButtonClick={handleFileButtonClick}
            fileInputRef={fileInputRef}
            onFileSelect={handleFileSelect}
            textareaRef={textareaRef}
            isVoiceListening={isVoiceListening}
            isVoiceSupported={isVoiceSupported}
            onVoiceToggle={toggleVoiceListening}
            voiceError={voiceError}
          />
        ) : (
          <ChatInput
            input={cappedDisplayInput}
            onInputChange={setLimitedInput}
            onBeforeInput={handleInputBeforeInput}
            onSend={handleSend}
            onKeyDown={handleKeyDown}
            isLoading={uiState.isLoading}
            isStopping={uiState.isStopping}
            onStop={handleStop}
            userId={userId}
            attachedFiles={attachedFiles}
            uploadError={uploadError}
            inputError={inputError}
            isDragging={isDragging}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            onPaste={handleInputPaste}
            onRemoveFile={removeFile}
            onFileButtonClick={handleFileButtonClick}
            fileInputRef={fileInputRef}
            onFileSelect={handleFileSelect}
            textareaRef={textareaRef}
            isVoiceListening={isVoiceListening}
            isVoiceSupported={isVoiceSupported}
            onVoiceToggle={toggleVoiceListening}
            voiceError={voiceError}
            queuedMessages={queuedMessagesDisplay}
          />
        )}
      </main>
    </>
  )
}
