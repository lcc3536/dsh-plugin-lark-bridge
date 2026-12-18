/**
 * lark-super-agent 的服务实现：任务台账、上报存档、被管理会话判定与调度会话投递。
 * 全局行装配一次，被管理会话能力与调度会话工具共用。
 */

import { join, resolve } from 'node:path';
import type { ModelSelection } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { type SteeringAgent, settleSteering } from '../steering.ts';
import type { Context } from '../types.ts';
import { toHostWorkspacePath } from '../workspace-path.ts';
import type {
  BridgeState,
  CallerSessionLike,
  CreateTaskInput,
  EndReason,
  LarkSuperAgentService,
  ReportKind,
  ReportOrigin,
  RestoreSessionOptions,
  RestoreSessionResult,
  SendReportInput,
  SendReportResult,
  TakeoverReporter,
  Task,
  TaskType,
  UpdateTaskInput,
  WorkspaceRegistryLike,
} from './api.ts';
import { appendArchiveNotice, removeArchiveNotices } from './archive-notices.ts';
import {
  type TaskSnapshotRef,
  taskSessionFailure,
  taskSessionMessage,
  type UnreadReportRef,
} from './blocks.ts';
import { readBridgeState } from './bridge.ts';
import { findTaskBySession, isoTime, NotesStore } from './notes.ts';
import { workspaceRelative } from './paths.ts';
import {
  type ArchivedReport,
  type DeliveryOutcome,
  ReportStore,
  validateReportInput,
} from './reports.ts';
import { appendTaskLogEntry } from './task-log.ts';

export { readBridgeState } from './bridge.ts';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'lark-super-agent': {
      kind: 'lark-super-agent';
    };
  }
}

interface SessionLike {
  id?: string;
  /** 会话创建目录；会话当前目录由宿主的 workingDirectory 投影记录。 */
  header?: { cwd?: string };
  running?: boolean;
}

/** 宿主工作目录服务的最小接口：读取会话当前工作目录。 */
interface WorkingDirectoryLike {
  get(session: SessionLike): string;
}

export interface AgentLike {
  session?: SessionLike;
  /** 会话的首条用户消息文本，用于手动管理时填充任务首条消息。 */
  firstUserText?: string;
  steer?(message: unknown): unknown;
  /** 轮次结束兜底所需；缺失时不做兜底。 */
  status?: string;
  inbox?: SteeringAgent['inbox'];
  followup?(message: never): unknown;
}

interface SessionControllerLike {
  resolveAgent(
    sessionId: string,
  ): Promise<
    | { agent: AgentLike; error?: never }
    | { error: Error; agent?: never }
    | AgentLike
    | null
    | undefined
  >;
}

interface SessionQueryLike {
  listSessions?(): Promise<readonly unknown[]>;
  readTitleSnapshots?(ids: readonly string[]): Promise<
    readonly {
      sessionId: string;
      status: string;
      value?: { title?: { title?: string } };
    }[]
  >;
}

/** 宿主会话标题服务的最小接口：读取会话日志中的最新标题。 */
interface SessionTitleLike {
  get(session: unknown): { title?: unknown } | undefined;
}

interface AgentsLike {
  get(sessionId: string): AgentLike | undefined;
}

/** 服务所需的宿主最小上下文；实际 Context 可直接传入。 */
export interface ContextLike {
  get: Context['get'];
  logger?: {
    warn?(...args: unknown[]): void;
    info?(...args: unknown[]): void;
  };
}

export interface SuperAgentServiceOptions {
  /** 按任务类型（省略时取默认任务类型）读取任务会话模型的实时值；缺省时视为未配置。 */
  taskModel?: (taskType?: TaskType) => ModelSelection | undefined;
  /** 按任务类型（省略时取默认任务类型）读取任务会话预设的实时值；缺省时视为未配置。 */
  taskPreset?: (taskType?: TaskType) => string;
  home?: string;
  now?: () => Date;
  taskId?: (date: Date) => string;
  reportId?: (date: Date) => string;
  /** 转换调度工作区路径时使用的平台；缺省为当前平台。 */
  platform?: NodeJS.Platform;
  /** 新建调度会话；由桥接会话管理器提供。 */
  ensureDispatchSession?: (workspaceRoot: string) => Promise<{ sessionId: string }>;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(error);
}

