import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { useOptionalDevicContext } from '../provider';
import type { TenantMetadata, SubtenantMetadata } from '../provider';
import { DevicApiClient, DevicApiError } from '../api/client';
import { usePolling, resolvePollingInterval, resolveStreaming } from './usePolling';
import { useModelInterface, type PendingWidgetCall } from './useModelInterface';
import { createLogger } from '../utils/logger';
import { useAssistantInfo } from '../api/assistantInfo';
import { useTranslations } from '../i18n';
import { useDevicLiveVoice, type UseDevicLiveVoiceResult } from './useDevicLiveVoice';
import { pendingAsyncSubagentIds } from '../utils/asyncSubagents';
import { describeUpload } from '../utils/uploadFile';
import type {
  ChatMessage,
  ChatFile,
  CompactionActivity,
  DevicUploadFile,
  CompactionCheckpoint,
  ModelInterfaceTool,
  McpElicitationDecision,
  PendingMcpElicitation,
  PendingToolApproval,
  PinnedMessage,
  PinnedMessageEntry,
  QueueDisposition,
  RealtimeChatHistory,
  RealtimeStatus,
  RecalledMemoryRecord,
  ResumePausedChatResponse,
  StopScope,
  TenantLimitExceeded,
} from '../api/types';

/**
 * Cadence for the handoff watch, which only waits for the parent thread to
 * leave `handed_off` and so does not need the main conversation's rhythm.
 * A configured `pollingInterval` still wins over it.
 */
const DEFAULT_HANDOFF_POLL_INTERVAL_MS = 5000;

/**
 * How many polls the conversation may read as finished while it still owes an
 * answer to something queued, before the wait is given up.
 *
 * The window is real: a run liquidates, and the follow-up run that drains the
 * queue has not marked itself as processing yet. Bounded so a message that
 * never comes back cannot poll forever.
 */
const QUEUE_HANDOVER_GRACE_TICKS = 60;

/**
 * A timed pause is resumed by a server scheduler that runs once a minute, so
 * the conversation can still read `paused_for_resume` for up to a minute after
 * its deadline. The watch stays attached for this long past the deadline,
 * waiting for the run to start, instead of reconnecting every few seconds.
 */
const PAUSE_RESUME_HOLD_MS = 3 * 60_000;
/** Between checks once a pause is overdue past the hold window. */
const PAUSE_RESUME_OVERDUE_RETRY_MS = 30_000;

/**
 * How long a stream may stay quiet on a conversation that has called one of
 * this client's tools, before the state is asked for directly.
 *
 * The call arrives in a `processing` frame and the `waiting_for_tool_response`
 * one follows within milliseconds — but WebKit (Safari, every iOS browser)
 * can hold the end of what just arrived on a streamed fetch until more bytes
 * come in, which with nothing else to send was the next keep-alive. The tool
 * then ran seconds late. A single `/realtime` read does not depend on that.
 * Doubles on each read that still finds the conversation processing (a
 * backend tool in the same turn), up to the cap.
 */
export const CLIENT_TOOL_RECHECK_MS = 1_000;
const CLIENT_TOOL_RECHECK_MAX_MS = 5_000;

/** Messages are matched to their optimistic copies by text, so it is normalized. */
const normalizeText = (text?: string): string => (text ?? '').trim();

/** The pins as the conversation stores them, without the messages attached. */
const stripPinnedMessages = (entries: PinnedMessageEntry[]): PinnedMessage[] =>
  entries.map(({ message: _message, ...stored }) => stored);

export interface UseDevicChatOptions {
  /** Opt-in full-duplex voice. Uses the same chat SSE and client tools. */
  liveVoice?: { enabled: boolean };
  /**
   * Assistant identifier
   */
  assistantId: string;

  /**
   * Existing chat UID to continue a conversation
   */
  chatUid?: string;

  /**
   * API key (overrides provider context)
   */
  apiKey?: string;

  /**
   * Base URL (overrides provider context)
   */
  baseUrl?: string;

  /**
   * Tenant ID for multi-tenant environments
   */
  tenantId?: string;

  /**
   * Tenant metadata (e.g. { name, email, imageUrl })
   */
  tenantMetadata?: TenantMetadata;

  /**
   * Subtenant ID identifying a user/entity inside the tenant
   */
  subtenantId?: string;

  /**
   * Subtenant metadata (e.g. { id, name, email, imageUrl })
   */
  subtenantMetadata?: SubtenantMetadata;

  /**
   * Tags applied to the conversation. Sent as the top-level `tags` of each
   * message (distinct from metadata). Falls back to the DevicProvider's `tags`
   * and is merged (deduped) with any per-message tags passed to `sendMessage`.
   */
  tags?: string[];

  /**
   * Tools enabled from the assistant's configured tool groups
   */
  enabledTools?: string[];

  /**
   * Apps the end user connected that should sit out the messages sent from
   * here, by slug (`["gmail"]`).
   *
   * A deny list over their own connected apps, not over the assistant's tools:
   * what is not named stays available. Sent with every message while it is set,
   * so it lasts as long as the caller keeps it set — the server keeps nothing
   * and the account is never disconnected.
   */
  disabledIntegrations?: string[];

  /**
   * Client-side tools for model interface protocol
   */
  modelInterfaceTools?: ModelInterfaceTool[];

  /**
   * How often (ms) the conversation in progress is polled for new content.
   * Overrides the DevicProvider's `pollingInterval`. Values below 250 ms are
   * clamped.
   * @default 1000
   */
  pollingInterval?: number;

  /**
   * Follow the conversation over a server-sent event stream instead of
   * polling it. Overrides the DevicProvider's `streaming`.
   *
   * Where `fetch` cannot stream (React Native's own) this quietly stays on
   * polling; pass a `fetch` that can (`expo/fetch`) to stream there.
   * @default false
   */
  streaming?: boolean;

  /**
   * The `fetch` this hook's requests go through. Overrides the
   * DevicProvider's `fetch`; defaults to the global one.
   */
  fetch?: typeof fetch;

  /**
   * Callback when a message is sent
   */
  onMessageSent?: (message: ChatMessage) => void;

  /**
   * Callback when a message is received
   */
  onMessageReceived?: (message: ChatMessage) => void;

  /**
   * Callback when a tool is called
   */
  onToolCall?: (toolName: string, params: any) => void;

  /**
   * Callback when an error occurs
   */
  onError?: (error: Error) => void;

  /**
   * Callback when a new chat is created
   */
  onChatCreated?: (chatUid: string) => void;

  /**
   * Custom file upload handler. When provided, replaces the default
   * upload to Devic API. Receives the files exactly as they were passed to
   * `sendMessage` (browser `File`s, or React Native `{ uri, name, type }`
   * descriptors) and must return an array of ChatFile with downloadUrl set.
   */
  // Method syntax on purpose: it keeps a handler typed `(files: File[])`,
  // written before files could be anything else, assignable.
  onFileUpload?(files: DevicUploadFile[]): Promise<ChatFile[]>;

  /**
   * Whether this assistant takes messages while the conversation is busy.
   *
   * Left unset it is resolved from the assistant itself (`messageQueueEnabled`),
   * through the shared per-assistant lookup — one request, shared with the
   * avatar and the connected-apps control, whichever asks first. Pass a boolean
   * to skip the lookup entirely or to override what it says.
   *
   * With it off the input closes while the assistant answers, as it always has.
   * With it on, a message written mid-answer is accepted and joins the
   * assistant's next turn.
   */
  messageQueue?: boolean;

  /**
   * Enable debug logging to the browser console.
   * Overrides the provider-level debug setting when provided.
   * @default false
   */
  debug?: boolean;
}

/**
 * What became of a send.
 *
 * `queued` is an acceptance, not a failure: the message is on the conversation
 * and will be answered later. `rejected` is the opposite — nothing was
 * accepted, and the caller still holds the only copy of what the user wrote.
 */
export type SendMessageResult =
  | { queued: true; queuePosition: number; willProcess: QueueDisposition }
  | { queued: false }
  | {
      rejected: true;
      /**
       * `chat_busy`: this assistant does not queue and is working.
       * `queue_full`: it does, and the queue is at its configured ceiling.
       * `error`: anything else, already reported through `error`/`onError`.
       */
      reason: 'chat_busy' | 'queue_full' | 'error';
      message: string;
      /** What the user wrote, so it can be restored. */
      restoredText: string;
    };

export interface StopResult {
  /** Text of the queued messages the stop threw away, joined by newlines. */
  restoredText?: string;
  /** How many were discarded. */
  discarded: number;
  scope: StopScope;
  outcome?: 'stop_requested' | 'tool_wait_closed' | 'conversation_cancelled';
  cancelledSubagentIds?: string[];
  suppressedSubagentResultIds?: string[];
}

