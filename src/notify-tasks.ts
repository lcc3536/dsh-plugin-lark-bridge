/**
 * `lark_notify` 的任务解析与活跃任务只读快照：读取调度工作区台账，取任务名与任务会话。
 * 不依赖 lark-super-agent 行，直接读状态文件与台账。导出 ResolvedTask、ActiveTasksSnapshot、resolveTask 与 readActiveTasks。
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BridgeError } from './errors.ts';
import { readBridgeState } from './lark-super-agent/bridge.ts';
import { readArchiveThreadIndex, readTaskState } from './lark-super-agent/notes.ts';
import { toHostWorkspacePath } from './workspace-path.ts';

/** 安全的单段 taskId 格式，阻止路径穿越。 */
const SAFE_TASK_ID = /^[A-Za-z0-9._-]+$/;

/** 解析出的 Worker。 */
export interface ResolvedTask {
  readonly id: string;
  readonly title: string;
  readonly sessionId: string;
  /** Worker 所属工作区标识（如可用）。 */
  readonly workspaceId?: string;
  /** 触发该 Worker 的私聊根消息 message_id（用于 P2P Thread 长期挂载）。 */
  readonly rootMessageId?: string;
  /** 飞书 P2P Thread 标识（omt_xxx）。 */
  readonly threadId?: string;
  /** 累计执行轮次（跨重启/唤醒保留）。 */
  readonly turns?: number;
  /** 累计估算花费（人民币元，跨重启/唤醒保留）。 */
  readonly cumulativeCostCny?: number;
  /** 最近一次使用的模型标识（跨重启/唤醒保留）。 */
  readonly lastModel?: string;
  /** 最近一次使用的推理级别（跨重启/唤醒保留）。 */
  readonly lastReasoningEffort?: string;
  /** 仅当从归档目录 `archive/<taskId>/task.json` 命中时为 true。 */
  readonly archived?: boolean;
}

/** 调度工作区的活跃任务只读快照。 */
export interface ActiveTasksSnapshot {
  /** 调度工作区已配置且台账校验通过时为 true；为 false 时不判定任何任务已结束。 */
  readonly available: boolean;
  readonly tasks: readonly ResolvedTask[];
}

/**
 * 读取调度工作区的活跃任务列表。
 * @param home - 状态目录根，缺省取 `DSH_HOME`。
 * @returns 活跃任务快照；工作区未配置或台账校验失败时返回 `available: false`。
 */
export async function readActiveTasks(home?: string): Promise<ActiveTasksSnapshot> {
  const state = await readBridgeState(home);
  if (state.workspaceRoot === null) {
    return { available: false, tasks: [] };
  }
  const ledger = await readTaskState(toHostWorkspacePath(state.workspaceRoot));
  if (ledger.invalid === true) {
    return { available: false, tasks: [] };
  }
  return {
    available: true,
    tasks: ledger.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      sessionId: task.sessionId,
      ...(typeof task.workspaceId === 'string' && task.workspaceId !== ''
        ? { workspaceId: task.workspaceId }
        : {}),
      ...(task.rootMessageId === undefined ? {} : { rootMessageId: task.rootMessageId }),
      ...(task.threadId === undefined ? {} : { threadId: task.threadId }),
      ...(task.turns === undefined ? {} : { turns: task.turns }),
      ...(task.cumulativeCostCny === undefined
        ? {}
        : { cumulativeCostCny: task.cumulativeCostCny }),
      ...(task.lastModel === undefined ? {} : { lastModel: task.lastModel }),
      ...(task.lastReasoningEffort === undefined
        ? {}
        : { lastReasoningEffort: task.lastReasoningEffort }),
    })),
  };
}