/** 读取会话表层第一条用户消息的文本。 */
function firstUserText(agent: AgentLike | undefined): string | undefined {
  const session = agent?.session as
    | {
        surface?: { nodes?: Iterable<number> };
        eventAt?(seq: number): { type: string; data?: unknown } | undefined;
      }
    | undefined;
  const nodes = session?.surface?.nodes;
  if (nodes === undefined || typeof session?.eventAt !== 'function') return undefined;
  for (const seq of nodes) {
    const event = session.eventAt(seq);
    if (event?.type !== 'user/message') continue;
    const content = (event.data as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return undefined;
    const text = content
      .flatMap((block) =>
        isRecord(block) && block.type === 'text' && typeof block.text === 'string'
          ? [block.text]
          : [],
      )
      .join('\n')
      .trim();
    return text === '' ? undefined : text;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 把会话标题折叠为单行；空白标题返回 undefined。 */
function normalizeSessionTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const title = value.replace(/\s*[\r\n]+\s*/g, ' ').trim();
  return title === '' ? undefined : title;
}

/** 会话未被管理时 send_report 的错误。 */
export const NOT_MANAGED_ERROR =
  'send_report is only available in a session managed by the dispatch session';

/** 投递失败原因：创建调度会话失败，或投递本身失败。 */
class DeliveryError extends Error {
  readonly reason: 'create_failed' | 'delivery_failed';

  constructor(reason: 'create_failed' | 'delivery_failed', message: string) {
    super(message);
    this.name = 'DeliveryError';
    this.reason = reason;
  }
}

/** 宿主用 `session/not-found` 表示会话不存在。 */
function isSessionNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ((error as { code?: unknown }).code === 'session/not-found') return true;
  return /session\b.*\bnot found/i.test(errorMessage(error));
}

/** 按任务合并未读编号。 */
function groupByTask(
  entries: readonly UnreadReportRef[],
): { taskId: string; reportIds: string[] }[] {
  const byTask = new Map<string, string[]>();
  for (const entry of entries) {
    const list = byTask.get(entry.taskId) ?? [];
    list.push(entry.reportId);
    byTask.set(entry.taskId, list);
  }
  return [...byTask].map(([taskId, reportIds]) => ({ taskId, reportIds }));
}

/** 任务快照条目。 */
function taskSnapshot(task: Task): TaskSnapshotRef {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    workspaceId: task.workspaceId,
    sessionId: task.sessionId,
  };
}

/** lark-super-agent 的任务、上报与失败通知服务。 */
export class SuperAgentService implements LarkSuperAgentService {
  /** 按任务类型（省略时取默认任务类型）读取任务会话模型的实时值；未配置时返回 undefined。 */
  readonly taskModel: (taskType?: TaskType) => ModelSelection | undefined;
  /** 按任务类型（省略时取默认任务类型）读取任务会话预设的实时值；未配置时返回空串。 */
  readonly taskPreset: (taskType?: TaskType) => string;
  private readonly ctx: ContextLike;
  private readonly options: SuperAgentServiceOptions;
  /** 任务建立后的监听；由被管理会话能力设置。 */
  private managedListener: ((sessionId: string) => void) | undefined;
  /** 接管后的补发入口；由被管理会话能力设置。 */
  private takeoverReporter: TakeoverReporter | undefined;
  /** 按工作区串行的投递链。 */
  private readonly deliveryChains = new Map<string, Promise<unknown>>();
  /** 按任务标识去重串行的归档恢复链。 */
  private readonly restoringTasks = new Map<
    string,
    Promise<{ taskId: string; sessionId: string }>
  >();
  /** 正在执行静默自动归档的会话集合，用于绕过 archive-notices.json 与二次结案。 */
  private readonly silentArchiving = new Set<string>();

  constructor(ctx: ContextLike, options: SuperAgentServiceOptions = {}) {
    this.ctx = ctx;
    this.options = options;
    this.taskModel = options.taskModel ?? (() => undefined);
    this.taskPreset = options.taskPreset ?? (() => '');
  }

  /** 读取桥接状态，并把 Linux 风格的调度工作区转换为当前平台的原生路径。 */
  private async bridgeState(): Promise<BridgeState> {
    const state = await readBridgeState(this.options.home);
    if (state.workspaceRoot === null) return state;
    return {
      ...state,
      workspaceRoot: toHostWorkspacePath(state.workspaceRoot, this.options.platform),
    };
  }

  private async storageRoot(): Promise<string> {
    const state = await this.bridgeState();
    if (state.workspaceRoot === null) {
      throw new Error('lark-bridge has no workspaceRoot; configure the dispatch workspace first');
    }
    return state.workspaceRoot;
  }

  private notes(root: string): NotesStore {
    return new NotesStore(root, {
      ...(this.options.now === undefined ? {} : { now: this.options.now }),
      ...(this.options.taskId === undefined ? {} : { taskId: this.options.taskId }),
    });
  }

  /** 读取调度会话 id；读取失败时返回 null。 */
  async bridgeSessionId(): Promise<string | null> {
    try {
      return (await this.bridgeState()).sessionId;
    } catch {
      return null;
    }
  }