export interface UseDevicChatResult {
  voice: UseDevicLiveVoiceResult;
  /**
   * Current chat messages
   */
  messages: ChatMessage[];

  /**
   * Current chat UID
   */
  chatUid: string | null;

  /**
   * Whether a message is being processed
   */
  isLoading: boolean;

  /**
   * Current status
   */
  status: RealtimeStatus | 'idle';

  /** Original deadline and reason while the assistant is in a timed pause. */
  pausedUntil: number | null;
  pausedReason: string | null;
  /** True while the explicit early-resume request is being claimed. */
  isResumingPause: boolean;
  /** Error from the last explicit early-resume attempt, if any. */
  resumePauseError: Error | null;

  /**
   * Last error
   */
  error: Error | null;

  /**
   * Set when the last message was blocked by a tenant/subtenant usage limit
   * (HTTP 429 / realtime status `limit_exceeded`). Carries the blocking rule,
   * current vs. limit and when the window resets. `null` while not limited.
   * Cleared when a new message is sent or the chat is cleared.
   */
  limitExceeded: TenantLimitExceeded | null;
  /** System reason this conversation stopped, if any. */
  stopReason: string | null;

  /**
   * Structured long-term-memory recall events of the conversation, streamed
   * in while the assistant is still processing (via the realtime poll) and
   * hydrated from the persisted history on load. Empty for assistants
   * without memory.
   */
  recalledMemories: RecalledMemoryRecord[];

  /**
   * Compaction checkpoints of the conversation, oldest first. Each one folds
   * the messages before its boundary into a summary the model reads instead
   * of them; the messages themselves stay in `messages`.
   */
  compactions: CompactionCheckpoint[];

  /**
   * The compaction being written right now, or null. A compaction is a model
   * call of its own between two assistant messages, so this is what tells a
   * UI why the conversation has gone quiet.
   */
  compaction: CompactionActivity | null;

  /**
   * Messages pinned in this conversation, in the order they were pinned. They
   * live on the conversation, so every client showing it sees the same ones.
   * Each points at a message by its server uid — `serverUid ?? uid` of the
   * entries of `messages`.
   */
  pinnedMessages: PinnedMessage[];

  /**
   * Pin a user or assistant message by its server uid. Applied at once and
   * rolled back if the API refuses it, in which case the error is reported
   * through `error` and `onError` and the promise rejects.
   */
  pinMessage: (messageUid: string) => Promise<void>;

  /** Unpin a message by its server uid. Same contract as `pinMessage`. */
  unpinMessage: (messageUid: string) => Promise<void>;

  /**
   * Whether the assistant has handed off to a subagent
   */
  handedOff: boolean;

  /**
   * The subthread ID when a handoff is active
   */
  handedOffSubThreadId: string | null;

  /**
   * Send a message
   */
  sendMessage: (
    message: string,
    options?: {
      /**
       * Attachments: browser `File`s, or in React Native `{ uri, name, type }`
       * descriptors. Uploaded as they are, never read into memory.
       */
      files?: DevicUploadFile[];
      metadata?: Record<string, any>;
      /** Id of a speech-to-text transcript that seeded this message. */
      transcriptId?: string;
      /** Per-message tags, merged (deduped) with the resolved conversation tags. */
      tags?: string[];
      /**
       * Connected apps to leave out of this one message, by slug. Replaces the
       * hook's own `disabledIntegrations` rather than adding to it, so a caller
       * can send one message with everything on by passing `[]`.
       */
      disabledIntegrations?: string[];
    }
  ) => Promise<SendMessageResult>;

  /**
   * Clear the chat and start a new conversation
   */
  clearChat: () => void;

  /**
   * Load an existing chat
   */
  loadChat: (chatUid: string) => Promise<void>;

  /**
   * Called when the handoff subagent completes.
   * Triggers reload of full chat content.
   */
  onHandoffCompleted: () => void;

  /**
   * How many messages this conversation has accepted but not yet shown to the
   * model. Includes anything queued through another channel, so it is the
   * conversation's queue and not this client's.
   */
  queuedCount: number;

  /**
   * Whether this assistant takes messages while it is busy — resolved from the
   * assistant, or from the `messageQueue` option when given. False until the
   * lookup settles: an input that opens and then closes is worse than one that
   * opens a beat late.
   */
  queueEnabled: boolean;

  /**
   * Stop the current conversation processing.
   *
   * Returns the text of anything the stop discarded, so the caller can put it
   * back where the user wrote it — a stop should not be the way someone's
   * typing disappears.
   */
  stopChat: (scope?: StopScope) => Promise<StopResult>;

  /** End an active timed pause immediately and continue the same turn. */
  resumeNow: () => Promise<ResumePausedChatResponse>;

  /**
   * Pending tool calls that require user interaction via a response widget
   */
  pendingWidgetCalls: PendingWidgetCall[];

  /**
   * Submit a response for a pending widget tool call.
   * Sends the response to the API and resumes the conversation.
   */
  submitWidgetResponse: (toolCallId: string, response: any) => Promise<void>;

  /**
   * Cancel a pending widget tool call.
   * Sends an error response so the model can continue.
   */
  cancelWidgetCall: (toolCallId: string, reason?: string) => Promise<void>;

  /** Backend-owned calls that cannot run until the user decides. */
  pendingToolApprovals: PendingToolApproval[];
  resolveToolApprovals: (
    decisions: { toolCallId: string; approved: boolean }[],
  ) => Promise<void>;
  /** MCP server requests waiting for explicit end-user input. */
  pendingMcpElicitations: PendingMcpElicitation[];
  resolveMcpElicitations: (
    decisions: McpElicitationDecision[],
  ) => Promise<void>;
}

/**
 * Main hook for managing chat with a Devic assistant
 *
 * @example
 * ```tsx
 * const {
 *   messages,
 *   isLoading,
 *   sendMessage,
 * } = useDevicChat({
 *   assistantId: 'my-assistant',
 *   modelInterfaceTools: [
 *     {
 *       toolName: 'get_user_location',
 *       schema: { ... },
 *       callback: async () => ({ lat: 40.7, lng: -74.0 })
 *     }
 *   ],
 *   onMessageReceived: (msg) => console.log('Received:', msg),
 * });
 * ```
 */
