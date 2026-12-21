import React, { useEffect, useMemo, useState } from 'react';
import type { ChatMessage } from '../../api/types';
import { avatarUri } from '../../utils/avatar';
import { useTranslations } from '../../i18n';
import { subscribeSubagentLifecycle } from '../../utils/subagentLifecycle';
import {
  collectSubagentActivities,
  withLiveLifecycle,
  type SubagentActivity,
} from '../../utils/subagentActivities';

export {
  collectSubagentActivities,
  withLiveLifecycle,
} from '../../utils/subagentActivities';
export type {
  SubagentActivity,
  SubagentActivityStatus,
} from '../../utils/subagentActivities';

export interface SubagentActivityTrayProps {
  /** Conversation messages containing async handoff acknowledgements/results. */
  messages: ChatMessage[];
  /** Show the dismiss button. A new subagent makes a dismissed tray visible again. */
  closable?: boolean;
  /** Called after the user dismisses the current group. */
  onClose?: () => void;
  className?: string;
}

function ActivityIcon({ activity }: { activity: SubagentActivity }): JSX.Element {
  if (activity.agentImgUrl || activity.agentId) {
    return (
      <img
        className="devic-subagent-activity-avatar-img"
        src={activity.agentImgUrl || avatarUri(activity.agentId!, activity.agentAvatarStyle as any)}
        alt=""
      />
    );
  }
  return <span aria-hidden="true">↳</span>;
}

function CloseIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}

function BranchIcon(): JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="6" cy="5" r="2" />
      <circle cx="18" cy="6" r="2" />
      <circle cx="18" cy="18" r="2" />
      <path d="M8 5h3a3 3 0 0 1 3 3v7a3 3 0 0 0 3 3M14 9a3 3 0 0 1 3-3" />
    </svg>
  );
}

export function SubagentActivityTray({
  messages,
  closable = true,
  onClose,
  className,
}: SubagentActivityTrayProps): JSX.Element | null {
  const t = useTranslations();
  const [lifecycleVersion, setLifecycleVersion] = useState(0);
  useEffect(() => {
    const unsubscribe = subscribeSubagentLifecycle(() => {
      setLifecycleVersion((version) => version + 1);
    });
    // Cover a sibling widget publishing between this render and effect setup.
    setLifecycleVersion((version) => version + 1);
    return unsubscribe;
  }, []);
  const activities = useMemo(
    () => withLiveLifecycle(collectSubagentActivities(messages)),
    [messages, lifecycleVersion],
  );
  const signature = activities.map((activity) => activity.threadId).join('|');
  const [dismissedSignature, setDismissedSignature] = useState<string | null>(null);

  if (!activities.length || dismissedSignature === signature) return null;

  const running = activities.filter((activity) => activity.status === 'running').length;
  const queued = activities.filter((activity) => activity.status === 'queued').length;
  const failed = activities.filter((activity) => activity.status === 'failed').length;
  const title = activities.length === 1
    ? t('1 subagent')
    : t('{count} subagents', { count: activities.length });
  const summary = running > 0
    ? running === 1
      ? t('1 running')
      : t('{count} running', { count: running })
    : queued > 0
      ? queued === 1
        ? t('1 queued')
        : t('{count} queued', { count: queued })
      : failed > 0
        ? failed === 1
          ? t('1 failed')
          : t('{count} failed', { count: failed })
        : t('All completed');

  return (
    <section
      className={`devic-subagent-activity${className ? ` ${className}` : ''}`}
      aria-label={t('Subagent activity')}
    >
      <header className="devic-subagent-activity-header">
        <span className="devic-subagent-activity-branch"><BranchIcon /></span>
        <strong>{title}</strong>
        <span className="devic-subagent-activity-summary">{summary}</span>
        {closable && (
          <button
            type="button"
            className="devic-subagent-activity-close"
            aria-label={t('Dismiss subagent activity')}
            title={t('Dismiss subagent activity')}
            onClick={() => {
              setDismissedSignature(signature);
              onClose?.();
            }}
          >
            <CloseIcon />
          </button>
        )}
      </header>
      <div className="devic-subagent-activity-list">
        {activities.map((activity) => (
          <div
            className="devic-subagent-activity-item"
            data-status={activity.status}
            data-thread-id={activity.threadId}
            key={activity.threadId}
          >
            <span className="devic-subagent-activity-avatar">
              <ActivityIcon activity={activity} />
            </span>
            <span className="devic-subagent-activity-name">
              {activity.agentName || t('Subagent')}
            </span>
            <span className="devic-subagent-activity-state">
              <i aria-hidden="true" />
              {activity.status === 'running'
                ? t('Running')
                : activity.status === 'queued'
                  ? t('Queued')
                  : activity.status === 'failed'
                    ? t('Failed')
                    : t('Completed')}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