  /** 读取会话对应的未结束任务；会话未被管理时返回 undefined。 */
  async managedTask(sessionId: string): Promise<Task | undefined> {
    if (sessionId.trim() === '') return undefined;
    const { workspaceRoot } = await this.bridgeState();
    if (workspaceRoot === null) return undefined;
    return findTaskBySession(await this.notes(workspaceRoot).listTasks(), sessionId);
  }

  /** 校验工作区可派发：已在宿主注册且已有工作区笔记。 */
  async assertDispatchable(workspaceId: string, messageId?: string): Promise<void> {
    this.registeredWorkspace(workspaceId);
    const store = this.notes(await this.storageRoot());
    const notes = await store.listWorkspaces();
    if (!notes.some((note) => note.workspaceId === workspaceId)) {
      throw new Error(`workspace ${workspaceId} has no note in workspaces.json`);
    }
    if (messageId) NotesStore.assertRootAvailable(await store.listTasks(), messageId);
  }

  /** 为一个已有会话建立任务；已管理或不存在时返回错误。 */
  async manageSession(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; taskId: string; title: string }> {
    const id = sessionId.trim();
    if (id === '') throw new Error('session_manage needs a session id');
    const state = await this.bridgeState();
    if (state.sessionId !== null && id === state.sessionId) {
      throw new Error('the dispatch session cannot be managed');
    }
    if ((await this.managedTask(id)) !== undefined) {
      throw new Error(`session ${id} is already managed`);
    }
    const controller = this.ctx.get('sessionController') as SessionControllerLike | undefined;
    if (controller === undefined || typeof controller.resolveAgent !== 'function') {
      throw new Error('sessionController is unavailable; cannot read the session');
    }
    const resolved = await controller.resolveAgent(id);
    signal?.throwIfAborted();
    if (resolved === null || resolved === undefined) {
      throw new Error(`session ${id} does not exist`);
    }
    if ('error' in resolved && resolved.error !== undefined) throw resolved.error;
    const agent = 'agent' in resolved ? resolved.agent : resolved;
    const title = this.sessionTitleOf(agent?.session) ?? id;
    const cwd = this.sessionDirectory(agent?.session) ?? this.fallbackDirectory(id);
    const first = firstUserText(agent);
    const { taskId } = await this.createTask({
      title,
      sessionId: id,
      workspaceId: this.workspaceOf(cwd),
      cwd,
      message: { text: first ?? title },
    });
    await this.reportTakeover(id, taskId);
    return { sessionId: id, taskId, title };
  }

  /** 读取会话的最新标题；服务缺失或没有标题时返回 undefined。 */
  private sessionTitleOf(session: AgentLike['session']): string | undefined {
    if (session === undefined) return undefined;
    const service = this.ctx.get('sessionTitle') as SessionTitleLike | undefined;
    return normalizeSessionTitle(service?.get?.(session)?.title);
  }

  /** 按工作目录匹配已注册工作区；没有匹配时返回 null。 */
  private workspaceOf(cwd: string): string | null {
    const registry = this.ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined;
    const list = registry?.list ?? registry?.workspaces ?? registry?.entries;
    if (registry === undefined || list === undefined) return null;
    const target = cwd.replaceAll('\\', '/').toLowerCase();
    for (const workspace of list.call(registry)) {
      if (typeof workspace.path !== 'string') continue;
      const path = workspace.path.replaceAll('\\', '/').toLowerCase();
      if (path === target && typeof workspace.id === 'string') return workspace.id;
    }
    return null;
  }

  async createTask(input: CreateTaskInput): Promise<{ taskId: string }> {
    const result = await this.notes(await this.storageRoot()).createTask(input);
    this.managedListener?.(input.sessionId);
    return result;
  }

  /** 任务建立后通知监听者；由被管理会话能力在加载时设置。 */
  setManagedSessionListener(listener: (sessionId: string) => void): void {
    this.managedListener = listener;
  }

  /** 设置接管后的补发入口；由被管理会话能力在加载时设置。 */
  setTakeoverReporter(reporter: TakeoverReporter): void {
    this.takeoverReporter = reporter;
  }

  /** 接管后补发最后轮次文本；失败只写日志，接管结果不变。 */
  private async reportTakeover(sessionId: string, taskId: string): Promise<void> {
    try {
      await this.takeoverReporter?.catchUp(sessionId, taskId);
    } catch (error) {
      this.ctx.logger?.warn?.('lark-super-agent: takeover report failed', error);
    }
  }

  async updateTask(input: UpdateTaskInput): Promise<{ taskId: string; status: Task['status'] }> {
    return this.notes(await this.storageRoot()).updateTask(input);
  }

  async endTask(taskId: string, endReason: EndReason): Promise<{ taskId: string }> {
    return this.notes(await this.storageRoot()).endTask(taskId, endReason);
  }