export function useDevicChat(options: UseDevicChatOptions): UseDevicChatResult {
  const {
    assistantId,
    chatUid: initialChatUid,
    apiKey: propsApiKey,
    baseUrl: propsBaseUrl,
    tenantId,
    tenantMetadata,
    subtenantId,
    subtenantMetadata,
    tags,
    enabledTools,
    disabledIntegrations,
    modelInterfaceTools = [],
    pollingInterval: propsPollingInterval,
    streaming: propsStreaming,
    fetch: propsFetch,
    onMessageSent,
    onMessageReceived,
    onToolCall,
    onError,
    onChatCreated,
    onFileUpload,
    messageQueue,
    debug: propsDebug,
  } = options;

  // Get context (may be null if not wrapped in provider)
  const t = useTranslations();
  // Read through a ref inside the polling callbacks: they are built once and
  // must not be rebuilt (restarting the poll) just because a dictionary changed.
  const tRef = useRef(t);
  tRef.current = t;
  const context = useOptionalDevicContext();

  // Resolve configuration
  const apiKey = propsApiKey || context?.apiKey;
  const getTenantSession = context?.getTenantSession;
  const onSessionExpired = context?.onSessionExpired;
  const fetchImpl = propsFetch ?? context?.fetch;
  const baseUrl = propsBaseUrl || context?.baseUrl || 'https://api.devic.ai';
  const resolvedTenantId = tenantId || context?.tenantId;
  const resolvedTenantMetadata = { ...context?.tenantMetadata, ...tenantMetadata };
  const resolvedSubtenantId = subtenantId || context?.subtenantId;
  const resolvedSubtenantMetadata = {
    ...context?.subtenantMetadata,
    ...subtenantMetadata,
  };
  // Provider tags + hook tags, deduped. Per-message tags are merged at send time.
  const resolvedTags = useMemo(
    () => Array.from(new Set([...(context?.tags ?? []), ...(tags ?? [])])),
    [context?.tags, tags]
  );
  const pollingInterval = resolvePollingInterval(
    propsPollingInterval,
    context?.pollingInterval
  );
  const streaming = resolveStreaming(propsStreaming, context?.streaming);
  const handoffPollingInterval = resolvePollingInterval(
    propsPollingInterval,
    context?.pollingInterval,
    DEFAULT_HANDOFF_POLL_INTERVAL_MS
  );
  const debug = propsDebug ?? context?.debug ?? false;
  const log = useMemo(() => createLogger(debug), [debug]);
  const logRef = useRef(log);
  logRef.current = log;

  // State
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [streamingMessage, setStreamingMessage] = useState<ChatMessage | null>(null);
  const [chatUid, setChatUid] = useState<string | null>(initialChatUid || null);
  useEffect(() => { setStreamingMessage(null); }, [chatUid]);
  const [isLoading, setIsLoading] = useState(false);
  const [status, setStatus] = useState<RealtimeStatus | 'idle'>('idle');
  const [stopReason, setStopReason] = useState<string | null>(null);
  const [pausedUntil, setPausedUntil] = useState<number | null>(null);
  const [pausedReason, setPausedReason] = useState<string | null>(null);
  const [isResumingPause, setIsResumingPause] = useState(false);
  const [resumePauseError, setResumePauseError] = useState<Error | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [limitExceeded, setLimitExceeded] = useState<TenantLimitExceeded | null>(
    null
  );

  // Long-term-memory recall events of the conversation. The realtime blob
  // only carries the in-flight run's records, so incoming batches merge (by
  // uid) instead of replacing — earlier runs' recalls stay visible.
  const [recalledMemories, setRecalledMemories] = useState<RecalledMemoryRecord[]>([]);
  const mergeRecalledMemories = useCallback(
    (incoming?: RecalledMemoryRecord[]) => {
      if (!incoming?.length) return;
      setRecalledMemories((prev) => {
        const known = new Set(prev.map((r) => r.uid));
        const fresh = incoming.filter((r) => !known.has(r.uid));
        return fresh.length ? [...prev, ...fresh] : prev;
      });
    },
    []
  );

  // Compaction checkpoints of the conversation, and the one being written
  // right now. Same merge rule as the recalls: the realtime blob only carries
  // the in-flight run's checkpoints, so incoming batches merge by uid.
  const [compactions, setCompactions] = useState<CompactionCheckpoint[]>([]);
  const mergeCompactions = useCallback((incoming?: CompactionCheckpoint[]) => {
    if (!incoming?.length) return;
    setCompactions((prev) => {
      const known = new Set(prev.map((c) => c.uid));
      const fresh = incoming.filter((c) => !known.has(c.uid));
      return fresh.length ? [...prev, ...fresh] : prev;
    });
  }, []);
  // Absent on every ordinary realtime write, which is how a finished
  // compaction stops being reported.
  const [compaction, setCompaction] = useState<CompactionActivity | null>(null);

  // Pinned messages of the conversation. Taken from the history on load and
  // kept in step by the pin calls; the realtime blob does not carry them.
  const [pinnedMessages, setPinnedMessages] = useState<PinnedMessage[]>([]);

  // Handoff state
  const [handedOff, setHandedOff] = useState(false);
  const [handedOffSubThreadId, setHandedOffSubThreadId] = useState<string | null>(null);
  const handoffPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Polling state
  const [shouldPoll, setShouldPoll] = useState(false);
  const pauseResumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const schedulePauseResumeWatch = useCallback(
    (pausedUntil?: number) => {
      if (pauseResumeTimerRef.current) {
        clearTimeout(pauseResumeTimerRef.current);
      }
      const untilDeadline = (pausedUntil || Date.now()) - Date.now();
      const delay = Math.min(
        untilDeadline > 0
          ? untilDeadline + 5_000
          : PAUSE_RESUME_OVERDUE_RETRY_MS,
        2_147_000_000
      );
      // Only watch: the conversation is still paused until the server starts
      // the run. Marking it busy here made the drawer flip between "paused"
      // and "processing" on every check while the scheduler had not run yet.
      pauseResumeTimerRef.current = setTimeout(() => {
        setShouldPoll(true);
      }, delay);
    },
    []
  );

  // Keep a ref to chatUid so async callbacks always read the latest value
  const chatUidRef = useRef(chatUid);
  chatUidRef.current = chatUid;

  // Read by `sendMessage`, which must not restate the state of a run already in
  // flight — its own callback identity would otherwise carry a stale value.
  const isLoadingRef = useRef(isLoading);
  isLoadingRef.current = isLoading;

  // Two messages sent inside the same millisecond would otherwise share a uid,
  // which the queue makes easy to do.
  const optimisticSeqRef = useRef(0);

  // Refs for callbacks
  const onMessageReceivedRef = useRef(onMessageReceived);
  const onErrorRef = useRef(onError);
  const onChatCreatedRef = useRef(onChatCreated);

  useEffect(() => {
    onMessageReceivedRef.current = onMessageReceived;
    onErrorRef.current = onError;
    onChatCreatedRef.current = onChatCreated;
  });

  // Create API client
  const client = useMemo(() => apiKey || getTenantSession
    ? new DevicApiClient({ apiKey, baseUrl, getTenantSession, onSessionExpired, fetch: fetchImpl }) : null,
    [apiKey, baseUrl, getTenantSession, onSessionExpired, fetchImpl]);
  const clientRef = useRef<DevicApiClient | null>(client);
  // A voice controller keeps its original client for teardown. Mutating its
  // credentials on account switch would close the old session as the new user.
  clientRef.current = client;

  // --- Message queue --------------------------------------------------------

  /**
   * Messages accepted by this conversation that the model has not seen yet.
   * Taken from the poll, so it counts whatever else queued on the conversation
   * too — another tab, or the same person writing from another channel.
   */
  const [queuedCount, setQueuedCount] = useState(0);

  /**
   * When something was queued from here that has not been answered yet.
   *
   * Deliberately not a list of the texts sent: a drain can merge several queued
   * messages into a single user turn, so what comes back is not what went out
   * and matching them by text would wait forever. What is being waited for is an
   * answer, and an assistant message written after the message was accepted is
   * that answer.
   */
  const awaitingAnswerSinceRef = useRef<number | null>(null);
  const queueGraceTicksRef = useRef(0);

  const rememberAwaiting = useCallback(() => {
    awaitingAnswerSinceRef.current = Date.now();
  }, []);

  const resetQueueState = useCallback(() => {
    awaitingAnswerSinceRef.current = null;
    queueGraceTicksRef.current = 0;
    setQueuedCount(0);
  }, []);

  /**
   * Asked for as soon as the hook is alive, rather than when the first run
   * starts: the answer decides whether the input stays open while the assistant
   * works, and resolving it late means the box visibly closes and reopens on the
   * first message of every session. One request, shared with everything else
   * that asks about this assistant. Passing `messageQueue` skips it entirely.
   */
  const queueLookup = useAssistantInfo({
    assistantId,
    client: clientRef.current,
    baseUrl,
    credential: apiKey || 'session',
    enabled: messageQueue === undefined,
  });

  /**
   * Absent means no. An assistant that has not answered yet, or an API too old
   * to carry the field, leaves the input closed while it works — the same thing
   * it did before this existed. Opening it on a maybe would promise a queue the
   * conversation then refuses.
   */
  const queueEnabled =
    messageQueue ??
    (queueLookup.settled &&
      queueLookup.assistant?.messageQueueEnabled === true);

  // Resume chat state based on realtime status.
  // Called after loading chat history to detect in-progress conversations.
  const resumeFromRealtimeStatus = useCallback(
    async (targetChatUid: string) => {
      if (!clientRef.current) return;
      try {
        const realtime = await clientRef.current.getRealtimeHistory(assistantId, targetChatUid);
        logRef.current.log('[useDevicChat] resumeFromRealtimeStatus:', realtime.status);

        // Update messages with realtime data (may be fresher than static history)
        const queuedOnServer = (realtime.pendingUserMessages ?? []).map((m) => ({
          ...m,
          queued: true,
        }));
        const realtimeMessages = [
          ...(realtime.chatHistory ?? []),
          ...queuedOnServer,
        ];
        if (realtimeMessages.length) setMessages(realtimeMessages);
        mergeRecalledMemories(realtime.recalledMemories);
        mergeCompactions(realtime.compactions);
        setCompaction(realtime.compaction ?? null);
        setStatus(realtime.status);
        setPendingToolApprovals(realtime.pendingToolApprovals || []);
        setPendingMcpElicitations(realtime.pendingMcpElicitations || []);
        if (realtime.stopReason) setStopReason(realtime.stopReason);
        if (realtime.status === 'paused_for_resume') {
          setPausedUntil(realtime.pausedUntil ?? null);
          setPausedReason(realtime.pausedReason ?? null);
        } else {
          setPausedUntil(null);
          setPausedReason(null);
        }
        setQueuedCount(realtime.queuedMessages ?? 0);

        if (realtime.status === 'processing' || realtime.status === 'buffering') {
          // Chat is still processing — resume polling
          setIsLoading(true);
          setShouldPoll(true);
        } else if (realtime.status === 'waiting_for_tool_response') {
          // Chat is waiting for tool response — resume polling to trigger tool handling
          setIsLoading(true);
          setShouldPoll(true);
        } else if (realtime.status === 'waiting_for_user_action') {
          setIsLoading(false);
          setShouldPoll(false);
        } else if (realtime.status === 'handed_off') {
          // Chat has an active handoff
          setIsLoading(true);
          setHandedOff(true);
          const subThreadId = realtime.handedOffSubThreadId || null;
          logRef.current.log('[useDevicChat] Resuming handoff state:', { subThreadId });
          if (subThreadId) {
            setHandedOffSubThreadId(subThreadId);
          }
        } else if (realtime.status === 'paused_for_resume') {
          // The scheduler, not the browser, owns this continuation.
          setIsLoading(false);
          setShouldPoll(false);
          schedulePauseResumeWatch(realtime.pausedUntil);
        } else if ((realtime.queuedMessages ?? 0) > 0) {
          // The run settled, but the conversation still owes an answer to
          // something queued — reopened on a conversation whose follow-up run
          // has not started yet. Watch it until the queue is served.
          setIsLoading(true);
          setShouldPoll(true);
        } else if (
          realtime.status === 'completed' &&
          pendingAsyncSubagentIds(realtimeMessages).length > 0
        ) {
          // The parent turn is done, but async children still owe results.
          // Keep the SSE attached without presenting the parent as busy.
          setIsLoading(false);
          setShouldPoll(true);
        } else {
          // completed or error — just stop
          setIsLoading(false);
        }
      } catch (err) {
        // If realtime fetch fails (e.g. chat has no realtime entry), just stay idle
        logRef.current.warn('[useDevicChat] resumeFromRealtimeStatus failed:', err);
        setIsLoading(false);
      }
    },
    [assistantId, mergeRecalledMemories, mergeCompactions, schedulePauseResumeWatch]
  );

  // Load initial chat history if chatUid prop is provided
  // This runs once on mount (or when initialChatUid changes) to fetch existing conversation
  const initialChatLoadedRef = useRef(false);
  const previousInitialChatRef = useRef(initialChatUid);
  useEffect(() => {
    if (previousInitialChatRef.current !== initialChatUid) {
      previousInitialChatRef.current = initialChatUid;
      // The parent can echo the ID just emitted by onChatCreated. That adopts
      // the running voice chat; it does not select a different conversation.
      if (initialChatUid && initialChatUid === chatUidRef.current &&
        voiceRef.current.active && voiceRef.current.chatUid === initialChatUid) {
        initialChatLoadedRef.current = true;
        return;
      }
      initialChatLoadedRef.current = false;
      void voiceRef.current.stop();
    }
    if (initialChatUid && clientRef.current && !initialChatLoadedRef.current) {
      initialChatLoadedRef.current = true;

      const loadInitialChat = async () => {
        setIsLoading(true);
        setError(null);
        try {
          const history = await clientRef.current!.getChatHistory(
            assistantId,
            initialChatUid,
            { tenantId: resolvedTenantId }
          );
          if (previousInitialChatRef.current !== initialChatUid) return;
          setMessages(history.chatContent);
          setStopReason(history.stopReason ?? null);
          mergeRecalledMemories(history.recalledMemories);
          mergeCompactions(history.compactions);
          setPinnedMessages(history.pinnedMessages ?? []);
          setChatUid(initialChatUid);

          // Check realtime status to resume in-progress conversations
          await resumeFromRealtimeStatus(initialChatUid);
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          setError(error);
          onErrorRef.current?.(error);
          setIsLoading(false);
        }
      };

      loadInitialChat();
    }
  }, [initialChatUid, assistantId, resolvedTenantId, resumeFromRealtimeStatus]);

  // Model interface hook
  const {
    toolSchemas,
    handleToolCalls,
    resolvePendingToolCalls,
    extractPendingToolCalls,
  } = useModelInterface({
    tools: modelInterfaceTools,
    onToolExecute: onToolCall,
  });

  const voice = useDevicLiveVoice({
    client: clientRef.current, assistantId, chatUid, enabled: options.liveVoice?.enabled,
    context: { tenantId: resolvedTenantId, subtenantId: resolvedSubtenantId,
      metadata: { ...resolvedTenantMetadata, ...(Object.keys(resolvedSubtenantMetadata).length ? { subtenantMetadata: resolvedSubtenantMetadata } : {}) },
      tags: resolvedTags, tools: toolSchemas, enabledTools, disabledIntegrations },
    onChatCreated: uid => {
      if (chatUidRef.current !== uid) { chatUidRef.current = uid; setChatUid(uid); onChatCreatedRef.current?.(uid); }
      setShouldPoll(true);
    },
    onError: error => onErrorRef.current?.(error),
  });
  const observingVoice = voice.active && !!chatUid && voice.chatUid === chatUid;
  const observing = shouldPoll || observingVoice;
  const voiceRef = useRef(voice); voiceRef.current = voice;
  const wasVoiceActive = useRef(false);
  useEffect(() => {
    if (wasVoiceActive.current && !voice.active && status === 'completed' && !queuedCount) setShouldPoll(false);
    wasVoiceActive.current = voice.active;
  }, [voice.active, status, queuedCount]);
  const handledClientCalls = useRef(new Set<string>());
  const notifiedMessages = useRef(new Map<string, string>());
  useEffect(() => { handledClientCalls.current.clear(); notifiedMessages.current.clear(); }, [chatUid, assistantId]);

  // Pending widget calls awaiting user interaction
  const [pendingWidgetCalls, setPendingWidgetCalls] = useState<PendingWidgetCall[]>([]);
  const pendingWidgetCallsRef = useRef<PendingWidgetCall[]>([]);
  useEffect(() => {
    pendingWidgetCallsRef.current = pendingWidgetCalls;
  }, [pendingWidgetCalls]);
  const [pendingToolApprovals, setPendingToolApprovals] = useState<PendingToolApproval[]>([]);
  const [pendingMcpElicitations, setPendingMcpElicitations] = useState<PendingMcpElicitation[]>([]);

  // See CLIENT_TOOL_RECHECK_MS. Restarted by every update, so it only fires
  // when the stream has gone quiet on a call this client owes an answer to.
  const clientToolRecheckRef = useRef<{ timer?: ReturnType<typeof setTimeout>; attempt: number }>({ attempt: 0 });
  const pollingRef = useRef<{ refetch: () => Promise<void> } | null>(null);
  const armClientToolRecheck = (data: RealtimeChatHistory) => {
    const watch = clientToolRecheckRef.current;
    clearTimeout(watch.timer);
    watch.timer = undefined;
    const quietStreamMayHideIt =
      (streaming || observingVoice) &&
      data.status === 'processing' &&
      extractPendingToolCalls(data.chatHistory ?? []).length > 0;
    if (!quietStreamMayHideIt) {
      watch.attempt = 0;
      return;
    }
    const delay = Math.min(CLIENT_TOOL_RECHECK_MS * 2 ** watch.attempt, CLIENT_TOOL_RECHECK_MAX_MS);
    watch.timer = setTimeout(() => {
      watch.timer = undefined;
      watch.attempt += 1;
      logRef.current.log('[useDevicChat] stream quiet on a client tool call, reading the state');
      void pollingRef.current?.refetch();
    }, delay);
  };
  useEffect(() => {
    const watch = clientToolRecheckRef.current;
    return () => {
      clearTimeout(watch.timer);
      watch.timer = undefined;
      watch.attempt = 0;
    };
  }, [chatUid, assistantId]);

  // Polling hook - side effects go through the callbacks; the handle is kept
  // for the client tool recheck above.
  logRef.current.log('[useDevicChat] Render - shouldPoll:', shouldPoll, 'chatUid:', chatUid);
  pollingRef.current = usePolling(
    observing ? chatUid : null,
    async () => {
      logRef.current.log('[useDevicChat] fetchFn called, chatUid:', chatUid);
      if (!clientRef.current || !chatUid) {
        throw new Error(t('Cannot poll without client or chatUid'));
      }
      const result = await clientRef.current.getRealtimeHistory(assistantId, chatUid);
      logRef.current.log('[useDevicChat] getRealtimeHistory result:', result);
      return result;
    },
    {
      interval: pollingInterval,
      // Only when asked for: the poll is the default until the flag flips.
      streamFn: (streaming || observingVoice)
        ? (onSnapshot, signal, onActivity, onStall) => clientRef.current!.streamRealtimeHistory(assistantId, chatUid!, onSnapshot, signal, onActivity, onStall)
        : undefined,
      enabled: observing,
      stopStatuses: [
        'completed',
        'error',
        'handed_off',
        'paused_for_resume',
        'waiting_for_user_action',
        'limit_exceeded',
      ],
      onUpdate: async (data: RealtimeChatHistory) => {
        const pendingSubagentResults = pendingAsyncSubagentIds([
          ...(data.chatHistory ?? []),
          ...(data.pendingUserMessages ?? []),
        ]).length > 0;
        if (observingVoice) {
          setIsLoading(data.status === 'processing' || data.status === 'buffering');
          setHandedOff(data.status === 'handed_off');
          setHandedOffSubThreadId(data.status === 'handed_off' ? data.handedOffSubThreadId || null : null);
          if (data.status === 'error' || data.status === 'limit_exceeded') void voiceRef.current.stop();
        } else if (data.status === 'completed' && pendingSubagentResults) {
          // Async handoffs do not make the parent assistant busy. Observation
          // continues in the background until their synthetic results arrive.
          setIsLoading(false);
        } else if (data.status === 'processing' || data.status === 'buffering') {
          setIsLoading(true);
        } else if (data.status === 'paused_for_resume') {
          // The scheduler owns the continuation; the watch may stay attached
          // past the deadline (see holdOpen) without the chat looking busy.
          setIsLoading(false);
        }
        setStreamingMessage(data.status === 'processing' ? data.streamingMessage || null : null);
        logRef.current.log('[useDevicChat] onUpdate called, status:', data.status);

        // An assistant message written after something was queued from here is
        // the answer that was being waited for.
        const awaitingSince = awaitingAnswerSinceRef.current;
        if (
          awaitingSince !== null &&
          (data.queuedMessages ?? 0) === 0 &&
          (data.chatHistory ?? []).some(
            (m) => m.role === 'assistant' && (m.timestamp ?? 0) > awaitingSince
          )
        ) {
          awaitingAnswerSinceRef.current = null;
        }

        // Merge realtime data with optimistic messages.
        // When a server user message matches an optimistic one by text, adopt the
        // optimistic uid so React's key stays stable (avoids unmount/remount flicker).
        setMessages((prev) => {
          // A queue of uids per text rather than one: two identical messages are
          // two messages, and pairing both with the same optimistic copy would
          // drop one of them from the conversation.
          const optimisticUserByText = new Map<string, string[]>();
          prev
            .filter((m) => m.role === 'user' && m.uid.startsWith('temp-'))
            .forEach((m) => {
              const key = normalizeText(m.content?.message);
              const bucket = optimisticUserByText.get(key);
              if (bucket) bucket.push(m.uid);
              else optimisticUserByText.set(key, [m.uid]);
            });

          const adoptedTempUids = new Set<string>();
          const adopt = (m: ChatMessage): ChatMessage => {
            if (m.role !== 'user') return m;
            const tempUid = optimisticUserByText
              .get(normalizeText(m.content?.message))
              ?.shift();
            if (!tempUid) return m;
            adoptedTempUids.add(tempUid);
            // Keep the server uid around: recall anchors reference it.
            return { ...m, uid: tempUid, serverUid: m.uid };
          };

          // A realtime entry that expired (a pause longer than its TTL) can be
          // rewritten with an empty history when the run resumes. The
          // conversation did not lose its messages: keep what is on screen
          // until the full history arrives.
          if (
            !data.chatHistory?.length &&
            prev.some((m) => m.role === 'assistant')
          ) {
            return prev;
          }

          const merged = data.chatHistory.map(adopt);
          // Accepted, but not part of the conversation yet. Drawn between the
          // history and the optimistic ones, which is where they land once a
          // turn takes them. The copy is the server's, so it survives a reload —
          // where the API does not return them, this is empty and the optimistic
          // ones kept below stand in.
          const queued = (data.pendingUserMessages ?? []).map((m) => ({
            ...adopt(m),
            queued: true,
          }));

          // Which of this client's own queued bubbles to keep drawing.
          //
          // Matching them to the history by text does not work: a drain can
          // merge several queued messages into one user turn, and an optimistic
          // copy that never finds its pair would sit there marked as queued for
          // the rest of the conversation. The server's queue is the authority,
          // and these are kept only where it cannot speak for them:
          //   - too recently accepted for this poll to have seen them;
          //   - counted by `queuedMessages` but not itemised, which is what an
          //     API without `pendingUserMessages` reports.
          const optimisticQueued = prev.filter(
            (m) => m.queued && m.uid.startsWith('temp-')
          );
          const tooRecent = Date.now() - pollingInterval;
          const keptQueued = new Set(
            optimisticQueued
              .filter((m) => (m.queuedAt ?? 0) > tooRecent)
              .map((m) => m.uid)
          );
          let unitemised =
            (data.queuedMessages ?? queued.length) - queued.length - keptQueued.size;
          for (let i = optimisticQueued.length - 1; i >= 0 && unitemised > 0; i--) {
            if (keptQueued.has(optimisticQueued[i].uid)) continue;
            keptQueued.add(optimisticQueued[i].uid);
            unitemised -= 1;
          }

          const mergedUIDs = new Set(
            [...merged, ...queued].map((m) => m.uid)
          );
          const optimistic = prev.filter(
            (m) =>
              !mergedUIDs.has(m.uid) &&
              !adoptedTempUids.has(m.uid) &&
              (!m.queued || keptQueued.has(m.uid))
          );

          return [...merged, ...queued, ...optimistic];
        });
        setQueuedCount(data.queuedMessages ?? 0);
        // Surface recall events while the run is still processing, so the
        // "recalled memories" strip shows before the first response lands.
        mergeRecalledMemories(data.recalledMemories);
        // A compaction runs between two assistant messages: without this the
        // conversation looks stalled while it is being written.
        mergeCompactions(data.compactions);
        setCompaction(data.compaction ?? null);
        setStatus(data.status);
        setPendingToolApprovals(data.pendingToolApprovals || []);
        setPendingMcpElicitations(data.pendingMcpElicitations || []);
        if (data.stopReason) setStopReason(data.stopReason);
        if (data.status === 'paused_for_resume') {
          setPausedUntil(data.pausedUntil ?? null);
          setPausedReason(data.pausedReason ?? null);
        } else {
          setPausedUntil(null);
          setPausedReason(null);
        }

        // Notify about new messages
        const lastMessage = data.chatHistory[data.chatHistory.length - 1];
        const messageRevision = lastMessage ? JSON.stringify(lastMessage) : '';
        if (lastMessage && lastMessage.role === 'assistant' && notifiedMessages.current.get(lastMessage.uid) !== messageRevision) {
          notifiedMessages.current.set(lastMessage.uid, messageRevision);
          onMessageReceivedRef.current?.(lastMessage);
        }

        armClientToolRecheck(data);

        // Handle model interface - check for pending tool calls
        if (data.status === 'waiting_for_tool_response' || data.pendingToolCalls?.length) {
          await handlePendingToolCalls(data);
        }
      },
      holdOpen: (data) => {
        // The deadline passed and the scheduler has not picked the pause up
        // yet: keep watching for the run to start.
        if (data.status === 'paused_for_resume' && data.pausedUntil) {
          const overdue = Date.now() - data.pausedUntil;
          if (overdue >= 0 && overdue < PAUSE_RESUME_HOLD_MS) return true;
        }
        if (observingVoice && ['completed', 'waiting_for_tool_response', 'handed_off'].includes(data.status)) return true;
        const hasPendingSubagentResults = pendingAsyncSubagentIds([
          ...(data.chatHistory ?? []),
          ...(data.pendingUserMessages ?? []),
        ]).length > 0;
        if (data.status === 'completed' && hasPendingSubagentResults) {
          queueGraceTicksRef.current = 0;
          return true;
        }
        // Only `completed` is worth waiting on. An error, a usage limit or a
        // gate mean something else is going on, and holding the poll open would
        // just be watching a conversation that is not coming back.
        const owed =
          (data.queuedMessages ?? 0) > 0 ||
          awaitingAnswerSinceRef.current !== null;
        if (!owed || data.status !== 'completed') {
          queueGraceTicksRef.current = 0;
          return false;
        }
        queueGraceTicksRef.current += 1;
        if (queueGraceTicksRef.current <= QUEUE_HANDOVER_GRACE_TICKS) return true;
        // Nothing came back in time: stop pretending it will.
        logRef.current.warn(
          '[useDevicChat] queue handover window expired, stopping the watch'
        );
        awaitingAnswerSinceRef.current = null;
        return false;
      },
      onStop: (data) => {
        logRef.current.log('[useDevicChat] onStop called, status:', data?.status);
        setShouldPoll(false);
        queueGraceTicksRef.current = 0;

        if (data?.status === 'limit_exceeded') {
          // The message was blocked by a tenant/subtenant usage limit before
          // reaching the LLM. Surface the details so the UI can show a banner.
          setIsLoading(false);
          const details: TenantLimitExceeded = data.limitExceeded || {
            message: tRef.current('Usage limit reached.'),
          };
          setLimitExceeded(details);
          const err = new Error(
            details.message || tRef.current('Usage limit reached.')
          ) as Error & { errorType?: string; details?: TenantLimitExceeded };
          err.errorType = 'TENANT_LIMIT_EXCEEDED';
          err.details = details;
          setError(err);
          onErrorRef.current?.(err);
        } else if (data?.status === 'error') {
          setIsLoading(false);
          const err = new Error(t('Chat processing failed'));
          setError(err);
          onErrorRef.current?.(err);
        } else if (data?.status === 'completed') {
          setIsLoading(false);
        } else if (data?.status === 'handed_off') {
          // Subagent is working — keep isLoading true so the UI stays in loading state.
          // Set handoff state directly from the realtime status.
          setHandedOff(true);

          const subThreadId = data.handedOffSubThreadId || null;
          logRef.current.log('[useDevicChat] Handoff state set:', { handedOff: true, subThreadId });
          if (subThreadId) {
            setHandedOffSubThreadId(subThreadId);
          }
        } else if (data?.status === 'paused_for_resume') {
          setIsLoading(false);
          schedulePauseResumeWatch(data.pausedUntil);
        } else if (data?.status === 'waiting_for_user_action') {
          setIsLoading(false);
        }
        // MIT waits are not terminal: onUpdate may already have submitted the
        // response. Stopping here would overwrite that continuation. Widgets
        // explicitly pause observation while waiting for user input.
      },
      onError: (err) => {
        logRef.current.error('[useDevicChat] onError called:', err);
        setError(err);
        setIsLoading(false);
        setShouldPoll(false);
        onErrorRef.current?.(err);
      },
      debug,
    }
  );

  useEffect(() => {
    return () => {
      if (pauseResumeTimerRef.current) {
        clearTimeout(pauseResumeTimerRef.current);
        pauseResumeTimerRef.current = null;
      }
    };
  }, [assistantId, chatUid]);

  // Handle pending tool calls from model interface
  const handlePendingToolCalls = useCallback(
    async (data: RealtimeChatHistory) => {
      if (!clientRef.current || !chatUid) return;

      // Get pending tool calls, including calls to tools no longer loaded here,
      // which are answered as unavailable rather than left to block the chat
      const pendingCalls = resolvePendingToolCalls(data)
        .filter(call => !handledClientCalls.current.has(call.id));

      if (pendingCalls.length === 0) return;
      // Reserve before awaiting callbacks: repeated snapshots must not execute
      // side effects twice. An ambiguous tool-response failure is not replayed.
      pendingCalls.forEach(call => handledClientCalls.current.add(call.id));

      try {
        // Execute client-side tools (partitioned into immediate responses and widget-driven)
        const { responses, widgetCalls, toolSchemas: schemas } =
          await handleToolCalls(pendingCalls);

        // Queue widget-driven tool calls for user interaction
        if (widgetCalls.length > 0) {
          const existingIds = new Set(pendingWidgetCallsRef.current.map((c) => c.toolCall.id));
          const deduped = widgetCalls.filter((c) => !existingIds.has(c.toolCall.id));
          const next = [...pendingWidgetCallsRef.current, ...deduped];
          pendingWidgetCallsRef.current = next;
          setPendingWidgetCalls(next);
          // Stop polling while we wait for the user to submit the widget response.
          // The widget submission will re-trigger polling via submitWidgetResponse.
          setShouldPoll(false);
          setIsLoading(false);
        }

        if (responses.length > 0) {
          // Send tool responses back to the API, restating the tools so the
          // continuation keeps them on offer
          await clientRef.current.sendToolResponses(
            assistantId,
            chatUid,
            responses,
            schemas
          );

          // Only resume polling if no widgets are blocking
          if (widgetCalls.length === 0) {
            setShouldPoll(true);
            setIsLoading(true);
          }
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        setError(error);
        setShouldPoll(false);
        setIsLoading(false);
        onErrorRef.current?.(error);
      }
    },
    [chatUid, assistantId, handleToolCalls, resolvePendingToolCalls]
  );

  // Send a message
  const sendMessage = useCallback(
    async (
      message: string,
      sendOptions?: {
        files?: DevicUploadFile[];
        metadata?: Record<string, any>;
        transcriptId?: string;
        tags?: string[];
        disabledIntegrations?: string[];
      }
    ): Promise<SendMessageResult> => {
      if (!clientRef.current) {
        const err = new Error(
          'API client not configured. Please provide an API key.'
        );
        setError(err);
        onErrorRef.current?.(err);
        return { rejected: true, reason: 'error', message: err.message, restoredText: message };
      }

      // Whether something was already running when this was written. If it was,
      // this send must not restate it: turning the indicator on and off around a
      // message that merely joined a queue would report on a run it has nothing
      // to do with — and a refusal would then stop an indicator for a run that
      // is still perfectly alive.
      const wasBusy = isLoadingRef.current;

      if (!wasBusy) {
        setIsLoading(true);
        setStatus('processing');
      }
      setError(null);
      setLimitExceeded(null);

      // Add user message optimistically (show file names before upload)
      const userMessage: ChatMessage = {
        uid: `temp-${Date.now()}-${optimisticSeqRef.current++}`,
        role: 'user',
        content: {
          message,
          files: sendOptions?.files?.map((f) => {
            const { name, type } = describeUpload(f);
            return { name, url: '', type: type.split('/')[0] || 'other' };
          }),
        },
        timestamp: Date.now(),
        ...(sendOptions?.transcriptId && {
          transcriptId: sendOptions.transcriptId,
        }),
      };

      setMessages((prev) => [...prev, userMessage]);
      onMessageSent?.(userMessage);

      try {
        // Upload files if provided
        let uploadedFiles: ChatFile[] | undefined;
        if (sendOptions?.files && sendOptions.files.length > 0) {
          logRef.current.log('[useDevicChat] Uploading files...');
          if (onFileUpload) {
            // Use custom upload handler
            uploadedFiles = await onFileUpload(sendOptions.files);
          } else {
            // Default: upload via Devic API
            const uploadResults = await Promise.all(
              sendOptions.files.map((file) => clientRef.current!.uploadFile(file))
            );
            uploadedFiles = uploadResults.map((r) => ({
              name: r.name,
              downloadUrl: r.downloadUrl,
              fileType: r.fileType as ChatFile['fileType'],
            }));
          }
          logRef.current.log('[useDevicChat] Files uploaded:', uploadedFiles);

          // Update optimistic message with download URLs
          setMessages((prev) =>
            prev.map((m) =>
              m.uid === userMessage.uid
                ? {
                    ...m,
                    content: {
                      ...m.content,
                      files: uploadedFiles!.map((f) => ({
                        name: f.name,
                        url: f.downloadUrl || '',
                        type: f.fileType || 'other',
                      })),
                    },
                  }
                : m
            )
          );
        }

        // Build request DTO
        const hasSubtenantMetadata =
          resolvedSubtenantMetadata &&
          Object.keys(resolvedSubtenantMetadata).length > 0;
        const dto = {
          message,
          chatUid: chatUid || undefined,
          files: uploadedFiles,
          metadata: {
            ...resolvedTenantMetadata,
            ...(hasSubtenantMetadata && {
              subtenantMetadata: resolvedSubtenantMetadata,
            }),
            ...sendOptions?.metadata,
          },
          tenantId: resolvedTenantId,
          ...(resolvedSubtenantId && { subtenantId: resolvedSubtenantId }),
          // Conversation tags: provider + hook + per-message, deduped
          ...(() => {
            const merged = Array.from(
              new Set([...resolvedTags, ...(sendOptions?.tags ?? [])])
            );
            return merged.length > 0 ? { tags: merged } : {};
          })(),
          enabledTools,
          // The end user's own apps that sit this message out. Sent only when
          // some are switched off: an older API ignores the field, and there is
          // no reason to put an empty array in every request.
          ...(() => {
            const off = sendOptions?.disabledIntegrations ?? disabledIntegrations;
            return off?.length ? { disabledIntegrations: off } : {};
          })(),
          // Include model interface tools if any
          ...(toolSchemas.length > 0 && { tools: toolSchemas }),
          // Link to the speech-to-text transcript that seeded this message, if any
          ...(sendOptions?.transcriptId && { transcriptId: sendOptions.transcriptId }),
        };

        // Send message in async mode
        logRef.current.log('[useDevicChat] Sending message async...');
        const response = await clientRef.current.sendMessageAsync(assistantId, dto);
        logRef.current.log('[useDevicChat] sendMessageAsync response:', response);

        // Update chat UID if this is a new chat
        if (response.chatUid && response.chatUid !== chatUid) {
          logRef.current.log('[useDevicChat] Setting chatUid:', response.chatUid);
          setChatUid(response.chatUid);
          onChatCreatedRef.current?.(response.chatUid);
        }

        // Start polling for results
        logRef.current.log('[useDevicChat] Setting shouldPoll to true');
        setShouldPoll(true);

        if (response.queued) {
          // Accepted, but not on its way to the model yet. Draw it as such, and
          // remember it: the poll has to keep running until it comes back inside
          // the conversation, however long the run in flight takes.
          rememberAwaiting();
          const queuedAt = Date.now();
          setMessages((prev) =>
            prev.map((m) =>
              m.uid === userMessage.uid ? { ...m, queued: true, queuedAt } : m
            )
          );
          setQueuedCount(response.queuePosition || 1);
          return {
            queued: true,
            queuePosition: response.queuePosition || 1,
            willProcess: response.willProcess || 'next_turn',
          };
        }

        return { queued: false };
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));

        // Nothing was accepted either way, so the bubble goes.
        setMessages((prev) => prev.filter((m) => m.uid !== userMessage.uid));

        // The conversation turning a message down is not the conversation
        // breaking. Two shapes of the same 409: an assistant that does not queue
        // says so by name, and a full queue comes back as a plain conflict.
        const refusal =
          err instanceof DevicApiError
            ? err.errorType === 'CHAT_BUSY'
              ? 'chat_busy'
              : err.statusCode === 409
                ? 'queue_full'
                : null
            : null;

        if (refusal) {
          logRef.current.log('[useDevicChat] send refused:', refusal, error.message);
          // Deliberately leaves `isLoading`, `status` and `error` alone: the run
          // this message was written into is still going, and reporting the
          // refusal by stopping its indicator — or by painting the conversation
          // as failed — would be a lie about the run, not about the send.
          if (!wasBusy) {
            setIsLoading(false);
            setStatus('idle');
          }
          return {
            rejected: true,
            reason: refusal,
            message: error.message,
            restoredText: message,
          };
        }

        // A synchronous usage-limit block surfaces as HTTP 429 /
        // TENANT_LIMIT_EXCEEDED (sync send path). Async sends surface it via the
        // realtime `limit_exceeded` status instead — both are handled.
        if (
          err instanceof DevicApiError &&
          (err.statusCode === 429 || err.errorType === 'TENANT_LIMIT_EXCEEDED')
        ) {
          const details: TenantLimitExceeded =
            (err.details as TenantLimitExceeded) || { message: err.message };
          if (!details.message) details.message = err.message;
          setLimitExceeded(details);
        }

        setError(error);
        // Same reasoning as the refusal above: a send that failed while a run
        // was already going says nothing about that run, which the poll is still
        // watching. The error is reported either way.
        if (!wasBusy) {
          setIsLoading(false);
          setStatus('error');
        }
        onErrorRef.current?.(error);

        return {
          rejected: true,
          reason: 'error',
          message: error.message,
          restoredText: message,
        };
      }
    },
    [
      chatUid,
      assistantId,
      enabledTools,
      // Without this, the callback keeps the list from the render that created
      // it: switching an app off would not take effect until something else
      // happened to rebuild it.
      disabledIntegrations,
      resolvedTenantId,
      resolvedTenantMetadata,
      resolvedSubtenantId,
      resolvedSubtenantMetadata,
      resolvedTags,
      toolSchemas,
      onMessageSent,
      onFileUpload,
      rememberAwaiting,
    ]
  );

  // Clear chat
  const clearChat = useCallback(() => {
    void voiceRef.current.stop();
    setShouldPoll(false);
    setHandedOff(false);
    setHandedOffSubThreadId(null);
    if (handoffPollRef.current) {
      clearInterval(handoffPollRef.current);
      handoffPollRef.current = null;
    }
    setMessages([]);
    setChatUid(null);
    setIsLoading(false);
    setStatus('idle');
    setStopReason(null);
    setPausedUntil(null);
    setPausedReason(null);
    setIsResumingPause(false);
    setResumePauseError(null);
    setError(null);
    setLimitExceeded(null);
    setRecalledMemories([]);
    setCompactions([]);
    setCompaction(null);
    setPinnedMessages([]);
    resetQueueState();
    pendingWidgetCallsRef.current = [];
    setPendingWidgetCalls([]);
    setPendingToolApprovals([]);
    setPendingMcpElicitations([]);
  }, [resetQueueState]);

  // Load existing chat
  const loadChat = useCallback(
    async (loadChatUid: string) => {
      await voiceRef.current.stop();
      if (!clientRef.current) {
        const err = new Error(t('API client not configured'));
        setError(err);
        onErrorRef.current?.(err);
        return;
      }

      // Reset any active polling/handoff state from previous conversation
      setShouldPoll(false);
      setHandedOff(false);
      setHandedOffSubThreadId(null);
      pendingWidgetCallsRef.current = [];
    setPendingWidgetCalls([]);
      if (handoffPollRef.current) {
        clearInterval(handoffPollRef.current);
        handoffPollRef.current = null;
      }

      setIsLoading(true);
      setError(null);
      setStopReason(null);
      setPausedUntil(null);
      setPausedReason(null);
      setIsResumingPause(false);
      setResumePauseError(null);
      setRecalledMemories([]);
      setCompactions([]);
      setCompaction(null);
      setPinnedMessages([]);
      // The queue belongs to the conversation being left behind.
      resetQueueState();

      try {
        const history = await clientRef.current.getChatHistory(
          assistantId,
          loadChatUid,
          { tenantId: resolvedTenantId }
        );

        setMessages(history.chatContent);
        setStopReason(history.stopReason ?? null);
        mergeRecalledMemories(history.recalledMemories);
        mergeCompactions(history.compactions);
        setPinnedMessages(history.pinnedMessages ?? []);
        setChatUid(loadChatUid);

        // A cascade-cancelled run has durable async handoff acknowledgements in
        // its history but none of those children may deliver a result. Do not
        // reopen a follow stream for them after selecting/reloading the chat.
        if (history.cancelledAt) {
          setIsLoading(false);
          setStatus('idle');
        } else {
          // Check realtime status to resume in-progress conversations
          await resumeFromRealtimeStatus(loadChatUid);
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        setError(error);
        onErrorRef.current?.(error);
        setIsLoading(false);
      }
    },
    [
      assistantId,
      resolvedTenantId,
      resumeFromRealtimeStatus,
      mergeRecalledMemories,
      mergeCompactions,
      resetQueueState,
    ]
  );

  // Handoff polling: while handedOff is true, poll the realtime endpoint every
  // 5s (or the configured cadence) to detect when the parent thread is no
  // longer in handed_off state.
  useEffect(() => {
    if (observingVoice || !handedOff || !chatUid || !clientRef.current) return;

    const pollHandoff = async () => {
      try {
        const realtime = await clientRef.current!.getRealtimeHistory(assistantId, chatUid!);
        logRef.current.log('[useDevicChat] Handoff poll - realtime status:', realtime.status);
        if (realtime.status !== 'handed_off') {
          // Handoff completed — clear handoff state and resume main polling
          if (handoffPollRef.current) {
            clearInterval(handoffPollRef.current);
            handoffPollRef.current = null;
          }
          setHandedOff(false);
          setHandedOffSubThreadId(null);
          // Resume main polling to pick up the parent thread's continuation
          setShouldPoll(true);
        }
      } catch {}
    };

    handoffPollRef.current = setInterval(pollHandoff, handoffPollingInterval);
    return () => {
      if (handoffPollRef.current) {
        clearInterval(handoffPollRef.current);
        handoffPollRef.current = null;
      }
    };
  }, [handedOff, chatUid, assistantId, handoffPollingInterval, observingVoice]);

  // Called by HandoffSubagentWidget when the subthread reaches a terminal state
  const onHandoffCompleted = useCallback(() => {
    logRef.current.log('[useDevicChat] onHandoffCompleted called');
    // Clear the handoff polling
    if (handoffPollRef.current) {
      clearInterval(handoffPollRef.current);
      handoffPollRef.current = null;
    }
    // Clear handoff state and resume main polling
    setHandedOff(false);
    setHandedOffSubThreadId(null);
    setShouldPoll(true);
  }, []);

  // Submit a response for a pending widget tool call
  const submitWidgetResponse = useCallback(
    async (toolCallId: string, response: any) => {
      const uid = chatUidRef.current;
      if (!clientRef.current || !uid) return;

      // Check pending widgets via ref (state updates are async)
      const current = pendingWidgetCallsRef.current;
      const found = current.some((c) => c.toolCall.id === toolCallId);
      if (!found) return;

      // Remove the widget call from pending list
      const remaining = current.filter((c) => c.toolCall.id !== toolCallId);
      pendingWidgetCallsRef.current = remaining;
      setPendingWidgetCalls(remaining);

      try {
        logRef.current.log('[useDevicChat] sending widget tool response', toolCallId);
        await clientRef.current.sendToolResponses(
          assistantId,
          uid,
          [{ tool_call_id: toolCallId, content: response, role: 'tool' }],
          toolSchemas
        );
        // Resume polling only if no more widget calls are blocking
        if (remaining.length === 0) {
          setShouldPoll(true);
          setIsLoading(true);
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        logRef.current.error('[useDevicChat] submitWidgetResponse failed', error);
        setError(error);
        onErrorRef.current?.(error);
      }
    },
    [assistantId, toolSchemas]
  );

  // Cancel a pending widget tool call (sends an error response to the model)
  const cancelWidgetCall = useCallback(
    async (toolCallId: string, reason?: string) => {
      await submitWidgetResponse(toolCallId, {
        error: reason || 'User cancelled the tool call',
      });
    },
    [submitWidgetResponse]
  );

  const resolveToolApprovals = useCallback(
    async (decisions: { toolCallId: string; approved: boolean }[]) => {
      const uid = chatUidRef.current;
      if (!clientRef.current || !uid || !decisions.length) return;
      try {
        await clientRef.current.resolveToolApprovals(assistantId, uid, decisions);
        setPendingToolApprovals([]);
        setStatus('processing');
        setIsLoading(true);
        setShouldPoll(true);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        setError(error);
        onErrorRef.current?.(error);
        throw error;
      }
    },
    [assistantId],
  );

  const resolveMcpElicitations = useCallback(
    async (decisions: McpElicitationDecision[]) => {
      const uid = chatUidRef.current;
      if (!clientRef.current || !uid || !decisions.length) return;
      try {
        await clientRef.current.resolveMcpElicitations(assistantId, uid, decisions);
        setPendingMcpElicitations([]);
        setStatus('processing');
        setIsLoading(true);
        setShouldPoll(true);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        setError(error);
        onErrorRef.current?.(error);
        throw error;
      }
    },
    [assistantId],
  );

  // --- Pinned messages ------------------------------------------------------

  // Read by the pin calls, which need the role of the message being pinned and
  // must not be rebuilt on every poll.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const pinnedMessagesRef = useRef(pinnedMessages);
  pinnedMessagesRef.current = pinnedMessages;
  // Only the answer to the latest pin call is applied: two quick clicks answered
  // out of order would otherwise leave the first one's list on screen.
  const pinCallSeqRef = useRef(0);

  const changePin = useCallback(
    async (messageUid: string, pin: boolean) => {
      const uid = chatUidRef.current;
      if (!clientRef.current || !uid) {
        throw new Error(t('Cannot pin a message before the conversation exists'));
      }
      const previous = pinnedMessagesRef.current;
      if (pin) {
        if (previous.some((p) => p.messageUid === messageUid)) return;
        const message = messagesRef.current.find(
          (m) => (m.serverUid ?? m.uid) === messageUid
        );
        const role = message?.role === 'user' ? 'user' : 'assistant';
        setPinnedMessages([...previous, { messageUid, role, pinnedAt: Date.now() }]);
      } else {
        setPinnedMessages(previous.filter((p) => p.messageUid !== messageUid));
      }

      const seq = ++pinCallSeqRef.current;
      try {
        const result = pin
          ? await clientRef.current.pinMessage(assistantId, uid, messageUid)
          : await clientRef.current.unpinMessage(assistantId, uid, messageUid);
        if (seq !== pinCallSeqRef.current || chatUidRef.current !== uid) return;
        setPinnedMessages(stripPinnedMessages(result.pinnedMessages));
      } catch (err) {
        if (chatUidRef.current === uid && seq === pinCallSeqRef.current) {
          setPinnedMessages(previous);
          // `previous` may itself hold an optimistic change an earlier call
          // never confirmed; what the server has is the only sure answer.
          clientRef.current
            ?.getPinnedMessages(assistantId, uid)
            .then((current) => {
              if (seq === pinCallSeqRef.current && chatUidRef.current === uid) {
                setPinnedMessages(stripPinnedMessages(current.pinnedMessages));
              }
            })
            .catch(() => {});
        }
        const error = err instanceof Error ? err : new Error(String(err));
        setError(error);
        onErrorRef.current?.(error);
        throw error;
      }
    },
    [assistantId]
  );

  const pinMessage = useCallback(
    (messageUid: string) => changePin(messageUid, true),
    [changePin]
  );
  const unpinMessage = useCallback(
    (messageUid: string) => changePin(messageUid, false),
    [changePin]
  );

  const resumeNow = useCallback(async (): Promise<ResumePausedChatResponse> => {
    const uid = chatUidRef.current;
    if (!clientRef.current || !uid) {
      const unavailable = new Error(tRef.current('No paused conversation to resume'));
      setResumePauseError(unavailable);
      throw unavailable;
    }

    setIsResumingPause(true);
    setResumePauseError(null);
    try {
      const response = await clientRef.current.resumePausedChat(
        assistantId,
        uid,
      );
      if (pauseResumeTimerRef.current) {
        clearTimeout(pauseResumeTimerRef.current);
        pauseResumeTimerRef.current = null;
      }
      setPausedUntil(null);
      setPausedReason(null);
      setStatus('processing');
      setIsLoading(true);
      setShouldPoll(true);
      return response;
    } catch (err) {
      const resumeError = err instanceof Error ? err : new Error(String(err));
      setResumePauseError(resumeError);
      setError(resumeError);
      setIsLoading(false);
      setStatus('paused_for_resume');
      setShouldPoll(false);
      schedulePauseResumeWatch(pausedUntil ?? undefined);
      onErrorRef.current?.(resumeError);
      throw resumeError;
    } finally {
      setIsResumingPause(false);
    }
  }, [assistantId, pausedUntil, schedulePauseResumeWatch]);

  // Stop one response or the whole logical run. The hook keeps `turn` as its
  // default for API compatibility; ChatDrawer's primary button explicitly
  // chooses `conversation`.
  const stopChat = useCallback(async (
    scope: StopScope = 'turn',
  ): Promise<StopResult> => {
    const uid = chatUidRef.current;
    logRef.current.log('[useDevicChat] stopChat called, chatUid:', uid, 'scope:', scope);
    let discarded: ChatMessage[] = [];
    let response: import('../api/types').StopChatResponse | undefined;
    if (clientRef.current && uid) {
      try {
        response = await clientRef.current.stopChat(assistantId, uid, scope);
        discarded = response?.discardedMessages ?? [];
        logRef.current.log('[useDevicChat] stopChat API call succeeded');
      } catch (err) {
        logRef.current.warn('[useDevicChat] stopChat API call failed:', err);
      }
    }

    // Stopping throws away whatever was queued behind the run — answering it
    // would be the opposite of what was just asked for. The bubbles go with it,
    // and the text is handed back so it can return to the box instead of
    // disappearing. An API that does not report what it discarded leaves the
    // bubbles alone, and the next poll has the last word.
    if (discarded.length) {
      setMessages((prev) => prev.filter((m) => !m.queued));
    }
    resetQueueState();

    const childrenStillRunning =
      scope === 'turn' && pendingAsyncSubagentIds(messages).length > 0;
    setShouldPoll(childrenStillRunning);
    setIsLoading(false);
    setStatus('idle');
    if (scope === 'conversation') {
      setHandedOff(false);
      setHandedOffSubThreadId(null);
      setPausedUntil(null);
      setPausedReason(null);
      setIsResumingPause(false);
      setResumePauseError(null);
    }

    const restoredText = discarded
      .map((m) => m.content?.message)
      .filter(Boolean)
      .join('\n');

    return {
      discarded: discarded.length,
      scope,
      outcome: response?.outcome,
      cancelledSubagentIds: response?.cancelledSubagentIds,
      suppressedSubagentResultIds: response?.suppressedSubagentResultIds,
      ...(restoredText ? { restoredText } : {}),
    };
  }, [assistantId, messages, resetQueueState]);

  // Marked so the list can tell it apart: it is not stored yet, so nothing —
  // a pin, feedback — can point at it.
  const liveStreamingMessage = useMemo(
    () => (streamingMessage ? { ...streamingMessage, streaming: true } : null),
    [streamingMessage]
  );

  return {
    voice,
    messages: liveStreamingMessage && isLoading ? [...messages, liveStreamingMessage] : messages,
    chatUid,
    isLoading,
    status,
    stopReason,
    pausedUntil,
    pausedReason,
    isResumingPause,
    resumePauseError,
    error,
    limitExceeded,
    recalledMemories,
    compactions,
    compaction,
    pinnedMessages,
    pinMessage,
    unpinMessage,
    handedOff,
    handedOffSubThreadId,
    queuedCount,
    queueEnabled,
    sendMessage,
    clearChat,
    loadChat,
    onHandoffCompleted,
    stopChat,
    resumeNow,
    pendingWidgetCalls,
    submitWidgetResponse,
    cancelWidgetCall,
    pendingToolApprovals,
    resolveToolApprovals,
    pendingMcpElicitations,
    resolveMcpElicitations,
  };
}
