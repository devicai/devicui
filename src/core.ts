/**
 * `@devicai/ui/core`: the chat's logic without any of its views.
 *
 * For hosts that draw the conversation themselves — React Native first of
 * all, where `react-dom` does not exist. Nothing reachable from this file may
 * import `react-dom`, CSS, `markdown-to-jsx` or `blobatar`, nor touch
 * `window`, `document` or `localStorage` while loading; `tests/core-entry`
 * walks the built graph and loads it in plain Node to keep it that way.
 *
 * Everything here is also exported from `@devicai/ui`, under the same names.
 *
 * React Native notes:
 * - Attachments: pass `{ uri, name, type }` to `sendMessage({ files })`,
 *   `uploadFile` or `transcribeAudio`; they go out as multipart untouched.
 * - Streaming: the global `fetch` there has no readable body, so with
 *   `streaming` on the conversation is still polled (as against an older
 *   API). Give the provider `fetch` from `expo/fetch` to stream.
 * - Voice: `useDevicChat` loads the live-voice controller only when
 *   `voice.start()` is called with `liveVoice.enabled`; leave it off and no
 *   audio API is ever touched.
 */

// Provider
export {
  DevicProvider,
  DevicContext,
  useDevicContext,
  useOptionalDevicContext,
} from './provider';
export type {
  DevicProviderConfig,
  DevicProviderProps,
  DevicContextValue,
  TenantMetadata,
  SubtenantMetadata,
  AIReference,
  DrawerRegistration,
} from './provider';

// Translations
export {
  DevicTranslationsProvider,
  useTranslations,
  useTranslationsDictionary,
  createTranslator,
  translate,
  mergeTranslations,
  fillTemplate,
} from './i18n';
export type {
  DevicTranslations,
  Translator,
  DevicTranslationsProviderProps,
} from './i18n';

// Hooks
export { useDevicChat } from './hooks/useDevicChat';
export type {
  UseDevicChatOptions,
  UseDevicChatResult,
  SendMessageResult,
  StopResult,
} from './hooks/useDevicChat';
export {
  usePolling,
  resolvePollingInterval,
  DEFAULT_POLLING_INTERVAL_MS,
  MIN_POLLING_INTERVAL_MS,
} from './hooks/usePolling';
export type { UsePollingOptions, UsePollingResult } from './hooks/usePolling';
export { useModelInterface } from './hooks/useModelInterface';
export type {
  UseModelInterfaceOptions,
  UseModelInterfaceResult,
  PendingWidgetCall,
  HandleToolCallsResult,
} from './hooks/useModelInterface';
export type { UseDevicLiveVoiceResult } from './hooks/useDevicLiveVoice';
export type { LiveVoiceState, LiveVoiceSnapshot } from './voice/LiveVoiceController';

// API client
export { DevicApiClient, DevicApiError } from './api/client';
export type { DevicApiClientConfig, TenantSessionToken } from './api/client';
export { createSharedSession } from './provider/sharedSession';
export { useAssistantInfo, forgetAssistant } from './api/assistantInfo';
export type { AssistantInfoState, UseAssistantInfoOptions } from './api/assistantInfo';

// Conversation helpers
export { segmentToolCalls } from './utils/toolGroups';
export type { ToolGroupSegment } from './utils/toolGroups';
export { collectSubagentActivities, withLiveLifecycle } from './utils/subagentActivities';
export type { SubagentActivity, SubagentActivityStatus } from './utils/subagentActivities';
export { isNativeFile } from './utils/uploadFile';

// API types
export { AgentThreadState } from './api/types';
export type {
  ChatMessage,
  ChatFile,
  DevicUploadFile,
  NativeFileDescriptor,
  MessageContent,
  ToolCall,
  ToolCallResponse,
  ProcessMessageDto,
  AssistantResponse,
  AsyncResponse,
  QueueDisposition,
  StopScope,
  StopChatResponse,
  ResumePausedChatResponse,
  RealtimeChatHistory,
  RealtimeStatus,
  PendingAsyncToolCall,
  PendingToolApproval,
  PendingMcpElicitation,
  McpElicitationAction,
  McpElicitationDecision,
  ChatHistory,
  AssistantSpecialization,
  ModelInterfaceTool,
  ModelInterfaceToolSchema,
  ResponseWidgetProps,
  ResponseWidgetConfig,
  PreviousMessage,
  ApiError,
  ConversationSummary,
  FeedbackSubmission,
  FeedbackEntry,
  AgentThreadDto,
  AgentTaskDto,
  AgentDto,
  HandOffToolResponse,
  ToolGroupCall,
  ToolGroupConfig,
  WhisperTranscriptionResponse,
  TenantLimitExceeded,
  TenantUsage,
  TenantUsageRule,
  TenantUsageHistoryRow,
  TenantUsageHistoryQuery,
  RecalledMemoryRecord,
  RecalledMemoryFact,
  RecalledMemoryEntity,
  RecalledMemoryTurn,
  CompactionCheckpoint,
  CompactionSummary,
  CompactionFact,
  CompactionActivity,
  PinnedMessage,
  PinnedMessageEntry,
  PinnedMessagesResponse,
  CoreMemorySnapshot,
  CoreMemoryEntry,
  CoreMemoryLimits,
  CoreMemoryList,
  Integration,
  IntegrationAccount,
  IntegrationAuthField,
  IntegrationAuthScheme,
  IntegrationSetupRequired,
  TenantMcpAuthMode,
  TenantMcpConnection,
  TenantMcpServer,
  TenantMcpListing,
  TenantMcpAuthInput,
  TenantMcpConnectResult,
} from './api/types';
export type {
  LiveVoiceConfiguration,
  LiveVoiceContext,
  LiveVoiceTurn,
} from './api/liveVoice.types';
export type { AvatarStyle, AvatarShape, AvatarTone } from './utils/avatarStyle';