  /** 结束会话已归档或不存在的任务。 */
  async pruneTasks(): Promise<{ ended: number }> {
    const root = await this.storageRoot();
    const tasks = await this.notes(root).listTasks();
    if (tasks.length === 0) return { ended: 0 };
    const registry = this.ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined;
    const archived = new Set<string>(registry?.archivedSessionIds ?? []);
    const query = this.ctx.get('sessionQuery') as SessionQueryLike | undefined;
    if (typeof query?.listSessions !== 'function') return { ended: 0 };
    const present = new Set<string>();
    try {
      const records = await query.listSessions();
      for (const record of records) {
        if (!isRecord(record)) continue;
        if (record.live === false && record.persisted === false) continue;
        const header = isRecord(record.header) ? record.header : record;
        if (typeof header.id === 'string') present.add(header.id);
      }
    } catch {
      return { ended: 0 };
    }
    return this.notes(root).pruneTasks(present, archived);
  }

  /** 解除归档，恢复因归档结束的任务，并按需重新置顶。 */
  async restoreSession(
    sessionId: string,
    options: RestoreSessionOptions,
  ): Promise<RestoreSessionResult> {
    const id = sessionId.trim();
    if (id === '') throw new Error('session_restore needs a session id');
    const registry = this.ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined;
    if (registry === undefined) throw new Error('workspaceRegistry is unavailable');
    if (typeof registry.unarchiveSession !== 'function') {
      throw new Error('workspaceRegistry cannot unarchive sessions');
    }
    const archived = new Set<string>(registry.archivedSessionIds ?? []);
    if (!archived.has(id)) throw new Error(`session ${id} is not archived`);
    await registry.unarchiveSession(id);

    const warnings: string[] = [];
    let taskId: string | undefined;
    let taskRestored = false;
    try {
      const notes = this.notes(await this.storageRoot());
      const latest = await notes.latestArchivedTask(id);
      if (latest === undefined) {
        warnings.push('no archived task was found for the session');
      } else if (latest.endReason !== 'session_archived') {
        warnings.push(`its archived task ended with ${latest.endReason}, so it was not restored`);
      } else if (findTaskBySession(await notes.listTasks(), id) !== undefined) {
        warnings.push(
          'the session already has an unfinished task; the archived task was not restored',
        );
      } else {
        const restoredId = (await notes.restoreTask(latest)).taskId;
        taskId = restoredId;
        taskRestored = true;
        try {
          await removeArchiveNotices(
            await this.storageRoot(),
            (notice) => notice.taskId === restoredId,
          );
        } catch (error) {
          warnings.push(`removing its archive notice failed: ${errorMessage(error)}`);
        }
      }
    } catch (error) {
      warnings.push(`restoring its task failed: ${errorMessage(error)}`);
    }

    let pinned = false;
    if (options.pin) {
      try {
        if (typeof registry.pinSession !== 'function') {
          throw new Error('workspaceRegistry cannot pin sessions');
        }
        await registry.pinSession(id);
        pinned = true;
      } catch (error) {
        warnings.push(`pinning the session failed: ${errorMessage(error)}`);
      }
    }
    return {
      sessionId: id,
      ...(taskId === undefined ? {} : { taskId }),
      taskRestored,
      pinned,
      ...(warnings.length === 0 ? {} : { warning: warnings.join('; ') }),
    };
  }

  /** 按任务标识自动恢复已归档任务（无论结束原因），若其会话已归档则一并解除归档。 */
  async restoreArchivedTask(
    taskId: string,
    options?: { readonly threadId?: string },
  ): Promise<{ taskId: string; sessionId: string }> {
    const id = taskId.trim();
    if (id === '') throw new Error('restoreArchivedTask needs a task id');
    const inflight = this.restoringTasks.get(id);
    if (inflight !== undefined) return inflight;
    const job = this.doRestoreArchivedTask(id, options).finally(() => {
      if (this.restoringTasks.get(id) === job) this.restoringTasks.delete(id);
    });
    this.restoringTasks.set(id, job);
    return job;
  }

