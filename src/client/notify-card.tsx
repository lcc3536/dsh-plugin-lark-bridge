/**
 * `lark_notify` 成功通知卡片：顶部标题行作为正文折叠热区，标题下方常显任务与会话行，
 * 正文默认展开并由宿主 compact Markdown 渲染，底部 footer 常显附件列表（折叠时不收起）。
 * 任务行显示「任务名称 任务id」，会话行显示「会话标题 会话id」，均支持点击跳转对应会话；
 * 任务已结束或会话已归档时取消链接样式并在行尾显示状态标签。
 * 正文容器带宿主的选区来源标记，选中正文可用「引用文本」；卡片其余区域不参与选区。
 * 注册到 `conversation.chat.node` 的 `lark-notify` 键，节点由 `notify-node.ts` 产出。
 */
import {
  IconChevronDownOutlineRegular,
  IconPaperPlaneOutlineRegular,
  MarkdownText,
  Tag,
  type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { useMemo, useState } from 'react';
import './notify-card.css';
import type { BridgeKey } from './locales.ts';
import { fileNameOf, type NotifyCardData, type NotifyCardStatus } from './notify-node.ts';
import { type TaskStatusController, useActiveTasks } from './task-status-controller.ts';

/** 宿主工作区快照类型。 */
type WorkspaceSnapshot = Parameters<Parameters<GlobalStandardProps['useWorkspaces']>[0]>[0];

/** 宿主会话列表快照的最小结构，用于读取会话标题。 */
export interface SessionListSnapshotLike {
  readonly byId: Readonly<
    Record<
      string,
      | {
          readonly title?: string | undefined;
          readonly displayTitle?: string | undefined;
        }
      | undefined
    >
  >;
}

/** 宿主全局会话列表选择器钩子最小签名。 */
export type UseSessionsLike = <S>(selector: (state: SessionListSnapshotLike) => S) => S;

/** 本组件用到的槽位 props 子集。 */
export interface NotifyCardProps {
  readonly node: { readonly data: NotifyCardData };
  readonly useWorkspaces: GlobalStandardProps['useWorkspaces'];
  /** 宿主注入的会话列表选择器；缺席时会话行回退仅显示会话标识。 */
  readonly useSessions?: UseSessionsLike | undefined;
  readonly openSession: (sessionId: string) => void;
  /** 打开附件；由宿主按会话工作目录解析路径并在右侧栏打开。缺席时附件名不可点。 */
  readonly openFile?: ((path: string) => void) | undefined;
  /** 活跃任务状态控制器，用于实时判定任务是否已结束与同步最新任务名称。 */
  readonly taskStatus?: TaskStatusController | undefined;
  readonly t?: ((key: BridgeKey) => string) | undefined;
}

/** 翻译座缺席时的英文文案。 */
const FALLBACK: Partial<Record<BridgeKey, string>> = {
  'notify.title': 'Notification',
  'notify.task': 'Task',
  'notify.collapse': 'Collapse',
  'notify.expand': 'Expand',
  'notify.session': 'Session',
  'notify.attachments': 'Attachments',
  'notify.openSession': 'Open session',
  'notify.openAttachment': 'Open attachment',
  'notify.archived': 'Archived',
  'notify.ended': 'Ended',
  'notify.status.info': 'Info',
  'notify.status.progress': 'Progress',
  'notify.status.done': 'Done',
  'notify.status.question': 'Needs input',
  'notify.status.error': 'Error',
  'notify.copy': 'Copy',
  'notify.copied': 'Copied',
  'notify.footnotes': 'Footnotes',
};

/** 取界面文案；翻译座缺失时回退英文。 */
function translate(t: NotifyCardProps['t'], key: BridgeKey): string {
  const resolved = t?.(key);
  return typeof resolved === 'string' && resolved !== '' && resolved !== key
    ? resolved
    : (FALLBACK[key] ?? key);
}

/** 取去首尾空白后的非空文本。 */
function cleanText(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** 查询会话在工作区快照中的存在性与归档状态。 */
function resolveSessionState(
  state: WorkspaceSnapshot,
  targetId: string | undefined,
): 'active' | 'archived' | 'missing' | 'unassociated' {
  if (targetId === undefined) return 'unassociated';
  const id = targetId as SessionId;
  if (state.archivedSessionIds.includes(id)) return 'archived';
  return state.items.some((workspace: { readonly sessionIds: readonly SessionId[] }) =>
    workspace.sessionIds.includes(id),
  )
    ? 'active'
    : 'missing';
}

/** 空会话列表选择器：未注入 useSessions 时保持 Hook 调用顺序稳定。 */
const EMPTY_SESSIONS_SNAPSHOT: SessionListSnapshotLike = { byId: {} };
const FALLBACK_USE_SESSIONS: UseSessionsLike = (selector) => selector(EMPTY_SESSIONS_SNAPSHOT);

/** 非 info 语义状态对应的标签色调与文案键。 */
const STATUS_BADGES: Record<
  Exclude<NotifyCardStatus, 'info'>,
  { readonly key: BridgeKey; readonly tone: TagTone }
> = {
  progress: { key: 'notify.status.progress', tone: 'info' },
  done: { key: 'notify.status.done', tone: 'success' },
  question: { key: 'notify.status.question', tone: 'warning' },
  error: { key: 'notify.status.error', tone: 'danger' },
};

/** 渲染通知卡片：顶部热区切换正文折叠，标题下方常显任务与会话行，底部 footer 常显附件。 */
export function NotifyCard({
  node,
  useWorkspaces,
  useSessions,
  openSession,
  openFile,
  taskStatus,
  t,
}: NotifyCardProps) {
  const { text, summary, status, highlights, table, attachments, taskId, taskTitle, sessionId } =
    node.data;
  const statusBadge = status !== undefined && status !== 'info' ? STATUS_BADGES[status] : undefined;
  const hasHighlights = highlights !== undefined && highlights.trim() !== '';
  const hasTable = table !== undefined && table.columns.length > 0;
  const hasText = text.trim() !== '';
  const attachmentPaths = attachments ?? [];
  const [expanded, setExpanded] = useState(true);
  const activeTasks = useActiveTasks(taskStatus);
  const liveTask =
    taskId !== undefined && activeTasks.available
      ? activeTasks.tasks.find((item) => item.id === taskId)
      : undefined;
  const taskEnded = taskId !== undefined && activeTasks.available && liveTask === undefined;
  const resolvedTaskTitle = cleanText(liveTask?.title) ?? cleanText(taskTitle);
  const taskDisplayText =
    taskId === undefined
      ? undefined
      : resolvedTaskTitle === undefined
        ? taskId
        : `${resolvedTaskTitle} ${taskId}`;
  const taskTargetSessionId = sessionId ?? liveTask?.sessionId;

  const sessionState = useWorkspaces((state: WorkspaceSnapshot) =>
    resolveSessionState(state, sessionId),
  );
  const taskSessionState = useWorkspaces((state: WorkspaceSnapshot) =>
    resolveSessionState(state, taskTargetSessionId),
  );
  const readSessions = useSessions ?? FALLBACK_USE_SESSIONS;
  const rawSessionTitle = readSessions((state) => {
    if (sessionId === undefined) return undefined;
    const entry = state.byId[sessionId];
    return cleanText(entry?.title) ?? cleanText(entry?.displayTitle);
  });
  const resolvedSessionTitle =
    rawSessionTitle !== undefined && rawSessionTitle !== sessionId ? rawSessionTitle : undefined;
  const sessionDisplayText =
    sessionId === undefined
      ? undefined
      : resolvedSessionTitle === undefined
        ? sessionId
        : `${resolvedSessionTitle} ${sessionId}`;

  const canOpenSession = sessionState === 'active' && sessionId !== undefined;
  const canOpenTask =
    !taskEnded && taskSessionState === 'active' && taskTargetSessionId !== undefined;
  const toggleLabel = translate(t, expanded ? 'notify.collapse' : 'notify.expand');
  const labels = useMemo(
    () => ({
      code: { copyLabel: translate(t, 'notify.copy'), copiedLabel: translate(t, 'notify.copied') },
      footnotes: translate(t, 'notify.footnotes'),
    }),
    [t],
  );

  return (
    <section
      className="dsh-lark-notify"
      data-dsh-lark-notify-card=""
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div className="dsh-lark-notify-header">
        <button
          type="button"
          className="dsh-lark-notify-head"
          data-dsh-lark-notify-toggle=""
          aria-expanded={expanded}
          aria-label={toggleLabel}
          onClick={() => setExpanded((previous) => !previous)}
        >
          <span className="dsh-lark-notify-icon" aria-hidden>
            <IconPaperPlaneOutlineRegular size={14} />
          </span>
          {summary === undefined ? (
            <span className="dsh-lark-notify-title">{translate(t, 'notify.title')}</span>
          ) : (
            <span className="dsh-lark-notify-summary" data-dsh-lark-notify-summary="">
              {summary}
            </span>
          )}
          {statusBadge === undefined ? null : (
            <span className="dsh-lark-notify-status" data-dsh-lark-notify-status={status}>
              <Tag tone={statusBadge.tone}>{translate(t, statusBadge.key)}</Tag>
            </span>
          )}
          <IconChevronDownOutlineRegular size={12} className="dsh-lark-notify-toggle-icon" />
        </button>
        {taskDisplayText === undefined && sessionDisplayText === undefined ? null : (
          <div className="dsh-lark-notify-header-meta" data-dsh-lark-notify-header-meta="">
            {taskDisplayText === undefined || taskId === undefined ? null : (
              <div className="dsh-lark-notify-session" data-dsh-lark-notify-task="">
                <span className="dsh-lark-notify-session-label">{translate(t, 'notify.task')}</span>
                {canOpenTask ? (
                  <button
                    type="button"
                    className="dsh-lark-notify-session-link"
                    data-dsh-lark-notify-task-link=""
                    aria-label={`${translate(t, 'notify.openSession')} ${taskDisplayText}`}
                    title={taskDisplayText}
                    onClick={() => openSession(taskTargetSessionId)}
                  >
                    {taskDisplayText}
                  </button>
                ) : (
                  <span className="dsh-lark-notify-session-id" title={taskDisplayText}>
                    {taskDisplayText}
                  </span>
                )}
                {taskEnded ? (
                  <span className="dsh-lark-notify-ended" data-dsh-lark-notify-ended="">
                    <Tag tone="neutral">{translate(t, 'notify.ended')}</Tag>
                  </span>
                ) : null}
              </div>
            )}
            {sessionDisplayText === undefined || sessionId === undefined ? null : (
              <div className="dsh-lark-notify-session" data-dsh-lark-notify-session="">
                <span className="dsh-lark-notify-session-label">
                  {translate(t, 'notify.session')}
                </span>
                {canOpenSession ? (
                  <button
                    type="button"
                    className="dsh-lark-notify-session-link"
                    data-dsh-lark-notify-session-link=""
                    aria-label={`${translate(t, 'notify.openSession')} ${sessionDisplayText}`}
                    title={sessionDisplayText}
                    onClick={() => openSession(sessionId)}
                  >
                    {sessionDisplayText}
                  </button>
                ) : (
                  <span className="dsh-lark-notify-session-id" title={sessionDisplayText}>
                    {sessionDisplayText}
                  </span>
                )}
                {sessionState === 'archived' ? (
                  <span className="dsh-lark-notify-archived" data-dsh-lark-notify-archived="">
                    <Tag tone="neutral">{translate(t, 'notify.archived')}</Tag>
                  </span>
                ) : null}
              </div>
            )}
          </div>
        )}
      </div>
      {expanded && (hasHighlights || hasTable || hasText) ? (
        <div className="dsh-lark-notify-body" data-text-interaction-source="">
          {hasHighlights ? (
            <div
              className="dsh-lark-notify-highlights"
              data-dsh-lark-notify-highlights=""
              data-status={status ?? 'info'}
            >
              <MarkdownText text={highlights} labels={labels} variant="compact" />
            </div>
          ) : null}
          {hasTable ? (
            <div className="dsh-lark-notify-table-wrap" data-dsh-lark-notify-table="">
              <table className="dsh-lark-notify-table">
                <thead>
                  <tr>
                    {table.columns.map((col) => (
                      <th key={col.key}>{col.title}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {table.rows.map((row) => (
                    <tr key={table.columns.map((col) => String(row[col.key] ?? '')).join('\u001f')}>
                      {table.columns.map((col) => {
                        const cell = row[col.key];
                        return (
                          <td key={col.key} data-type={col.type ?? 'text'}>
                            {cell === undefined ? '' : String(cell)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {hasText ? <MarkdownText text={text} labels={labels} variant="compact" /> : null}
        </div>
      ) : null}
      {attachmentPaths.length === 0 ? null : (
        <footer className="dsh-lark-notify-meta" data-dsh-lark-notify-footer="">
          <div className="dsh-lark-notify-attachments" data-dsh-lark-notify-attachments="">
            <span className="dsh-lark-notify-session-label">
              {translate(t, 'notify.attachments')}
            </span>
            <span className="dsh-lark-notify-attachment-list">
              {attachmentPaths.map((path) => (
                <button
                  key={path}
                  type="button"
                  className="dsh-lark-notify-attachment-link"
                  data-dsh-lark-notify-attachment=""
                  title={path}
                  aria-label={`${translate(t, 'notify.openAttachment')} ${fileNameOf(path)}`}
                  disabled={openFile === undefined}
                  onClick={() => openFile?.(path)}
                >
                  {fileNameOf(path)}
                </button>
              ))}
            </span>
          </div>
        </footer>
      )}
    </section>
  );
}
