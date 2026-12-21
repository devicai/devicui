import type {
  ChatMessage,
  HandOffToolResponse,
  SubagentMessageMetadata,
} from '../api/types';
import { AgentThreadState } from '../api/types';
import type { AvatarStyle } from './avatarStyle';
import { subagentHandoffLaunches } from './subagentHandoffs';
import { readSubagentLifecycle } from './subagentLifecycle';

// The subagent tray's model, kept apart from the component so it can be
// reached without the DOM (`@devicai/ui/core`).

export type SubagentActivityStatus = 'queued' | 'running' | 'completed' | 'failed';

export interface SubagentActivity {
  threadId: string;
  toolCallId?: string;
  agentId?: string;
  agentName?: string;
  agentImgUrl?: string;
  agentAvatarStyle?: AvatarStyle | string;
  status: SubagentActivityStatus;
  launchIndex: number;
  resultIndex?: number;
}

type ResultEntry = {
  subagent?: SubagentMessageMetadata;
  status?: unknown;
};

const FAILED_STATES = new Set([
  'failed',
  'terminated',
  'error',
  'approval_rejected',
  'guardrail_trigger',
  'limit_exceeded',
]);

function handoffResponse(message: ChatMessage): HandOffToolResponse | null {
  const content = message.content?.data ?? message.content;
  return content && typeof content === 'object'
    ? content as HandOffToolResponse
    : null;
}

function resultEntries(message: ChatMessage): ResultEntry[] {
  const data = message.content?.data;
  if (Array.isArray(data?.subagentResults)) {
    return data.subagentResults as ResultEntry[];
  }
  return [{ subagent: message.subagent, status: data?.status }];
}

function resultStatus(status: unknown): SubagentActivityStatus {
  return FAILED_STATES.has(String(status ?? '').toLowerCase())
    ? 'failed'
    : 'completed';
}

function lifecycleStatus(state?: AgentThreadState): SubagentActivityStatus | undefined {
  switch (state) {
    case AgentThreadState.COMPLETED:
      return 'completed';
    case AgentThreadState.FAILED:
    case AgentThreadState.TERMINATED:
    case AgentThreadState.APPROVAL_REJECTED:
    case AgentThreadState.GUARDRAIL_TRIGGER:
    case AgentThreadState.LIMIT_EXCEEDED:
      return 'failed';
    case AgentThreadState.QUEUED:
      return 'queued';
    case AgentThreadState.PROCESSING:
    case AgentThreadState.PAUSED:
    case AgentThreadState.PAUSED_FOR_APPROVAL:
    case AgentThreadState.WAITING_FOR_RESPONSE:
    case AgentThreadState.PAUSED_FOR_RESUME:
    case AgentThreadState.HANDED_OFF:
    case AgentThreadState.UNDER_CONSTRUCTION:
      return 'running';
    default:
      return undefined;
  }
}

export function withLiveLifecycle(activities: SubagentActivity[]): SubagentActivity[] {
  return activities.map((activity) => {
    const liveStatus = lifecycleStatus(readSubagentLifecycle(activity.threadId));
    if (!liveStatus) return activity;

    // A synthetic terminal result is durable conversation history. Do not let
    // an older in-memory active snapshot regress it back to running.
    if (
      (activity.status === 'completed' || activity.status === 'failed')
      && (liveStatus === 'running' || liveStatus === 'queued')
    ) return activity;
    return liveStatus === activity.status
      ? activity
      : { ...activity, status: liveStatus };
  }).sort((a, b) => {
    const order: Record<SubagentActivityStatus, number> = {
      running: 0,
      queued: 1,
      completed: 2,
      failed: 3,
    };
    const statusOrder = order[a.status] - order[b.status];
    return statusOrder || a.launchIndex - b.launchIndex;
  });
}

/**
 * Build the compact, durable view from the parent conversation itself.
 *
 * The detailed timeline widgets already follow each child thread over SSE.
 * Reusing the handoff acknowledgement and the synthetic result here avoids a
 * second stream per child while still updating through the parent's chat SSE.
 */
export function collectSubagentActivities(messages: ChatMessage[]): SubagentActivity[] {
  const toolResponses = new Map<string, ChatMessage>();
  let lastHumanUserIndex = -1;

  messages.forEach((message, index) => {
    if (message.role === 'tool' && message.tool_call_id) {
      toolResponses.set(message.tool_call_id, message);
    }
    if (message.role === 'user' && !(message.synthetic && message.source === 'subagent')) {
      lastHumanUserIndex = index;
    }
  });

  const byThread = new Map<string, SubagentActivity>();

  messages.forEach((message, index) => {
    for (const call of message.tool_calls ?? []) {
      if (call.function?.name !== 'hand_off_subagent') continue;
      const responseMessage = toolResponses.get(call.id);
      const response = responseMessage ? handoffResponse(responseMessage) : null;
      const isAsync = response?.asynchronous === true
        || response?.executionMode === 'async'
        || response?.handedOff === false;
      if (!isAsync) continue;

      for (const launch of subagentHandoffLaunches(response)) {
        byThread.set(launch.threadId, {
          threadId: launch.threadId,
          toolCallId: call.id,
          agentId: launch.agent?.id,
          agentName: launch.agent?.name,
          agentImgUrl: launch.agent?.imgUrl,
          agentAvatarStyle: launch.agent?.avatarStyle,
          status: 'running',
          launchIndex: index,
        });
      }
    }

    if (!(message.synthetic && message.source === 'subagent')) return;
    for (const entry of resultEntries(message)) {
      const metadata = entry.subagent ?? message.subagent;
      if (!metadata?.threadId) continue;
      const current = byThread.get(metadata.threadId);
      byThread.set(metadata.threadId, {
        threadId: metadata.threadId,
        toolCallId: metadata.parentToolCallId ?? current?.toolCallId,
        agentId: metadata.agentId ?? current?.agentId,
        agentName: metadata.agentName ?? current?.agentName,
        agentImgUrl: metadata.agentImgUrl ?? current?.agentImgUrl,
        agentAvatarStyle: metadata.agentAvatarStyle ?? current?.agentAvatarStyle,
        status: resultStatus(entry.status),
        launchIndex: current?.launchIndex ?? index,
        resultIndex: index,
      });
    }
  });

  return [...byThread.values()]
    .filter((activity) =>
      activity.status === 'running'
      || activity.status === 'queued'
      || activity.launchIndex >= lastHumanUserIndex
      || (activity.resultIndex ?? -1) >= lastHumanUserIndex)
    .sort((a, b) => {
      const order: Record<SubagentActivityStatus, number> = {
        running: 0,
        queued: 1,
        completed: 2,
        failed: 3,
      };
      const statusOrder = order[a.status] - order[b.status];
      return statusOrder || a.launchIndex - b.launchIndex;
    });
}