  /** 单次归档恢复实现：幂等检查、底层会话存在性校验、解除归档、迁回台账与 threadId 补写。 */
  private async doRestoreArchivedTask(
    id: string,
    options?: { readonly threadId?: string },
  ): Promise<{ taskId: string; sessionId: string }> {
    const root = await this.storageRoot();
    const notes = this.notes(root);
    const threadId = options?.threadId?.trim() ?? '';
    const archivedTask = await notes.readArchivedTaskById(id);
    if (archivedTask === undefined) {
      // 并发或重入场景下若已被恢复到活跃台账，直接幂等返回。
      const activeTasks = await notes.listTasks();
      const existing = activeTasks.find((item) => item.id === id);
      if (existing !== undefined) {
        if (threadId !== '' && existing.threadId !== threadId) {
          await notes.updateTask({ taskId: existing.id, threadId }).catch(() => undefined);
        }
        return { taskId: existing.id, sessionId: existing.sessionId };
      }
      throw new Error(`archived task not found: ${id}`);
    }

    // 恢复前校验底层 Session 存在性，防止把已物理删除的会话还原为僵尸活跃任务。
    const registry = this.ctx.get('workspaceRegistry') as
      | (WorkspaceRegistryLike & {
          query?(): Iterable<unknown>;
          archiveSession?(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>;
        })
      | undefined;
    const archivedSessions = new Set<string>(registry?.archivedSessionIds ?? []);
    const persistence = this.ctx.get('sessionPersistence') as
      | { open?(sessionId: string, mode: 'read'): Promise<{ close(): Promise<void> }> }
      | undefined;
    if (typeof persistence?.open === 'function') {
      let handle: { close(): Promise<void> } | undefined;
      try {
        handle = await persistence.open(archivedTask.sessionId, 'read');
      } catch (error) {
        throw new Error(
          `session not found for archived task ${id} (${archivedTask.sessionId}): ${errorMessage(error)}`,
        );
      } finally {
        await handle?.close().catch(() => undefined);
      }
    } else if (
      typeof registry?.query === 'function' &&
      !archivedSessions.has(archivedTask.sessionId)
    ) {
      const present = new Set<string>();
      for (const record of registry.query()) {
        if (isRecord(record) && typeof record.id === 'string') present.add(record.id);
      }
      if (!present.has(archivedTask.sessionId)) {
        throw new Error(`session not found for archived task ${id}: ${archivedTask.sessionId}`);
      }
    }

    if (archivedSessions.has(archivedTask.sessionId)) {
      if (typeof registry?.unarchiveSession !== 'function') {
        throw new Error('workspaceRegistry cannot unarchive sessions');
      }
      await registry.unarchiveSession(archivedTask.sessionId);
    }
    const restored = await notes.restoreTask(archivedTask);
    if (threadId !== '' && archivedTask.threadId !== threadId) {
      await notes.updateTask({ taskId: restored.taskId, threadId }).catch(() => undefined);
    }
    try {
      await removeArchiveNotices(root, (notice) => notice.taskId === restored.taskId);
    } catch {
      // 清理归档通知失败不影响任务恢复主流程。
    }
    return { taskId: restored.taskId, sessionId: archivedTask.sessionId };
  }

  /** 判断会话当前是否活跃（运行中 Agent 或挂起的自动上报判定链/子代理）。 */
  isSessionBusy(sessionId: string): boolean {
    const agent = this.agent(sessionId) as { readonly status?: unknown } | undefined;
    if (agent?.status === 'running') return true;
    return this.takeoverReporter?.isBusy?.(sessionId) === true;
  }

  /**
   * 静默归档空闲任务：
   * 先标记 `silentArchiving` 绕过 `archive-notices.json`，再走 DSH `archiveSession(id, { stopActivity: false })`
   * 底层安全校验，最后以 `idle_archived` 写入台账归档。
   */
  async archiveTaskSilently(taskId: string, sessionId: string): Promise<void> {
    const registry = this.ctx.get('workspaceRegistry') as
      | (WorkspaceRegistryLike & {
          archiveSession?(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>;
        })
      | undefined;
    const archivedSessions = new Set<string>(registry?.archivedSessionIds ?? []);
    this.silentArchiving.add(sessionId);
    try {
      // 半成功恢复：若上次 archiveSession 已完成但 endTask 失败，本次跳过重复归档直接补写台账。
      if (!archivedSessions.has(sessionId)) {
        if (typeof registry?.archiveSession !== 'function') {
          throw new Error('workspaceRegistry cannot archive sessions');
        }
        await registry.archiveSession(sessionId, { stopActivity: false });
      }
      await this.endTask(taskId, 'idle_archived');
    } finally {
      this.silentArchiving.delete(sessionId);
    }
  }

  /** 校验工作区在宿主注册表中存在。 */
  registeredWorkspace(workspaceId: string): { id: unknown; path: string } {
    const registry = this.ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined;
    if (registry === undefined) throw new Error('workspaceRegistry is unavailable');
    const list = registry.list ?? registry.workspaces ?? registry.entries;
    if (list === undefined) throw new Error('workspaceRegistry cannot list workspaces');
    for (const workspace of list.call(registry)) {
      if (workspace.id === workspaceId) {
        if (typeof workspace.path !== 'string' || workspace.path.trim() === '') {
          throw new Error(`registered workspace ${workspaceId} has no valid path`);
        }
        return workspace;
      }
    }
    throw new Error(`workspace ${workspaceId} is not registered in DSH`);
  }

  async setWorkspaceNote(input: {
    workspaceId: string;
    summary: string;
    keywords: string[];
    notes?: string;
  }): Promise<{ workspaceId: string; created: boolean }> {
    this.registeredWorkspace(input.workspaceId);
    return this.notes(await this.storageRoot()).setWorkspaceNote(input);
  }

  async removeWorkspaceNote(workspaceId: string) {
    return this.notes(await this.storageRoot()).removeWorkspaceNote(workspaceId);
  }

  private async resolveDispatchAgent(state: BridgeState): Promise<AgentLike> {
    if (state.sessionId === null) throw new Error('lark-bridge has no dispatch sessionId');
    const controller = this.ctx.get('sessionController') as SessionControllerLike | undefined;
    if (controller === undefined || typeof controller.resolveAgent !== 'function') {
      throw new Error('sessionController is unavailable; cannot reach the dispatch session');
    }
    const resolved = await controller.resolveAgent(state.sessionId);
    if (resolved === null || resolved === undefined) {
      throw new Error(`dispatch session is unavailable: ${state.sessionId}`);
    }
    if ('error' in resolved && resolved.error !== undefined) throw resolved.error;
    const agent = 'agent' in resolved ? resolved.agent : resolved;
    if (agent === undefined || typeof agent.steer !== 'function') {
      throw new Error(`dispatch agent cannot accept messages: ${state.sessionId}`);
    }
    return agent;
  }

  private async deliver(agent: AgentLike, block: string): Promise<void> {
    const message = createUserMessage({
      content: [{ type: 'text', text: block }],
      source: { kind: 'lark-super-agent' },
    });
    await agent.steer?.(message);
    if (agent.status === undefined || agent.inbox === undefined || agent.followup === undefined) {
      return;
    }
    await settleSteering(agent as SteeringAgent, message, {
      warn: (text) => this.ctx.logger?.warn?.(`lark-super-agent: ${text}`),
    });
  }

  /** 读取已归档会话标识。 */
  private async archivedSessions(): Promise<Set<string>> {
    const registry = this.ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined;
    return new Set(registry?.archivedSessionIds ?? []);
  }

  /** 解析一个会话；区分不存在、解析失败与可用 agent。 */
  private async resolveSession(
    sessionId: string,
  ): Promise<
    { kind: 'agent'; agent: AgentLike } | { kind: 'missing' } | { kind: 'error'; error: unknown }
  > {
    const controller = this.ctx.get('sessionController') as SessionControllerLike | undefined;
    if (controller === undefined || typeof controller.resolveAgent !== 'function') {
      return { kind: 'error', error: new Error('sessionController is unavailable') };
    }
    try {
      const resolved = await controller.resolveAgent(sessionId);
      if (resolved === null || resolved === undefined) return { kind: 'missing' };
      if ('error' in resolved && resolved.error !== undefined) {
        return isSessionNotFound(resolved.error)
          ? { kind: 'missing' }
          : { kind: 'error', error: resolved.error };
      }
      const agent = 'agent' in resolved ? resolved.agent : resolved;
      if (agent === undefined) return { kind: 'missing' };
      return { kind: 'agent', agent };
    } catch (error) {
      return isSessionNotFound(error) ? { kind: 'missing' } : { kind: 'error', error };
    }
  }

  /** 取当前或新建的调度会话；归档按不存在处理。 */
  private async dispatchTarget(
    state: BridgeState,
    root: string,
  ): Promise<{ agent: AgentLike; sessionId: string; created: boolean }> {
    const archived = await this.archivedSessions();
    const sessionId = state.sessionId;
    if (sessionId !== null && !archived.has(sessionId)) {
      const resolved = await this.resolveSession(sessionId);
      if (resolved.kind === 'agent') {
        if (typeof resolved.agent.steer !== 'function') {
          throw new DeliveryError(
            'delivery_failed',
            `dispatch agent cannot accept messages: ${sessionId}`,
          );
        }
        return { agent: resolved.agent, sessionId, created: false };
      }
      if (resolved.kind === 'error') {
        throw new DeliveryError(
          'delivery_failed',
          `dispatch session is unavailable: ${errorMessage(resolved.error)}`,
        );
      }
    }
    return this.createDispatchTarget(root);
  }

  /** 新建调度会话并复核桥接状态。 */
  private async createDispatchTarget(
    root: string,
  ): Promise<{ agent: AgentLike; sessionId: string; created: boolean }> {
    const ensure = this.options.ensureDispatchSession;
    if (ensure === undefined) {
      throw new DeliveryError('create_failed', 'no dispatch session and no way to create one');
    }
    let createdId: string;
    try {
      createdId = (await ensure(root)).sessionId;
    } catch (error) {
      throw new DeliveryError('create_failed', errorMessage(error));
    }
    const latest = await this.bridgeState();
    const sessionId = latest.sessionId ?? createdId;
    if (sessionId.trim() === '') {
      throw new DeliveryError('create_failed', 'dispatch session creation returned no session id');
    }
    const resolved = await this.resolveSession(sessionId);
    if (resolved.kind !== 'agent') {
      throw new DeliveryError(
        'create_failed',
        `dispatch session ${sessionId} is unavailable after creation`,
      );
    }
    return { agent: resolved.agent, sessionId, created: true };
  }

  /** 列出全部任务的未读报告。 */
  private unreadReports(root: string, tasks: readonly Task[]): UnreadReportRef[] {
    const entries: UnreadReportRef[] = [];
    for (const task of tasks) {
      const delivered = new Set(task.deliveredReportIds);
      for (const reportId of task.reportIds) {
        if (delivered.has(reportId)) continue;
        entries.push({
          taskId: task.id,
          reportId,
          path: workspaceRelative(root, join(root, 'reports', task.id, `${reportId}.md`)),
        });
      }
    }
    return entries;
  }

  /** 按工作区串行投递；顺序等于存档登记顺序。 */
  private enqueueDelivery<T>(root: string, task: () => Promise<T>): Promise<T> {
    const key = resolve(root);
    const previous = this.deliveryChains.get(key) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.deliveryChains.set(key, tail);
    void tail.then(() => {
      if (this.deliveryChains.get(key) === tail) this.deliveryChains.delete(key);
    });
    return result;
  }

  /** 投递一份已存档上报；失败重试一次，成功后标记已读。 */
  private async deliverReport(
    report: ArchivedReport,
    context: {
      root: string;
      callerSessionId: string;
      taskId: string;
      kind: ReportKind;
      origin: ReportOrigin;
    },
  ): Promise<DeliveryOutcome> {
    let warning: string | undefined;
    let lastError = new DeliveryError('delivery_failed', 'delivery failed');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const state = await this.bridgeState();
        if (state.workspaceRoot === null) return { delivered: false, reason: 'no_workspace' };
        const target = await this.dispatchTarget(state, context.root);
        const tasks = await this.notes(context.root).listTasks();
        const unread = this.unreadReports(context.root, tasks);
        const current = unread.some(
          (entry) => entry.taskId === report.taskId && entry.reportId === report.reportId,
        );
        if (!current) return { delivered: true, ...(warning === undefined ? {} : { warning }) };
        await this.deliver(
          target.agent,
          taskSessionMessage({
            sessionId: context.callerSessionId,
            reportId: report.reportId,
            taskId: report.taskId,
            kind: context.kind,
            origin: context.origin,
            reportPath: workspaceRelative(context.root, report.reportPath),
            attachmentPaths: report.files.map((file) => workspaceRelative(context.root, file)),
            unreadReports: unread,
            ...(target.created ? { snapshot: tasks.map(taskSnapshot) } : {}),
          }),
        );
        try {
          await this.notes(context.root).markReportsDelivered(groupByTask(unread));
        } catch (error) {
          warning = `reports were delivered but marking them read failed: ${errorMessage(error)}`;
        }
        return { delivered: true, ...(warning === undefined ? {} : { warning }) };
      } catch (error) {
        lastError =
          error instanceof DeliveryError
            ? error
            : new DeliveryError('delivery_failed', errorMessage(error));
      }
    }
    return {
      delivered: false,
      reason: `${lastError.reason}: ${lastError.message}`,
      ...(warning === undefined ? {} : { warning }),
    };
  }

