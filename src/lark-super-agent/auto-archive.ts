/**
 * 主动静默自动归档器：定期轻扫活跃 Worker 台账，对超过空闲阈值且通过安全护栏的任务执行静默归档。
 * 零飞书打扰、不写 archive-notices.json、不唤醒调度会话；配合 archive-thread-index.json 实现随时无缝唤醒。
 */
import type { TaskStatus } from './api.ts';

/** 默认空闲自动归档时长（小时）。 */
export const DEFAULT_AUTO_ARCHIVE_IDLE_HOURS = 24;

/** 默认定时轻扫周期（30 分钟）。 */
export const DEFAULT_SWEEP_INTERVAL_MS = 30 * 60 * 1000;

const MS_PER_HOUR = 60 * 60 * 1000;

/** 巡检所需的最小任务字段。 */
export interface AutoArchiveTaskCandidate {
  readonly id: string;
  readonly status: TaskStatus;
  readonly sessionId: string;
  readonly reportIds: readonly string[];
  readonly deliveredReportIds: readonly string[];
  readonly updatedAt: string;
}

/** 单次空闲巡检结果统计。 */
export interface AutoArchiveResult {
  readonly scanned: number;
  readonly archived: number;
  readonly skipped: number;
  readonly errors: number;
}

/** 巡检日志最小接口。 */
export interface AutoArchiveLogger {
  info?(message: string): void;
  warn?(message: string): void;
}

/** 主动自动归档的外部依赖（便于单测完整注入）。 */
export interface AutoArchiveDeps {
  /** 读取当前配置的空闲归档小时数（热重载实时值）；<= 0 表示关闭。 */
  readonly getIdleHours: () => number;
  /** 读取调度会话 id，调度会话永不自动归档。 */
  readonly getDispatchSessionId: () => string | null | Promise<string | null>;
  /** 读取活跃任务列表。 */
  readonly readTasks: () => Promise<readonly AutoArchiveTaskCandidate[]>;
  /** 业务层活跃态检查：运行中 Agent/子代理、挂起的自动上报判定链等。 */
  readonly isSessionBusy: (sessionId: string) => boolean;
  /** 执行静默归档（底层 `archiveSession(id, { stopActivity: false })` + `endTask(id, 'idle_archived')`）。 */
  readonly archiveSilently: (taskId: string, sessionId: string) => Promise<void>;
  /** 时钟源，默认 `Date.now`。 */
  readonly now?: () => number;
  /** 巡检周期（毫秒），默认 30 分钟。 */
  readonly intervalMs?: number;
  readonly logger: AutoArchiveLogger;
}

/** 判断任务是否还有未送达调度会话的报告。 */
export function hasUndeliveredReports(
  task: Pick<AutoArchiveTaskCandidate, 'reportIds' | 'deliveredReportIds'>,
): boolean {
  if (task.reportIds.length === 0) return false;
  const delivered = new Set(task.deliveredReportIds);
  return task.reportIds.some((id) => !delivered.has(id));
}

/**
 * 执行一次空闲 Worker 自动归档轻扫。
 * `in_progress` / `waiting_user` / `failed` 共用同一空闲阈值，受双层安全护栏保护。
 */
export async function sweepIdleTasks(deps: AutoArchiveDeps): Promise<AutoArchiveResult> {
  const idleHours = deps.getIdleHours();
  if (!Number.isFinite(idleHours) || idleHours <= 0) {
    return { scanned: 0, archived: 0, skipped: 0, errors: 0 };
  }

  let tasks: readonly AutoArchiveTaskCandidate[];
  try {
    tasks = await deps.readTasks();
  } catch (error) {
    deps.logger.warn?.(
      `[lark-super-agent] auto-archive failed to read active tasks: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return { scanned: 0, archived: 0, skipped: 0, errors: 1 };
  }

  const dispatchSessionId = await deps.getDispatchSessionId();
  const nowMs = (deps.now ?? Date.now)();
  const cutoffMs = nowMs - idleHours * MS_PER_HOUR;

  let archived = 0;
  let skipped = 0;
  let errors = 0;

  for (const task of tasks) {
    // 业务护栏 1：跳过调度会话。
    if (dispatchSessionId !== null && task.sessionId === dispatchSessionId) {
      skipped += 1;
      continue;
    }
    // 业务护栏 2：跳过存在未送达报告的任务。
    if (hasUndeliveredReports(task)) {
      skipped += 1;
      continue;
    }
    // 业务护栏 3：跳过内存活跃或挂起判定链的会话。
    if (deps.isSessionBusy(task.sessionId)) {
      skipped += 1;
      continue;
    }
    // 业务护栏 4：未达到空闲阈值。
    const updatedMs = Date.parse(task.updatedAt);
    if (!Number.isFinite(updatedMs) || updatedMs > cutoffMs) {
      skipped += 1;
      continue;
    }

    try {
      await deps.archiveSilently(task.id, task.sessionId);
      archived += 1;
      deps.logger.info?.(
        `[lark-super-agent] silently auto-archived idle task ${task.id} (session ${task.sessionId}, status=${task.status}, idleHours>=${idleHours})`,
      );
    } catch (error) {
      errors += 1;
      deps.logger.warn?.(
        `[lark-super-agent] auto-archive skipped/failed for task ${task.id} (session ${task.sessionId}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  return { scanned: tasks.length, archived, skipped, errors };
}

/** 定时轻扫调度器：支持 `.unref()` 不阻塞进程退出，内置防重入与卸载清理。 */
export class AutoArchiveScheduler {
  private readonly deps: AutoArchiveDeps;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;

  constructor(deps: AutoArchiveDeps) {
    this.deps = deps;
    this.intervalMs = deps.intervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  }

  /** 启动周期巡检（幂等）。 */
  start(): void {
    if (this.stopped || this.timer !== undefined) return;
    this.timer = setInterval(() => {
      void this.runOnce();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  /** 执行单次巡检（防重入）。 */
  async runOnce(): Promise<AutoArchiveResult | undefined> {
    if (this.stopped || this.running) return undefined;
    this.running = true;
    try {
      return await sweepIdleTasks(this.deps);
    } finally {
      this.running = false;
    }
  }

  /** 停止定时器并阻止后续触发。 */
  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
