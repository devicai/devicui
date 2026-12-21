import { consumeChatStream } from '../utils/consumeChatStream';
import { appendUpload, isNativeFile } from '../utils/uploadFile';
import type { CreateLiveSessionRequest, LiveVoiceSession, LiveVoiceSessionStatus, LiveVoiceRecording, LiveVoiceUsage } from './liveVoice.types';
import type {
  ProcessMessageDto,
  ChatMessage,
  AsyncResponse,
  RealtimeChatHistory,
  ChatHistory,
  AssistantSpecialization,
  ApiError,
  ToolCallResponse,
  ConversationSummary,
  ListConversationsResponse,
  FeedbackSubmission,
  FeedbackEntry,
  AgentThreadDto,
  AgentDto,
  WhisperTranscriptionResponse,
  TenantUsage,
  TenantUsageHistoryRow,
  TenantUsageHistoryQuery,
  CoreMemoryList,
  CoreMemoryEntry,
  Integration,
  TenantMcpAuthInput,
  TenantMcpConnectResult,
  TenantMcpListing,
  IntegrationAuthScheme,
  IntegrationSetupRequired,
  ModelInterfaceToolSchema,
  StopChatResponse,
  PinnedMessagesResponse,
  ResumePausedChatResponse,
  StopScope,
  DevicUploadFile,
  NativeFileDescriptor,
} from "./types";

/**
 * A tenant session, as the integrator's backend hands it over.
 *
 * A bare string is accepted too — the expiry is then read out of the token
 * itself, so the simplest possible source still gets proactive renewal.
 */
export interface TenantSessionToken {
  token: string;
  /** Epoch milliseconds. */
  expiresAt?: number;
  /** Seconds from now. Used when `expiresAt` is absent. */
  expiresIn?: number;
}

export interface DevicApiClientConfig {
  /**
   * The public API key. Optional when `getTenantSession` is supplied — a page
   * using tenant sessions has no reason to carry one.
   */
  apiKey?: string;
  baseUrl: string;
  /**
   * Where the tenant session comes from.
   *
   * Supplying this changes what the tenant IS: with an API key alone the tenant
   * is whatever the page says it is, and the page can say anything. With a
   * session it is what your server signed.
   *
   * A function rather than a value because it is called again on its own —
   * before the token expires and after the API rejects one. It does not have to
   * reach your backend: reading a cookie your login already set is a perfectly
   * good answer, and then the whole thing is `async () => readCookie(…)`.
   *
   * It is called with `force: true` when the API has just rejected the token in
   * hand, meaning a cached answer is known to be dead. Your own function can
   * ignore the argument — `DevicProvider` uses it to share one session across
   * every component without ever serving a refused token back.
   */
  getTenantSession?: (force?: boolean) => Promise<string | TenantSessionToken>;
  /**
   * Called when the session is dead and cannot be replaced — the API rejected
   * it and `getTenantSession` handed back the same expired token.
   *
   * Matters most when the session comes from a cookie with no way to renew it:
   * without this the widget simply stops answering, at the exact moment the
   * user's own login has also expired. Refresh the page, send them to log in,
   * or say something — but say it.
   */
  onSessionExpired?: () => void;
  /**
   * The `fetch` every request goes through. Defaults to the global one, read
   * at call time.
   *
   * In React Native the global `fetch` has no readable `body`, so with
   * `streaming` on the conversation is still followed by polling. Pass
   * `fetch` from `expo/fetch`, which does stream, to follow it over
   * server-sent events instead.
   */
  fetch?: typeof fetch;
}

/** Renew this long before expiry, so a request never leaves with a dead token. */
const RENEWAL_MARGIN_MS = 60_000;

/**
 * The expiry inside a JWT, in epoch milliseconds.
 *
 * Read rather than required, so the session source can return just the string.
 * Any failure means "no idea", and the token is then renewed only when the API
 * rejects it — correct, just less graceful.
 */