  /** 存档并投递一份上报；调用方必须已被管理。 */
  async sendReport(
    input: SendReportInput,
    callerSessionId: string,
    origin: ReportOrigin = 'send_report',
    callerSession?: CallerSessionLike,
  ): Promise<SendReportResult> {
    const session = callerSession ?? this.agent(callerSessionId)?.session;
    const cwd = await this.callerDirectory(session, callerSessionId);
    await validateReportInput(input, cwd);
    const state = await this.bridgeState();
    if (state.workspaceRoot === null) return { delivered: false, reason: 'no_workspace' };
    const task = await this.managedTask(callerSessionId);
    if (task === undefined) throw new Error(NOT_MANAGED_ERROR);
    const root = state.workspaceRoot;
    const reports = new ReportStore(root, {
      cwd,
      ...(this.options.now === undefined ? {} : { now: this.options.now }),
      ...(this.options.reportId === undefined ? {} : { reportId: this.options.reportId }),
    });
    const archived = await reports.archiveReport(
      input,
      callerSessionId,
      task.id,
      origin,
      (report) =>
        this.enqueueDelivery(root, () =>
          this.deliverReport(report, {
            root,
            callerSessionId,
            taskId: task.id,
            kind: input.kind,
            origin,
          }),
        ),
    );
    const outcome = archived.delivery === undefined ? { delivered: true } : await archived.delivery;
    const warnings = [archived.warning, outcome.warning].filter(
      (value): value is string => value !== undefined,
    );
    return {
      reportId: archived.reportId,
      taskId: archived.taskId,
      reportPath: workspaceRelative(root, archived.reportPath),
      delivered: outcome.delivered,
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      ...(warnings.length === 0 ? {} : { warning: warnings.join('; ') }),
    };
  }

