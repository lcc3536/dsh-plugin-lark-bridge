/**
 * lark-super-agent 的共享数据与服务接口。全局行实现服务，调度会话子行只依赖这些类型。
 */

import type { ModelSelection } from '@deepseek-ai/dsh-agent';

/** 任务类型：普通任务与复杂任务。 */
export const TASK_TYPES = ['common', 'complex'] as const;

/** 任务类型。 */
export type TaskType = (typeof TASK_TYPES)[number];

/** 未结束任务的状态。 */
export type TaskStatus = 'in_progress' | 'waiting_user' | 'failed';

/** 任务归档的原因。 */
export const END_REASONS = [
  'completed',
  'cancelled',
  'unmanaged',
  'session_archived',
  'session_missing',
  'idle_archived',
] as const;

/** 任务归档的原因。 */
export type EndReason = (typeof END_REASONS)[number];

/** 任务关联的一条用户消息。 */
export interface TaskMessage {
  readonly messageId?: string;
  readonly text: string;
  readonly time: string;
}

/** 一条未归档任务；一个任务对应一个被管理会话。 */
export interface Task {
  readonly id: string;
  title: string;
  status: TaskStatus;
  /** 对应的被管理会话。 */
  readonly sessionId: string;
  /** 会话所在工作区；手动管理且无工作区时为 null。 */
  workspaceId: string | null;
  /** 会话工作目录。 */
  cwd: string;
  /** 已存档报告，按存档顺序。 */
  reportIds: string[];
  /** 已成功投递给调度会话的报告。 */
  deliveredReportIds: string[];
  messages: TaskMessage[];
  /** 触发该任务的飞书私聊根消息 message_id（用于 P2P Thread 长期挂载）。 */
  rootMessageId?: string;
  /** 飞书 P2P Thread 标识（omt_xxx）；首次收到 Thread 内回复时回写。 */
  threadId?: string;
  /** 累计执行轮次（跨重启/唤醒保留）。 */
  turns?: number;
  /** 累计估算花费（人民币元，跨重启/唤醒保留）。 */
  cumulativeCostCny?: number;
  /** 最近一次使用的模型标识（跨重启/唤醒保留）。 */
  lastModel?: string;
  /** 最近一次使用的推理级别（跨重启/唤醒保留）。 */
  lastReasoningEffort?: string;
  readonly createdAt: string;
  updatedAt: string;
}

/** 一个可派发工作区的笔记。 */
export interface WorkspaceNote {
  readonly workspaceId: string;
  summary: string;
  keywords: string[];
  notes: string;
  updatedAt: string;
}

/** 新建任务的参数。 */
export interface CreateTaskInput {
  title: string;
  sessionId: string;
  workspaceId: string | null;
  cwd: string;
  message: { text: string; messageId?: string };
  rootMessageId?: string;
  threadId?: string;
}

/** 修改任务的参数。 */
export interface UpdateTaskInput {
  taskId: string;
  status?: TaskStatus;
  title?: string;
  rootMessageId?: string;
  addMessage?: { text: string; messageId?: string };
  threadId?: string;
  turns?: number;
  cumulativeCostCny?: number;
  lastModel?: string;
  lastReasoningEffort?: string;
}

/** 上报类型：进度与提问。上报不结束任务。 */
export const REPORT_KINDS = ['progress', 'question'] as const;

/** 上报类型。 */
export type ReportKind = (typeof REPORT_KINDS)[number];

/** 上报来源；保留 `ask_intercept` 以兼容历史报告。 */
export type ReportOrigin = 'send_report' | 'turn_end' | 'ask_intercept';

/** 调用会话的最小句柄；`header.cwd` 是会话创建目录，当前目录由宿主工作目录投影记录。 */
export interface CallerSessionLike {
  header?: { cwd?: string };
}

/** 上报参数。 */
export interface SendReportInput {
  kind: ReportKind;
  text?: string;
  files?: string[];
  desc?: string;
}

/** 上报结果；未存档时没有报告标识与路径。 */
export interface SendReportResult {
  reportId?: string;
  /** 被管理任务；没有工作区时省略。 */
  taskId?: string;
  reportPath?: string;
  delivered: boolean;
  /** 未送达原因：`no_workspace`、`create_failed`、`delivery_failed`。 */
  reason?: string;
  warning?: string;
}

/** lark-bridge 的桥接状态。 */
export interface BridgeState {
  sessionId: string | null;
  workspaceRoot: string | null;
}

/** 恢复会话的参数。 */
export interface RestoreSessionOptions {
  /** 恢复后是否重新置顶。 */
  pin: boolean;
}

/** 恢复会话的结果。 */
export interface RestoreSessionResult {
  readonly sessionId: string;
  /** 恢复的任务；没有恢复时省略。 */
  taskId?: string;
  /** 是否恢复了归档任务。 */
  taskRestored: boolean;
  /** 是否已重新置顶。 */
  pinned: boolean;
  /** 部分成功的说明。 */
  warning?: string;
}