/** 从归档目录读取已结束任务元数据；防路径穿越，文件缺失或损坏返回 undefined。 */
async function readArchivedTask(
  workspaceRoot: string,
  taskId: string,
): Promise<ResolvedTask | undefined> {
  if (!SAFE_TASK_ID.test(taskId) || taskId === '.' || taskId === '..') return undefined;
  let raw: string;
  try {
    raw = await readFile(join(workspaceRoot, 'archive', taskId, 'task.json'), 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (
    record.id !== taskId ||
    typeof record.title !== 'string' ||
    record.title.trim() === '' ||
    typeof record.sessionId !== 'string' ||
    record.sessionId.trim() === ''
  ) {
    return undefined;
  }
  const workspaceId =
    typeof record.workspaceId === 'string' && record.workspaceId.trim() !== ''
      ? record.workspaceId.trim()
      : undefined;
  const rootMessageId =
    typeof record.rootMessageId === 'string' && record.rootMessageId.trim() !== ''
      ? record.rootMessageId.trim()
      : undefined;
  const threadId =
    typeof record.threadId === 'string' && record.threadId.trim() !== ''
      ? record.threadId.trim()
      : undefined;
  const turns =
    typeof record.turns === 'number' && Number.isInteger(record.turns) && record.turns >= 0
      ? record.turns
      : undefined;
  const cumulativeCostCny =
    typeof record.cumulativeCostCny === 'number' &&
    Number.isFinite(record.cumulativeCostCny) &&
    record.cumulativeCostCny >= 0
      ? record.cumulativeCostCny
      : undefined;
  const lastModel =
    typeof record.lastModel === 'string' && record.lastModel.trim() !== ''
      ? record.lastModel.trim()
      : undefined;
  const lastReasoningEffort =
    typeof record.lastReasoningEffort === 'string' && record.lastReasoningEffort.trim() !== ''
      ? record.lastReasoningEffort.trim()
      : undefined;
  return {
    id: record.id,
    title: record.title,
    sessionId: record.sessionId,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(rootMessageId === undefined ? {} : { rootMessageId }),
    ...(threadId === undefined ? {} : { threadId }),
    ...(turns === undefined ? {} : { turns }),
    ...(cumulativeCostCny === undefined ? {} : { cumulativeCostCny }),
    ...(lastModel === undefined ? {} : { lastModel }),
    ...(lastReasoningEffort === undefined ? {} : { lastReasoningEffort }),
    archived: true,
  };
}

/**
 * 按 worker_id 查找 Worker：先查活跃台账，未命中时回退查归档目录 `archive/<workerId>/task.json`。
 * @param taskId - Worker 标识。
 * @param home - 状态目录根，缺省取 `DSH_HOME`。
 * @returns Worker 标识、标题、会话标识与归档标记。
 * @throws BridgeError `task-ledger-unavailable`（工作区或台账不可读）或 `task-not-found`。
 */
export async function resolveTask(taskId: string, home?: string): Promise<ResolvedTask> {
  const state = await readBridgeState(home);
  if (state.workspaceRoot === null) {
    throw new BridgeError('task-ledger-unavailable', '尚未配置调度工作区，无法查找 Worker');
  }
  const hostRoot = toHostWorkspacePath(state.workspaceRoot);
  const ledger = await readTaskState(hostRoot);
  if (ledger.invalid === true) {
    throw new BridgeError('task-ledger-unavailable', 'Worker 台账校验失败，无法查找 Worker');
  }
  const task = ledger.tasks.find((item) => item.id === taskId);
  if (task !== undefined) {
    return {
      id: task.id,
      title: task.title,
      sessionId: task.sessionId,
      ...(typeof task.workspaceId === 'string' && task.workspaceId !== ''
        ? { workspaceId: task.workspaceId }
        : {}),
      ...(task.rootMessageId === undefined ? {} : { rootMessageId: task.rootMessageId }),
      ...(task.threadId === undefined ? {} : { threadId: task.threadId }),
      ...(task.turns === undefined ? {} : { turns: task.turns }),
      ...(task.cumulativeCostCny === undefined
        ? {}
        : { cumulativeCostCny: task.cumulativeCostCny }),
      ...(task.lastModel === undefined ? {} : { lastModel: task.lastModel }),
      ...(task.lastReasoningEffort === undefined
        ? {}
        : { lastReasoningEffort: task.lastReasoningEffort }),
    };
  }
  const archived = await readArchivedTask(hostRoot, taskId);
  if (archived !== undefined) return archived;
  throw new BridgeError('task-not-found', `Worker 不存在或已结束：${taskId}`);
}

/** 按飞书 P2P Thread 的 thread_id / root_id 查找任务：先查活跃台账，未命中再查归档目录。 */
export async function findTaskByThreadOrRoot(
  query: { readonly threadId?: string; readonly rootId?: string },
  home?: string,
): Promise<ResolvedTask | undefined> {
  const threadId = query.threadId?.trim() ?? '';
  const rootId = query.rootId?.trim() ?? '';
  if (threadId === '' && rootId === '') return undefined;

  const state = await readBridgeState(home);
  if (state.workspaceRoot === null) return undefined;
  const hostRoot = toHostWorkspacePath(state.workspaceRoot);
  const ledger = await readTaskState(hostRoot);
  if (ledger.invalid === true) return undefined;

  const matches = (item: {
    readonly threadId?: string;
    readonly rootMessageId?: string;
  }): boolean =>
    (threadId !== '' && item.threadId === threadId) ||
    (rootId !== '' && item.rootMessageId === rootId);

  const active = ledger.tasks.find(matches);
  if (active !== undefined) {
    return {
      id: active.id,
      title: active.title,
      sessionId: active.sessionId,
      ...(active.rootMessageId === undefined ? {} : { rootMessageId: active.rootMessageId }),
      ...(active.threadId === undefined ? {} : { threadId: active.threadId }),
      ...(active.turns === undefined ? {} : { turns: active.turns }),
      ...(active.cumulativeCostCny === undefined
        ? {}
        : { cumulativeCostCny: active.cumulativeCostCny }),
      ...(active.lastModel === undefined ? {} : { lastModel: active.lastModel }),
      ...(active.lastReasoningEffort === undefined
        ? {}
        : { lastReasoningEffort: active.lastReasoningEffort }),
    };
  }

  // O(1) 索引快查：优先查 archive-thread-index.json，缺失或未命中时回退目录扫描兼容历史归档。
  const index = await readArchiveThreadIndex(hostRoot);
  if (index !== undefined) {
    const candidateIds = new Set<string>();
    if (threadId !== '' && index.byThreadId[threadId] !== undefined) {
      candidateIds.add(index.byThreadId[threadId]);
    }
    if (rootId !== '' && index.byRootId[rootId] !== undefined) {
      candidateIds.add(index.byRootId[rootId]);
    }
    for (const candidateId of candidateIds) {
      const archived = await readArchivedTask(hostRoot, candidateId);
      if (archived !== undefined && matches(archived)) return archived;
    }
  }

  let names: string[];
  try {
    names = await readdir(join(hostRoot, 'archive'));
  } catch {
    return undefined;
  }
  names.sort((a, b) => b.localeCompare(a));
  for (const name of names) {
    const archived = await readArchivedTask(hostRoot, name);
    if (archived !== undefined && matches(archived)) return archived;
  }
  return undefined;
}