  /** 为被管理会话追加一条任务日志；会话未被管理或任务已结束时丢弃。 */
  async appendTaskLog(
    sessionId: string,
    input: { seq: number; type: 'user_message' | 'user_stop' | 'user_restart'; text: string },
  ): Promise<'written' | 'duplicate' | 'dropped'> {
    const root = await this.storageRoot();
    const task = findTaskBySession(await this.notes(root).listTasks(), sessionId);
    if (task === undefined) return 'dropped';
    return appendTaskLogEntry(root, task.id, {
      sessionId,
      ...input,
      ...(this.options.now === undefined ? {} : { now: this.options.now }),
    });
  }

  /** 读取调度工作区根与未结束任务，供任务日志注入。 */
  async taskLogContext(): Promise<{ root: string; tasks: Task[] }> {
    const root = await this.storageRoot();
    return { root, tasks: await this.notes(root).listTasks() };
  }

  /** 为被管理会话投递轮次失败通知；未被管理的会话不通知。 */
  async notifyFailure(sessionId: string, error: unknown): Promise<void> {
    try {
      const task = await this.managedTask(sessionId);
      if (task === undefined) return;
      const state = await this.bridgeState();
      const agent = await this.resolveDispatchAgent(state);
      await this.deliver(
        agent,
        taskSessionFailure({ sessionId, taskId: task.id, error: errorMessage(error) }),
      );
    } catch (notificationError) {
      this.ctx.logger?.warn?.(
        `lark-super-agent: failure notification was not delivered: ${errorMessage(notificationError)}`,
        { sessionId },
      );
    }
  }

