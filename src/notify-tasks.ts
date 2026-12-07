/**
 * `lark_notify` 的任务解析与活跃任务只读快照：读取调度工作区台账，取任务名与任务会话。
 * 不依赖 lark-super-agent 行，直接读状态文件与台账。导出 ResolvedTask、ActiveTasksSnapshot、resolveTask 与 readActiveTasks。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BridgeError } from './errors.ts';
import { readBridgeState } from './lark-super-agent/bridge.ts';
import { readTaskState } from './lark-super-agent/notes.ts';
import { toHostWorkspacePath } from './workspace-path.ts';

/** 安全的单段 taskId 格式，阻止路径穿越。 */
const SAFE_TASK_ID = /^[A-Za-z0-9._-]+$/;

/** 解析出的任务。 */
export interface ResolvedTask {
  readonly id: string;
  readonly title: string;
  readonly sessionId: string;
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
  return {
    id: record.id,
    title: record.title,
    sessionId: record.sessionId,
    archived: true,
  };
}

/**
 * 按 task_id 查找任务：先查活跃台账，未命中时回退查归档目录 `archive/<taskId>/task.json`。
 * @param taskId - 任务标识。
 * @param home - 状态目录根，缺省取 `DSH_HOME`。
 * @returns 任务标识、标题、任务会话标识与归档标记。
 * @throws BridgeError `task-ledger-unavailable`（工作区或台账不可读）或 `task-not-found`。
 */
export async function resolveTask(taskId: string, home?: string): Promise<ResolvedTask> {
  const state = await readBridgeState(home);
  if (state.workspaceRoot === null) {
    throw new BridgeError('task-ledger-unavailable', '尚未配置调度工作区，无法查找任务');
  }
  const hostRoot = toHostWorkspacePath(state.workspaceRoot);
  const ledger = await readTaskState(hostRoot);
  if (ledger.invalid === true) {
    throw new BridgeError('task-ledger-unavailable', '任务台账校验失败，无法查找任务');
  }
  const task = ledger.tasks.find((item) => item.id === taskId);
  if (task !== undefined) {
    return { id: task.id, title: task.title, sessionId: task.sessionId };
  }
  const archived = await readArchivedTask(hostRoot, taskId);
  if (archived !== undefined) return archived;
  throw new BridgeError('task-not-found', `任务不存在或已结束：${taskId}`);
}
