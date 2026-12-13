/**
 * 重启中断自动通知：插件启动且飞书通道就绪后延迟执行一次只读巡检，
 * 找出因服务强杀/重启导致底层会话停在未闭合 `turn/start` 的活跃 Worker，
 * 由纯程序逻辑直接向其原 Topic 发送极简飞书提醒并将台账标为 `failed` 防重，
 * 全程零 LLM 消耗、不走 `<task_session_failure>`、不唤醒 Dispatch。
 */
import { randomUUID } from 'node:crypto';
import type { LarkCli } from './cli.ts';
import { buildCards } from './notify-card.ts';
import { describeError } from './utils.ts';

/** 启动巡检所需最小日志接口。 */
export interface RestartRecoveryLogger {
  info(message: string): void;
  warn(message: string): void;
}

/** 启动就绪后延迟执行只读巡检的默认毫秒数。 */
export const DEFAULT_STARTUP_SWEEP_DELAY_MS = 5_000;

/** 向原 Topic 发送的重启中断提醒正文。 */
export const RESTART_INTERRUPTED_MESSAGE =
  '⚠️ 因服务重启，本轮执行已中断（历史进度与文件改动已完整保留），直接回复「继续」即可续跑。';

/** 只读会话句柄的最小结构约束。 */
export interface SessionReadHandleLike {
  read(offset?: number): Promise<{ readonly events: readonly { readonly type?: unknown }[] }>;
  close(): Promise<void>;
}

/** 持久化存储服务的最小结构约束。 */
export interface SessionPersistenceLike {
  open(id: string, access: 'read'): Promise<SessionReadHandleLike>;
}

/** 参与巡检的活跃任务记录子集。 */
export interface InterruptedTaskCandidate {
  readonly id: string;
  readonly title?: string;
  readonly status: string;
  readonly sessionId: string;
  readonly rootMessageId?: string;
  readonly threadId?: string;
}

/** 一次启动巡检的统计结果。 */
export interface RestartRecoveryResult {
  readonly checked: number;
  readonly notified: readonly string[];
  readonly skipped: number;
  readonly errors: number;
}

/** 启动巡检所需依赖。 */
export interface RestartRecoveryDeps {
  readonly getCli: () => LarkCli;
  readonly isReady: () => boolean;
  readonly getDispatchSessionId: () => string | null;
  readonly getPersistence: () => SessionPersistenceLike | undefined;
  readonly isAgentRunning: (sessionId: string) => boolean;
  readonly isSessionArchived?: (sessionId: string) => boolean;
  readonly readTasks: () => Promise<readonly InterruptedTaskCandidate[]>;
  readonly markTaskFailed: (taskId: string) => Promise<void>;
  readonly logger: RestartRecoveryLogger;
  readonly delayMs?: number;
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** 判断持久化事件日志末尾是否停在未闭合的 `turn/start`。 */
export function hasUnclosedTurn(events: readonly { readonly type?: unknown }[]): boolean {
  let open = false;
  for (const event of events) {
    if (event.type === 'turn/start') open = true;
    else if (event.type === 'turn/end') open = false;
  }
  return open;
}

/** 执行一次只读巡检，向因重启中断的 Worker 原 Topic 发送极简提醒并更新台账状态。 */
export async function notifyInterruptedWorkers(
  deps: RestartRecoveryDeps,
): Promise<RestartRecoveryResult> {
  if (!deps.isReady()) return { checked: 0, notified: [], skipped: 0, errors: 0 };
  const persistence = deps.getPersistence();
  if (persistence === undefined) return { checked: 0, notified: [], skipped: 0, errors: 0 };

  let tasks: readonly InterruptedTaskCandidate[];
  try {
    tasks = await deps.readTasks();
  } catch (error) {
    deps.logger.warn(
      `[lark-bridge] restart recovery: failed to read active tasks: ${describeError(error)}`,
    );
    return { checked: 0, notified: [], skipped: 0, errors: 1 };
  }

  const dispatchSessionId = deps.getDispatchSessionId();
  let checked = 0;
  let skipped = 0;
  let errors = 0;
  const notified: string[] = [];

  for (const task of tasks) {
    if (task.status !== 'in_progress') continue;
    const rootMessageId = nonEmptyStr(task.rootMessageId);
    if (rootMessageId === undefined) continue;
    if (dispatchSessionId !== null && task.sessionId === dispatchSessionId) continue;
    if (deps.isSessionArchived?.(task.sessionId) === true) continue;
    if (deps.isAgentRunning(task.sessionId)) {
      skipped += 1;
      continue;
    }

    checked += 1;
    let unclosed = false;
    let handle: SessionReadHandleLike | undefined;
    try {
      handle = await persistence.open(task.sessionId, 'read');
      const { events } = await handle.read(0);
      unclosed = hasUnclosedTurn(events);
    } catch (error) {
      errors += 1;
      deps.logger.warn(
        `[lark-bridge] restart recovery: failed to read session ${task.sessionId} for task ${task.id}: ${describeError(error)}`,
      );
      continue;
    } finally {
      await handle?.close().catch(() => undefined);
    }

    if (!unclosed || deps.isAgentRunning(task.sessionId)) {
      skipped += 1;
      continue;
    }

    const [card] = buildCards({
      title: '执行已中断',
      status: 'error',
      text: RESTART_INTERRUPTED_MESSAGE,
      ...(task.title === undefined ? {} : { workerTitle: task.title }),
    });
    const argv = [
      'im',
      '+messages-reply',
      '--as',
      'bot',
      '--message-id',
      rootMessageId,
      '--reply-in-thread',
      '--msg-type',
      'interactive',
      '--content',
      '-',
      '--idempotency-key',
      `lark-restart-${randomUUID()}`.slice(0, 50),
    ];
    try {
      await deps.getCli().json(argv, { input: JSON.stringify(card) });
    } catch (error) {
      errors += 1;
      deps.logger.warn(
        `[lark-bridge] restart recovery: failed to notify topic for task ${task.id}: ${describeError(error)}`,
      );
      continue;
    }

    try {
      await deps.markTaskFailed(task.id);
    } catch (error) {
      errors += 1;
      deps.logger.warn(
        `[lark-bridge] restart recovery: failed to mark task ${task.id} as failed: ${describeError(error)}`,
      );
    }
    notified.push(task.id);
  }

  if (notified.length > 0) {
    deps.logger.info(
      `[lark-bridge] restart recovery: notified ${notified.length} interrupted worker(s): ${notified.join(', ')}`,
    );
  }
  return { checked, notified, skipped, errors };
}

/** 一次性启动巡检调度器：在飞书通道就绪后延迟执行一次，插件卸载时自动清理定时器。 */
export class RestartRecoveryScheduler {
  private readonly deps: RestartRecoveryDeps;
  private readonly delayMs: number;
  private started = false;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: RestartRecoveryDeps) {
    this.deps = deps;
    this.delayMs = deps.delayMs ?? DEFAULT_STARTUP_SWEEP_DELAY_MS;
  }

  /** 触发延迟巡检；同一生命周期内只调度一次。 */
  schedule(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed) return;
      void notifyInterruptedWorkers(this.deps);
    }, this.delayMs);
    this.timer.unref?.();
  }

  /** 取消未执行的定时器并阻止后续调度。 */
  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