  /** 结束被归档会话的任务，并记下待注入的归档通知；主动静默归档时直接跳过。 */
  async notifyArchived(sessionId: string): Promise<void> {
    if (this.silentArchiving.has(sessionId)) return;
    try {
      const state = await this.bridgeState();
      if (state.workspaceRoot === null) return;
      const tasks = await this.notes(state.workspaceRoot).listTasks();
      const task = findTaskBySession(tasks, sessionId);
      if (task === undefined) return;
      await this.notes(state.workspaceRoot).endTask(task.id, 'session_archived');
      const time = isoTime((this.options.now ?? (() => new Date()))());
      await appendArchiveNotice(state.workspaceRoot, {
        id: `${task.id}:${time}`,
        taskId: task.id,
        sessionId,
        time,
      });
    } catch (notificationError) {
      this.ctx.logger?.warn?.(
        `lark-super-agent: archive notice was not recorded: ${errorMessage(notificationError)}`,
        { sessionId },
      );
    }
  }

  /** 读取宿主工作目录服务；宿主未提供时返回 undefined。 */
  private workingDirectory(): WorkingDirectoryLike | undefined {
    const host = this.ctx as unknown as { get(name: string): unknown };
    return host.get('workingDirectory') as WorkingDirectoryLike | undefined;
  }

  /** 读取会话自身记录的工作目录：当前目录投影优先，其次创建目录。 */
  private sessionDirectory(session: CallerSessionLike | undefined): string | undefined {
    if (session === undefined) return undefined;
    const projected = this.workingDirectory()?.get(session) ?? '';
    if (projected !== '') return projected;
    const created = session.header?.cwd ?? '';
    return created === '' ? undefined : created;
  }

  /** 进程启动目录兜底；会话没有可用工作目录时告警一次。 */
  private fallbackDirectory(callerSessionId: string): string {
    const directory = process.cwd();
    this.ctx.logger?.warn?.(
      `lark-super-agent: session ${callerSessionId} has no recorded working directory; using ${directory}`,
    );
    return directory;
  }

  /** 读取调用会话的工作目录：会话记录、任务记录、进程目录依次回退。 */
  private async callerDirectory(
    session: CallerSessionLike | undefined,
    callerSessionId: string,
  ): Promise<string> {
    const recorded = this.sessionDirectory(session);
    if (recorded !== undefined) return recorded;
    const task = await this.managedTask(callerSessionId).catch(() => undefined);
    if (task !== undefined && task.cwd !== '') return task.cwd;
    return this.fallbackDirectory(callerSessionId);
  }

  /** 读取已挂载的 agent。 */
  agent(sessionId: string): AgentLike | undefined {
    const agents = this.ctx.get('agents') as AgentsLike | undefined;
    return agents?.get(sessionId);
  }
}