function expiryOf(token: string): number | undefined {
  try {
    const payload = token.split(".")[1];
    if (!payload) return undefined;
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const exp = JSON.parse(json)?.exp;
    return typeof exp === "number" ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Devic API client using native fetch
 */
export class DevicApiClient {
  private config: DevicApiClientConfig;
  private session?: { token: string; expiresAt?: number };
  /** In flight renewal, shared so a burst of calls fetches one token. */
  private renewing?: Promise<string>;
  /** So a page full of widgets reports one expiry, not one per widget. */
  private expiryReported = false;

  constructor(config: DevicApiClientConfig) {
    this.config = config;
  }

  /**
   * Called unbound on purpose: a browser's `window.fetch` throws "Illegal
   * invocation" when called as a method of anything but `window`.
   */
  private fetch(input: string, init?: RequestInit): Promise<Response> {
    const impl = this.config.fetch ?? globalThis.fetch;
    return impl(input, init);
  }

  /**
   * Update client configuration
   */
  setConfig(config: Partial<DevicApiClientConfig>): void {
    const previous = this.config;
    this.config = { ...this.config, ...config };
    // A new session source speaks for a different end user; keeping the old
    // token would show them the previous one's conversations.
    if (
      config.getTenantSession &&
      config.getTenantSession !== previous.getTenantSession
    ) {
      this.session = undefined;
      this.expiryReported = false;
    }
  }

  /** The credential for the next request, renewed if it is about to expire. */
  private async authorization(force = false): Promise<string> {
    if (!this.config.getTenantSession) return this.config.apiKey ?? "";

    const current = this.session;
    const stillGood =
      current &&
      (current.expiresAt === undefined ||
        current.expiresAt - Date.now() > RENEWAL_MARGIN_MS);
    if (stillGood && !force) return current.token;

    return this.renew(force);
  }

  private renew(force = false): Promise<string> {
    if (!this.renewing) {
      this.renewing = Promise.resolve(this.config.getTenantSession!(force))
        .then((result) => {
          const token = typeof result === "string" ? result : result.token;
          const declared =
            typeof result === "string"
              ? undefined
              : (result.expiresAt ??
                (result.expiresIn
                  ? Date.now() + result.expiresIn * 1000
                  : undefined));
          this.session = { token, expiresAt: declared ?? expiryOf(token) };
          return token;
        })
        .finally(() => {
          this.renewing = undefined;
        });
    }
    return this.renewing;
  }

  /**
   * Whether a rejected request is worth retrying, having got a live session.
   *
   * Takes the token the request actually went out with, not the current one:
   * with several requests in flight another may already have replaced it, and
   * comparing against the current one would read that success as a failure.
   *
   * False means the session is dead and cannot be replaced — a cookie set at
   * login, now expired, with nowhere to renew it from. That is worth telling
   * the host application about, once.
   */
  private async recoverSession(rejected: string): Promise<boolean> {
    if (this.session && this.session.token !== rejected) {
      this.expiryReported = false;
      return true;
    }

    let fresh: string | undefined;
    try {
      // Forced: whatever is cached upstream is the token that was just
      // refused, so asking for it again would only confirm the refusal.
      fresh = await this.renew(true);
    } catch {
      fresh = undefined;
    }
    if (fresh && fresh !== rejected) {
      this.expiryReported = false;
      return true;
    }

    if (!this.expiryReported) {
      this.expiryReported = true;
      this.config.onSessionExpired?.();
    }
    return false;
  }

  /**
   * Make an authenticated request to the API
   */
  private async request<T>(
    endpoint: string,
    options: RequestInit = {},
    isRetry = false,
    binary = false,
  ): Promise<T> {
    const url = `${this.config.baseUrl}${endpoint}`;
    const credential = await this.authorization();

    const headers: HeadersInit = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${credential}`,
      "devic-api-source": "ui",
      ...options.headers,
    };

    const response = await this.fetch(url, {
      ...options,
      headers,
    });

    // A session can die between being checked and being used — a clock adrift,
    // a tab asleep for an hour, the key revoked. One retry with a fresh token
    // turns that into a pause instead of a broken conversation.
    if (response.status === 401 && this.config.getTenantSession && !isRetry) {
      if (await this.recoverSession(credential)) {
        return this.request<T>(endpoint, options, true, binary);
      }
    }

    if (!response.ok) {
      let errorData: ApiError;
      try {
        errorData = await response.json();
      } catch {
        errorData = {
          statusCode: response.status,
          message: response.statusText,
        };
      }
      // Not every refusal carries its own status in the body. A 409 raised with
      // an object (`{ error: 'CHAT_BUSY', ... }`) is returned verbatim, so
      // reading the code off the body alone leaves it undefined and every
      // `statusCode === 409` branch silently misses it.
      if (typeof errorData?.statusCode !== "number") {
        errorData = { ...errorData, statusCode: response.status };
      }
      throw new DevicApiError(errorData);
    }

    if (binary) return await response.blob() as T;
    if (response.status === 204) return undefined as T;
    // Handle responses that may have a wrapper structure
    const data = await response.json();

    // If the response has a data property, extract it (common wrapper pattern)
    if (data && typeof data === "object" && "data" in data) {
      return data.data as T;
    }

    return data as T;
  }

  private async liveRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    try { return await this.request<T>(path, { ...options, signal: controller.signal }); }
    finally { clearTimeout(timeout); }
  }

  createLiveSession(assistantId: string, body: CreateLiveSessionRequest): Promise<LiveVoiceSession> {
    // No network-error retry: an ambiguous response could hide a paid session.
    return this.liveRequest(`/api/v1/assistants/${encodeURIComponent(assistantId)}/live/sessions`, {
      method: 'POST', body: JSON.stringify(body),
    });
  }

  /** `touch`: the person confirmed they are still on the call; the server restarts its idle clock. */
  getLiveSessionStatus(assistantId: string, sessionId: string, touch = false): Promise<LiveVoiceSessionStatus> {
    return this.liveRequest(`/api/v1/assistants/${encodeURIComponent(assistantId)}/live/sessions/${encodeURIComponent(sessionId)}${touch ? '?touch=1' : ''}`);
  }

  closeLiveSession(assistantId: string, sessionId: string): Promise<{ closing: boolean; chatUid: string }> {
    return this.liveRequest(`/api/v1/assistants/${encodeURIComponent(assistantId)}/live/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', keepalive: true });
  }

  getLiveRecordings(assistantId: string, chatUid: string, offset = 0, limit = 100): Promise<LiveVoiceRecording[]> {
    return this.request(`/api/v1/assistants/${encodeURIComponent(assistantId)}/chats/${encodeURIComponent(chatUid)}/recordings?offset=${offset}&limit=${limit}`);
  }

  getLiveRecordingAudio(assistantId: string, chatUid: string, sessionId: string): Promise<Blob> {
    return this.request(`/api/v1/assistants/${encodeURIComponent(assistantId)}/chats/${encodeURIComponent(chatUid)}/recordings/${encodeURIComponent(sessionId)}/audio`, {}, false, true);
  }

  getLiveVoiceUsage(assistantId: string, chatUid: string): Promise<LiveVoiceUsage> {
    return this.request(`/api/v1/assistants/${encodeURIComponent(assistantId)}/chats/${encodeURIComponent(chatUid)}/live-usage`);
  }

  /** Get all assistant specializations. */
  async getAssistants(external = false): Promise<AssistantSpecialization[]> {
    const query = external ? "?external=true" : "";
    return this.request<AssistantSpecialization[]>(
      `/api/v1/assistants${query}`,
    );
  }

  /**
   * Get a specific assistant specialization
   */
  async getAssistant(identifier: string): Promise<AssistantSpecialization> {
    return this.request<AssistantSpecialization>(
      `/api/v1/assistants/${identifier}`,
    );
  }

  /**
   * Send a message to an assistant (sync mode)
   */
  async sendMessage(
    assistantId: string,
    dto: ProcessMessageDto,
    signal?: AbortSignal,
  ): Promise<ChatMessage[]> {
    return this.request<ChatMessage[]>(
      `/api/v1/assistants/${assistantId}/messages${dto.skipSummarization ? "?skipSummarization=true" : ""}`,
      {
        method: "POST",
        body: JSON.stringify(dto),
        signal,
      },
    );
  }

  /**
   * Send a message to an assistant (async mode)
   */
  async sendMessageAsync(
    assistantId: string,
    dto: ProcessMessageDto,
  ): Promise<AsyncResponse> {
    return this.request<AsyncResponse>(
      `/api/v1/assistants/${assistantId}/messages?async=true${dto.skipSummarization ? "&skipSummarization=true" : ""}`,
      {
        method: "POST",
        body: JSON.stringify(dto),
      },
    );
  }

  /**
   * Get the list of unique tags used across this account's chat histories.
   * Backed by GET /api/v1/assistants/tags. Useful for autocompletion / filters.
   */
  async getChatTags(): Promise<string[]> {
    return this.request<string[]>(`/api/v1/assistants/tags`);
  }

  /**
   * Follow a conversation in progress over its server-sent event stream.
   * Resolves when the server closes the stream; rejects when it is not a
   * stream at all (an older API) or the connection fails. `onActivity` fires
   * on every chunk received, keep-alives included.
   */
  async streamRealtimeHistory(
    assistantId: string,
    chatUid: string,
    onSnapshot: (snapshot: RealtimeChatHistory) => void | Promise<void>,
    signal: AbortSignal,
    onActivity?: () => void,
    onStall?: () => void,
  ): Promise<void> {
    // `partial=1`: while only the reply being written changes, the API sends
    // `partial` frames with just that instead of the whole conversation.
    // `follow=1`: remain attached after a settled parent turn while async
    // subagents may still enqueue their synthetic results.
    const url = `${this.config.baseUrl}/api/v1/assistants/${encodeURIComponent(assistantId)}/chats/${encodeURIComponent(chatUid)}/stream?partial=1&follow=1`;
    let credential = await this.authorization();
    const open = () => this.fetch(url, { signal, headers: { Authorization: `Bearer ${credential}`, Accept: 'text/event-stream', 'devic-api-source': 'ui' } });
    let response = await open();
    if (response.status === 401 && this.config.getTenantSession && await this.recoverSession(credential)) {
      credential = await this.authorization(); response = await open();
    }
    await consumeChatStream(response, onSnapshot, onActivity, onStall);
  }

  async getRealtimeHistory(
    assistantId: string,
    chatUid: string,
  ): Promise<RealtimeChatHistory> {
    return this.request<RealtimeChatHistory>(
      `/api/v1/assistants/${assistantId}/chats/${chatUid}/realtime`,
    );
  }

  /**
   * Get chat history for a specific conversation
   */
  async getChatHistory(
    assistantId: string,
    chatUid: string,
    options?: { tenantId?: string },
  ): Promise<ChatHistory> {
    const params = new URLSearchParams();
    if (options?.tenantId) {
      params.set("tenantId", options.tenantId);
    }
    const query = params.toString();
    return this.request<ChatHistory>(
      `/api/v1/assistants/${assistantId}/chats/${chatUid}${query ? `?${query}` : ""}`,
    );
  }

  /**
   * List conversations for an assistant
   */
  async listConversations(
    assistantId: string,
    options?: {
      tenantId?: string;
      subtenantId?: string;
      offset?: number;
      limit?: number;
    },
  ): Promise<ListConversationsResponse> {
    const params = new URLSearchParams();
    if (options?.tenantId) {
      params.set("tenantId", options.tenantId);
    }
    if (options?.subtenantId) {
      params.set("subtenantId", options.subtenantId);
    }
    if (options?.offset != null) {
      params.set("offset", String(options.offset));
    }
    if (options?.limit != null) {
      params.set("limit", String(options.limit));
    }
    params.set("omitContent", "true");
    const query = params.toString();
    return this.request<ListConversationsResponse>(
      `/api/v1/assistants/${assistantId}/chats${query ? `?${query}` : ""}`,
    );
  }

  /**
   * Send tool call responses back to the assistant.
   *
   * `toolSchemas` re-states the client-side tools for the continuation. The
   * API takes them from the first response of the batch, and without them the
   * turn resumes with no client tools at all — the model stops being able to
   * call them after the first round.
   */
  async sendToolResponses(
    assistantId: string,
    chatUid: string,
    responses: ToolCallResponse[],
    toolSchemas?: ModelInterfaceToolSchema[],
  ): Promise<AsyncResponse> {
    const body =
      toolSchemas?.length && responses.length > 0
        ? responses.map((response, index) =>
            index === 0 ? { ...response, tools: toolSchemas } : response,
          )
        : responses;

    return this.request<AsyncResponse>(
      `/api/v1/assistants/${assistantId}/chats/${chatUid}/tool-response`,
      {
        method: "POST",
        body: JSON.stringify({ responses: body }),
      },
    );
  }

  async resolveToolApprovals(
    assistantId: string,
    chatUid: string,
    decisions: { toolCallId: string; approved: boolean }[],
  ): Promise<AsyncResponse> {
    return this.request<AsyncResponse>(
      `/api/v1/assistants/${assistantId}/chats/${chatUid}/tool-approvals`,
      {
        method: "POST",
        body: JSON.stringify({ decisions }),
      },
    );
  }

  async resolveMcpElicitations(
    assistantId: string,
    chatUid: string,
    decisions: import('./types').McpElicitationDecision[],
  ): Promise<AsyncResponse> {
    return this.request<AsyncResponse>(
      `/api/v1/assistants/${assistantId}/chats/${chatUid}/mcp-elicitations`,
      {
        method: "POST",
        body: JSON.stringify({ decisions }),
      },
    );
  }

  /**
   * Submit feedback for a chat message
   */
  async submitChatFeedback(
    assistantId: string,
    chatUid: string,
    data: FeedbackSubmission,
  ): Promise<FeedbackEntry> {
    return this.request<FeedbackEntry>(
      `/api/v1/assistants/${assistantId}/chats/${chatUid}/feedback`,
      {
        method: "POST",
        body: JSON.stringify(data),
      },
    );
  }

  /**
   * Get all feedback for a chat
   */
  async getChatFeedback(
    assistantId: string,
    chatUid: string,
  ): Promise<FeedbackEntry[]> {
    return this.request<FeedbackEntry[]>(
      `/api/v1/assistants/${assistantId}/chats/${chatUid}/feedback`,
    );
  }

  /**
   * The pinned messages of a conversation, each with its message attached, in
   * the order they appear in the conversation.
   */
  async getPinnedMessages(
    assistantId: string,
    chatUid: string,
  ): Promise<PinnedMessagesResponse> {
    return this.request<PinnedMessagesResponse>(
      `/api/v1/assistants/${assistantId}/chats/${chatUid}/pins`,
    );
  }

  /**
   * Pin a user or assistant message of a conversation. Pinning one that is
   * already pinned succeeds without changes. Returns the updated list.
   */
  async pinMessage(
    assistantId: string,
    chatUid: string,
    messageUid: string,
  ): Promise<PinnedMessagesResponse> {
    return this.request<PinnedMessagesResponse>(
      `/api/v1/assistants/${assistantId}/chats/${chatUid}/pins`,
      {
        method: "POST",
        body: JSON.stringify({ messageUid }),
      },
    );
  }

  /**
   * Unpin a message of a conversation. Unpinning one that is not pinned
   * succeeds without changes. Returns the updated list.
   */
  async unpinMessage(
    assistantId: string,
    chatUid: string,
    messageUid: string,
  ): Promise<PinnedMessagesResponse> {
    return this.request<PinnedMessagesResponse>(
      `/api/v1/assistants/${assistantId}/chats/${chatUid}/pins/${encodeURIComponent(messageUid)}`,
      { method: "DELETE" },
    );
  }

  /**
   * Get an agent thread by ID
   */
  async getThreadById(
    threadId: string,
    withTasks = false,
  ): Promise<AgentThreadDto> {
    const query = withTasks ? "?withTasks=true" : "";
    return this.request<AgentThreadDto>(
      `/api/v1/agents/threads/${threadId}${query}`,
    );
  }

  /** Follow a thread lifecycle over SSE. The caller owns reconnection. */
  async streamThread(
    threadId: string,
    onSnapshot: (snapshot: AgentThreadDto) => void | Promise<void>,
    signal: AbortSignal,
    onActivity?: () => void,
    onStall?: () => void,
  ): Promise<void> {
    const url = `${this.config.baseUrl}/api/v1/agents/threads/${encodeURIComponent(threadId)}/stream`;
    let credential = await this.authorization();
    const open = () => this.fetch(url, {
      signal,
      headers: {
        Authorization: `Bearer ${credential}`,
        Accept: 'text/event-stream',
        'devic-api-source': 'ui',
      },
    });
    let response = await open();
    if (
      response.status === 401 &&
      this.config.getTenantSession &&
      await this.recoverSession(credential)
    ) {
      credential = await this.authorization();
      response = await open();
    }
    await consumeChatStream(response, onSnapshot, onActivity, onStall);
  }

  /**
   * Get agent details
   */
  async getAgentDetails(agentId: string): Promise<AgentDto> {
    return this.request<AgentDto>(`/api/v1/agents/${agentId}`);
  }

  /**
   * Get an AI-generated explanation of a thread's execution
   */
  async explainAgentThread(threadId: string): Promise<string> {
    return this.request<string>(
      `/api/v1/agents/threads/${threadId}/explain`,
    );
  }

  /**
   * Pause or resume a thread
   */
  async pauseResumeThread(
    threadId: string,
    action: "paused" | "queued",
  ): Promise<void> {
    return this.request<void>(
      `/api/v1/agents/threads/${threadId}/pause-resume`,
      {
        method: "POST",
        body: JSON.stringify({ action }),
      },
    );
  }

  /**
   * Handle thread approval (approve/reject)
   */
  async handleThreadApproval(
    threadId: string,
    approved: boolean,
    retry: boolean,
    message: string,
  ): Promise<void> {
    return this.request<void>(
      `/api/v1/agents/threads/${threadId}/approval`,
      {
        method: "POST",
        body: JSON.stringify({
          action: approved ? "approved" : "rejected",
          message,
          retry,
        }),
      },
    );
  }

  /**
   * Manually complete a thread
   */
  async completeThread(
    threadId: string,
    completionState: string,
  ): Promise<void> {
    return this.request<void>(
      `/api/v1/agents/threads/${threadId}/complete`,
      {
        method: "POST",
        body: JSON.stringify({ state: completionState }),
      },
    );
  }

  /**
   * Continue an existing thread with a new user message. The backend decides how
   * to apply it based on the thread state: a finished/failed/waiting thread is
   * re-queued and re-run with the message appended, while a running/queued thread
   * receives it on its next turn (right after the pending tool response). Returns
   * the updated thread.
   */
  async sendThreadMessage(
    threadId: string,
    message: string | Record<string, unknown>,
  ): Promise<AgentThreadDto> {
    return this.request<AgentThreadDto>(
      `/api/v1/agents/threads/${threadId}/messages`,
      {
        method: "POST",
        body: JSON.stringify({ message }),
      },
    );
  }

  /** Stop the current response, or cancel the logical run and its subagents. */
  async stopChat(
    assistantId: string,
    chatUid: string,
    scope: StopScope = 'turn',
  ): Promise<StopChatResponse> {
    return this.request<StopChatResponse>(
      `/api/v1/assistants/${assistantId}/chats/${chatUid}/stop`,
      { method: "POST", body: JSON.stringify({ scope }) },
    );
  }

  /** End an assistant's timed pause now and continue the same turn. */
  async resumePausedChat(
    assistantId: string,
    chatUid: string,
  ): Promise<ResumePausedChatResponse> {
    return this.request<ResumePausedChatResponse>(
      `/api/v1/assistants/${assistantId}/chats/${chatUid}/resume`,
      { method: "POST" },
    );
  }

  /**
   * Upload a file and get a download URL.
   *
   * Takes a browser `File`/`Blob`, or in React Native a `{ uri, name, type }`
   * descriptor; either is sent as multipart without being read into memory.
   */
  async uploadFile(
    file: DevicUploadFile,
    isRetry = false,
  ): Promise<{ name: string; downloadUrl: string; fileType: string }> {
    const url = `${this.config.baseUrl}/api/v1/files/upload`;

    const formData = new FormData();
    appendUpload(formData, "file", file);

    const credential = await this.authorization();
    const response = await this.fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential}`,
        "devic-api-source": "ui",
      },
      body: formData,
    });

    // The FormData is rebuilt from `file` on the way back in, so unlike a
    // consumed stream this retry is safe.
    if (response.status === 401 && this.config.getTenantSession && !isRetry) {
      if (await this.recoverSession(credential)) return this.uploadFile(file, true);
    }

    if (!response.ok) {
      let errorData: { statusCode: number; message: string };
      try {
        errorData = await response.json();
      } catch {
        errorData = {
          statusCode: response.status,
          message: response.statusText,
        };
      }
      // See `request`: a body-shaped refusal need not carry its own status.
      if (typeof errorData?.statusCode !== "number") {
        errorData = { ...errorData, statusCode: response.status };
      }
      throw new DevicApiError(errorData);
    }

    const data = await response.json();
    if (data && typeof data === "object" && "data" in data) {
      return data.data;
    }
    return data;
  }

  /**
   * Transcribe audio to text using the /whisper endpoint.
   * Accepts either an audio binary (Blob/File, or in React Native a
   * `{ uri, name, type }` descriptor, sent as multipart/form-data) or a
   * download URL string (sent as `audioUrl`). The backend stores the binary
   * and runs speech-to-text with Devic's own OpenAI key. Returns the text and a
   * `transcriptId` to attach to the resulting message.
   */
  async transcribeAudio(
    audio: Blob | NativeFileDescriptor | string,
    options?: {
      language?: string;
      messageUid?: string;
      chatUid?: string;
      tenantId?: string;
      fileName?: string;
    },
    isRetry = false,
  ): Promise<WhisperTranscriptionResponse> {
    const url = `${this.config.baseUrl}/api/v1/whisper`;

    const formData = new FormData();
    if (typeof audio === "string") {
      formData.append("audioUrl", audio);
    } else {
      appendUpload(
        formData,
        "audio",
        audio,
        options?.fileName || (isNativeFile(audio) ? undefined : "recording.webm"),
      );
    }
    if (options?.language) formData.append("language", options.language);
    if (options?.messageUid) formData.append("messageUid", options.messageUid);
    if (options?.chatUid) formData.append("chatUid", options.chatUid);
    if (options?.tenantId) formData.append("tenantId", options.tenantId);

    const credential = await this.authorization();
    const response = await this.fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential}`,
        "devic-api-source": "ui",
      },
      body: formData,
    });

    if (response.status === 401 && this.config.getTenantSession && !isRetry) {
      if (await this.recoverSession(credential)) {
        return this.transcribeAudio(audio, options, true);
      }
    }

    if (!response.ok) {
      let errorData: { statusCode: number; message: string };
      try {
        errorData = await response.json();
      } catch {
        errorData = {
          statusCode: response.status,
          message: response.statusText,
        };
      }
      // See `request`: a body-shaped refusal need not carry its own status.
      if (typeof errorData?.statusCode !== "number") {
        errorData = { ...errorData, statusCode: response.status };
      }
      throw new DevicApiError(errorData);
    }

    const data = await response.json();
    if (data && typeof data === "object" && "data" in data) {
      return data.data;
    }
    return data;
  }

  /**
   * Fetch a single speech-to-text transcript by its id (the `transcriptId`
   * stored on a message). Returns the transcribed text and the download URL of
   * the source audio so the chat can offer playback of a dictated message.
   */
  async getTranscript(
    transcriptId: string,
  ): Promise<WhisperTranscriptionResponse> {
    return this.request<WhisperTranscriptionResponse>(
      `/api/v1/whisper/${encodeURIComponent(transcriptId)}`,
    );
  }

  /**
   * Get chat history content (full conversation after handoff)
   */
  async getChatHistoryContent(
    assistantId: string,
    chatUid: string,
  ): Promise<ChatMessage[]> {
    return this.request<ChatMessage[]>(
      `/api/v1/assistants/${assistantId}/chats/${chatUid}/content`,
    );
  }

  /**
   * Get the current usage limits + consumption for a tenant (or a specific
   * subtenant). Read-only — backed by `GET /api/v1/tenant-usage/:tenantId`
   * (or `/:tenantId/subtenants/:subtenantId`), which is part of the devic-ui
   * key preset. Returns the effective rules with their live consumption and the
   * active tier. Use it to render a usage bar.
   */
  async getTenantUsage(
    tenantId: string,
    subtenantId?: string,
  ): Promise<TenantUsage> {
    const path = subtenantId
      ? `/api/v1/tenant-usage/${encodeURIComponent(tenantId)}/subtenants/${encodeURIComponent(subtenantId)}`
      : `/api/v1/tenant-usage/${encodeURIComponent(tenantId)}`;
    return this.request<TenantUsage>(path);
  }

  /**
   * Get the durable per-window usage history for a tenant (or subtenant).
   * Read-only — backed by `GET /api/v1/tenant-usage/:tenantId/history`.
   */
  async getTenantUsageHistory(
    tenantId: string,
    options?: TenantUsageHistoryQuery,
  ): Promise<TenantUsageHistoryRow[]> {
    const params = new URLSearchParams();
    if (options?.subtenantId) params.set("subtenantId", options.subtenantId);
    if (options?.scope) params.set("scope", options.scope);
    if (options?.metric) params.set("metric", options.metric);
    if (options?.windowUnit) params.set("windowUnit", options.windowUnit);
    if (options?.from != null) params.set("from", String(options.from));
    if (options?.to != null) params.set("to", String(options.to));
    if (options?.limit != null) params.set("limit", String(options.limit));
    if (options?.skip != null) params.set("skip", String(options.skip));
    const query = params.toString();
    return this.request<TenantUsageHistoryRow[]>(
      `/api/v1/tenant-usage/${encodeURIComponent(tenantId)}/history${query ? `?${query}` : ""}`,
    );
  }

  private coreMemoryPath(
    assistantId: string,
    tenantId?: string,
    subtenantId?: string,
    entryId?: number,
  ): string {
    const params = new URLSearchParams();
    if (tenantId) params.set("tenantId", tenantId);
    if (subtenantId) params.set("subtenantId", subtenantId);
    const query = params.toString();
    return `/api/v1/memory/assistants/${encodeURIComponent(assistantId)}/core${
      entryId != null ? `/${entryId}` : ""
    }${query ? `?${query}` : ""}`;
  }

  /**
   * Core memory entries of the bucket the assistant resolves for a
   * tenant/subtenant combination — what the assistant permanently remembers
   * there. `enabled: false` when the assistant has no core memory tier.
   */
  async getCoreMemory(
    assistantId: string,
    options?: { tenantId?: string; subtenantId?: string },
  ): Promise<CoreMemoryList> {
    return this.request<CoreMemoryList>(
      this.coreMemoryPath(assistantId, options?.tenantId, options?.subtenantId),
    );
  }

  /** Add a standing core memory entry to the assistant's resolved bucket. */
  async addCoreMemoryEntry(
    assistantId: string,
    entry: { content: string; section?: string; pinned?: boolean },
    options?: { tenantId?: string; subtenantId?: string },
  ): Promise<{ entry?: CoreMemoryEntry; deduped: boolean }> {
    return this.request(
      this.coreMemoryPath(assistantId, options?.tenantId, options?.subtenantId),
      { method: "POST", body: JSON.stringify(entry) },
    );
  }

  /** Edit the text, section or pinned flag of a core memory entry. */
  async updateCoreMemoryEntry(
    assistantId: string,
    entryId: number,
    patch: { content?: string; section?: string; pinned?: boolean },
    options?: { tenantId?: string; subtenantId?: string },
  ): Promise<CoreMemoryEntry> {
    return this.request<CoreMemoryEntry>(
      this.coreMemoryPath(
        assistantId,
        options?.tenantId,
        options?.subtenantId,
        entryId,
      ),
      { method: "PATCH", body: JSON.stringify(patch) },
    );
  }

  /** Remove (archive) a core memory entry. */
  async deleteCoreMemoryEntry(
    assistantId: string,
    entryId: number,
    options?: { tenantId?: string; subtenantId?: string },
  ): Promise<{ removed: boolean; id?: number }> {
    return this.request(
      this.coreMemoryPath(
        assistantId,
        options?.tenantId,
        options?.subtenantId,
        entryId,
      ),
      { method: "DELETE" },
    );
  }

  // ── Connected apps of the end user ────────────────────────────────
  //
  // Backed by `/api/v1/tenant-integrations`: the tenant is resolved on the
  // server and never taken from the path. The tenant/subtenant sent here
  // identify the end user in front of the widget, so one tenant's accounts are
  // never reachable from another's.

  private integrationsQuery(options: {
    assistantId: string;
    tenantId?: string;
    subtenantId?: string;
    returnTo?: string;
  }): string {
    const params = new URLSearchParams({ assistantId: options.assistantId });
    if (options.tenantId) params.set("tenantId", options.tenantId);
    if (options.subtenantId) params.set("subtenantId", options.subtenantId);
    if (options.returnTo) params.set("returnTo", options.returnTo);
    return params.toString();
  }

  /** Apps this assistant offers, with the end user's own connection status. */
  async getIntegrations(options: {
    assistantId: string;
    tenantId?: string;
    subtenantId?: string;
  }): Promise<Integration[]> {
    return this.request<Integration[]>(
      `/api/v1/tenant-integrations?${this.integrationsQuery(options)}`,
    );
  }

  /**
   * How this app can be connected, and what it asks the end user for.
   *
   * Scoped like everything else here: the schemes of an app this assistant
   * does not offer cannot be read by asking for them.
   */
  async getIntegrationAuth(
    app: string,
    options: {
      assistantId: string;
      tenantId?: string;
      subtenantId?: string;
    },
  ): Promise<{ schemes: IntegrationAuthScheme[] }> {
    return this.request(
      `/api/v1/tenant-integrations/${encodeURIComponent(app)}/auth?${this.integrationsQuery(options)}`,
    );
  }

  /**
   * Connects an account, in one of two ways.
   *
   * `connected: true` means it is done: the app authenticates with a key the
   * user supplied, so there is nobody to authorise with. Otherwise
   * `authorizationUrl` must be opened in a popup.
   *
   * `returnTo` is where the callback posts the result back to, and the server
   * refuses any value that does not match the origin this request came from —
   * so it cannot be turned into an open redirector.
   *
   * Rejects with a `DevicApiError` carrying `setupRequired` when the app needs
   * values that were not sent.
   */
  async connectIntegration(
    app: string,
    options: {
      assistantId: string;
      tenantId?: string;
      subtenantId?: string;
      returnTo?: string;
      /** Which scheme to use, from {@link getIntegrationAuth}. */
      authScheme?: string;
      /** This account's own values: its API key, its subdomain. */
      accountFields?: Record<string, string>;
    },
  ): Promise<{ connected: boolean; authorizationUrl?: string }> {
    const { authScheme, accountFields, ...query } = options;
    return this.request(
      `/api/v1/tenant-integrations/${encodeURIComponent(app)}/connect?${this.integrationsQuery(query)}`,
      {
        method: "POST",
        body: JSON.stringify({ authScheme, accountFields }),
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  /** Disconnects one of the end user's own accounts. */
  async disconnectIntegration(
    accountId: string,
    options: {
      assistantId: string;
      tenantId?: string;
      subtenantId?: string;
    },
  ): Promise<{ disconnected: boolean }> {
    return this.request(
      `/api/v1/tenant-integrations/accounts/${encodeURIComponent(accountId)}?${this.integrationsQuery(options)}`,
      { method: "DELETE" },
    );
  }

  /**
   * Drops the server's short-lived cache of the end user's connections.
   *
   * Called right after the OAuth popup closes: without it the freshly connected
   * app would keep reading as disconnected until the cache expires, which looks
   * like the connection silently failed.
   */
  async refreshIntegrations(options: {
    assistantId: string;
    tenantId?: string;
    subtenantId?: string;
  }): Promise<{ refreshed: boolean }> {
    return this.request(
      `/api/v1/tenant-integrations/refresh?${this.integrationsQuery(options)}`,
      { method: "POST" },
    );
  }

  // ---------------------------------------------------------------------------
  // MCP servers the end user connects for themselves
  // ---------------------------------------------------------------------------
  // Backed by `/api/v1/tenant-mcp`, scoped exactly like the integrations above:
  // the tenant is resolved on the server, never taken from the path. Sending a
  // `subtenantId` makes the connection that end user's own; omitting it puts it
  // on the tenant, where every one of its end users shares it.

  /** The MCP servers this assistant offers, and the ones this tenant connected. */
  async getMcpServers(options: {
    assistantId: string;
    tenantId?: string;
    subtenantId?: string;
  }): Promise<TenantMcpListing> {
    return this.request<TenantMcpListing>(
      `/api/v1/tenant-mcp?${this.integrationsQuery(options)}`,
    );
  }

  /**
   * Connects a server: one the developer offers (`templateId`) or one the end
   * user brings (`url`).
   *
   * `returnTo` is where the callback posts the result back to, and the server
   * refuses any value that does not match the origin this request came from —
   * so it cannot be turned into an open redirector.
   */
  async connectMcpServer(options: {
    assistantId: string;
    tenantId?: string;
    subtenantId?: string;
    returnTo?: string;
    templateId?: string;
    url?: string;
    name?: string;
    auth?: TenantMcpAuthInput;
  }): Promise<TenantMcpConnectResult> {
    const { templateId, url, name, auth, returnTo, ...query } = options;
    return this.request(`/api/v1/tenant-mcp?${this.integrationsQuery(query)}`, {
      method: "POST",
      // The scope travels in the body as well as the query string: it is what
      // decides whether this connection is the end user's own or the tenant's,
      // and the server reads it from there on writes.
      body: JSON.stringify({
        templateId,
        url,
        name,
        auth,
        returnTo,
        tenantId: options.tenantId,
        subtenantId: options.subtenantId,
      }),
      headers: { "Content-Type": "application/json" },
    });
  }

  /** Authorises again, for a server whose credentials expired or were revoked. */
  async reconnectMcpServer(
    id: string,
    options: {
      assistantId: string;
      tenantId?: string;
      subtenantId?: string;
      returnTo?: string;
      auth?: TenantMcpAuthInput;
    },
  ): Promise<TenantMcpConnectResult> {
    const { auth, returnTo, ...query } = options;
    return this.request(
      `/api/v1/tenant-mcp/${encodeURIComponent(id)}/reconnect?${this.integrationsQuery(query)}`,
      {
        method: "POST",
        body: JSON.stringify({
          auth,
          returnTo,
          tenantId: options.tenantId,
          subtenantId: options.subtenantId,
        }),
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  /** Disconnects one of the end user's own MCP servers. */
  async disconnectMcpServer(
    id: string,
    options: {
      assistantId: string;
      tenantId?: string;
      subtenantId?: string;
    },
  ): Promise<{ disconnected: boolean }> {
    return this.request(
      `/api/v1/tenant-mcp/${encodeURIComponent(id)}?${this.integrationsQuery(options)}`,
      { method: "DELETE" },
    );
  }
}

/**
 * Custom error class for API errors
 */
export class DevicApiError extends Error {
  public statusCode: number;
  public errorType?: string;
  /** Structured error details (e.g. usage-limit blocking info on a 429). */
  public details?: any;
  /** What connecting an app is still waiting for, when that is why it failed.
   *  Carried whole because the fields *are* the form to render. */
  public setupRequired?: IntegrationSetupRequired;

  constructor(error: ApiError) {
    super(error.message);
    this.name = "DevicApiError";
    this.statusCode = error.statusCode;
    this.errorType = error.error;
    this.details = error.details;
    if ((error as any)?.code === "INTEGRATION_SETUP_REQUIRED") {
      this.setupRequired = error as unknown as IntegrationSetupRequired;
    }
  }
}