/** 接管会话后的补发入口；由被管理会话能力实现。 */
export interface TakeoverReporter {
  /** 补发会话最后轮次的文本；是否上报由实现按轮次条件判定。 */
  catchUp(sessionId: string, taskId: string): Promise<void>;
  /** 判断会话是否仍有进行中的轮次或判定链。 */
  isBusy?(sessionId: string): boolean;
}

/** 笔记与上报服务。 */
export interface LarkSuperAgentService {
  /** 按任务类型（省略时取默认任务类型）读取新建任务会话时使用的模型；未配置时返回 undefined。 */
  readonly taskModel: (taskType?: TaskType) => ModelSelection | undefined;
  /** 按任务类型（省略时取默认任务类型）读取新建任务会话时使用的预设；未配置时返回空串。 */
  readonly taskPreset: (taskType?: TaskType) => string;
  /** 读取调度会话 id；读取失败时返回 null。 */
  bridgeSessionId(): Promise<string | null>;
  /** 读取会话的未结束任务；未配置调度工作区或会话未被管理时返回 undefined。 */
  managedTask(sessionId: string): Promise<Task | undefined>;
  createTask(input: CreateTaskInput): Promise<{ taskId: string }>;
  /** 任务建立后通知监听者；用于结束该会话等待中的提问。 */
  setManagedSessionListener(listener: (sessionId: string) => void): void;
  /** 设置接管后的补发入口；由被管理会话能力在加载时设置。 */
  setTakeoverReporter(reporter: TakeoverReporter): void;
  /** 校验工作区可派发：已在宿主注册且已有工作区笔记。 */
  assertDispatchable(workspaceId: string, messageId?: string): Promise<void>;
  /** 为一个已有会话建立任务，使其成为被管理会话。 */
  manageSession(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; taskId: string; title: string }>;
  updateTask(input: UpdateTaskInput): Promise<{ taskId: string; status: TaskStatus }>;
  /** 归档任务并记录结束原因。 */
  endTask(taskId: string, endReason: EndReason): Promise<{ taskId: string }>;
  /** 结束会话已归档或不存在的任务。 */
  pruneTasks(): Promise<{ ended: number }>;
  /** 解除归档，恢复因归档结束的任务，并按需重新置顶。 */
  restoreSession(sessionId: string, options: RestoreSessionOptions): Promise<RestoreSessionResult>;
  /** 按任务标识恢复已归档任务（无论结束原因），若其会话已归档则一并解除归档。 */
  restoreArchivedTask(
    taskId: string,
    options?: { readonly threadId?: string },
  ): Promise<{ taskId: string; sessionId: string }>;
  /** 静默归档空闲任务（先调底层安全归档，再以 idle_archived 结案，不写入归档通知）。 */
  archiveTaskSilently?(taskId: string, sessionId: string): Promise<void>;
  /** 判断会话当前是否处于活跃状态（运行中 Agent/子代理或挂起自动上报判定链）。 */
  isSessionBusy?(sessionId: string): boolean;
  setWorkspaceNote(input: {
    workspaceId: string;
    summary: string;
    keywords: string[];
    notes?: string;
  }): Promise<{ workspaceId: string; created: boolean }>;
  removeWorkspaceNote(workspaceId: string): Promise<{ workspaceId: string; removed: boolean }>;
  /** 存档并投递一份上报；调用方必须已被管理。`callerSession` 由工具层提供，用于解析相对附件路径。 */
  sendReport(
    input: SendReportInput,
    callerSessionId: string,
    origin?: ReportOrigin,
    callerSession?: CallerSessionLike,
  ): Promise<SendReportResult>;
  /** 为被管理会话追加一条任务日志；会话未被管理或任务已结束时丢弃。 */
  appendTaskLog(
    sessionId: string,
    input: { seq: number; type: 'user_message' | 'user_stop' | 'user_restart'; text: string },
  ): Promise<'written' | 'duplicate' | 'dropped'>;
  /** 读取调度工作区根与未结束任务，供任务日志注入。 */
  taskLogContext(): Promise<{ root: string; tasks: Task[] }>;
  /** 为被管理会话投递轮次失败通知。 */
  notifyFailure(sessionId: string, error: unknown): Promise<void>;
  /** 通知调度会话某个被管理会话已被归档。 */
  notifyArchived(sessionId: string): Promise<void>;
}

/** 调用工具时的最小 Agent 结构。 */
export interface AgentExecution {
  agent?: { session?: { id?: string } };
}

/** 宿主工作区注册表的最小结构。 */
export interface WorkspaceRegistryLike {
  list?(): Iterable<{ id: unknown; path: string }>;
  workspaces?(): Iterable<{ id: unknown; path: string }>;
  entries?(): Iterable<{ id: unknown; path: string }>;
  archivedSessionIds?: readonly string[];
  archiveSession?(id: string, options?: { stopActivity?: boolean }): Promise<unknown> | unknown;
  unarchiveSession?(id: string): Promise<unknown> | unknown;
  pinSession?(id: string): Promise<unknown> | unknown;
}
