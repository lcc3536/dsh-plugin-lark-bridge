// 重启中断自动通知测试：纯函数判定、只读巡检边界、调度器防重/清理与插件启动接线。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBridge } from '../../src/bridge.ts';
import { LarkCli } from '../../src/cli.ts';
import { apply } from '../../src/index.ts';
import {
  DEFAULT_STARTUP_SWEEP_DELAY_MS,
  hasUnclosedTurn,
  type InterruptedTaskCandidate,
  notifyInterruptedWorkers,
  RESTART_INTERRUPTED_MESSAGE,
  type RestartRecoveryDeps,
  RestartRecoveryScheduler,
  type SessionPersistenceLike,
} from '../../src/restart-recovery.ts';
import { makeCtx } from '../helpers/index.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
  };
}

function makeDeps(overrides: Partial<RestartRecoveryDeps> = {}) {
  const cliJson = vi.fn().mockResolvedValue({ message_id: 'om_sent_1' });
  const cli = { json: cliJson } as unknown as LarkCli;
  const markTaskFailed = vi.fn().mockResolvedValue(undefined);
  const logger = makeLogger();
  const persistence: SessionPersistenceLike = {
    open: vi.fn().mockResolvedValue({
      read: vi.fn().mockResolvedValue({ events: [{ type: 'turn/start' }, { type: 'step/start' }] }),
      close: vi.fn().mockResolvedValue(undefined),
    }),
  };
  const deps: RestartRecoveryDeps = {
    getCli: () => cli,
    isReady: () => true,
    getDispatchSessionId: () => 'ses_dispatch',
    getPersistence: () => persistence,
    isAgentRunning: () => false,
    isSessionArchived: () => false,
    readTasks: vi.fn().mockResolvedValue([]),
    markTaskFailed,
    logger,
    ...overrides,
  };
  return { deps, cliJson, markTaskFailed, logger, persistence };
}

describe('hasUnclosedTurn', () => {
  it('空日志与已闭合轮次返回 false', () => {
    expect(hasUnclosedTurn([])).toBe(false);
    expect(hasUnclosedTurn([{ type: 'turn/start' }, { type: 'turn/end' }])).toBe(false);
    expect(
      hasUnclosedTurn([
        { type: 'turn/start' },
        { type: 'step/start' },
        { type: 'turn/end' },
        { type: 'turn/start' },
        { type: 'turn/end' },
      ]),
    ).toBe(false);
  });

  it('末尾停在未闭合 turn/start 返回 true', () => {
    expect(hasUnclosedTurn([{ type: 'turn/start' }])).toBe(true);
    expect(
      hasUnclosedTurn([
        { type: 'turn/start' },
        { type: 'turn/end' },
        { type: 'turn/start' },
        { type: 'step/start' },
        { type: 'tool/call' },
      ]),
    ).toBe(true);
  });
});

describe('notifyInterruptedWorkers', () => {
  it('飞书未就绪或无 sessionPersistence 时直接跳过', async () => {
    const readTasks = vi.fn().mockResolvedValue([]);
    const notReady = makeDeps({ isReady: () => false, readTasks });
    expect(await notifyInterruptedWorkers(notReady.deps)).toEqual({
      checked: 0,
      notified: [],
      skipped: 0,
      errors: 0,
    });
    expect(readTasks).not.toHaveBeenCalled();

    const noPersistence = makeDeps({ getPersistence: () => undefined, readTasks });
    expect(await notifyInterruptedWorkers(noPersistence.deps)).toEqual({
      checked: 0,
      notified: [],
      skipped: 0,
      errors: 0,
    });
    expect(readTasks).not.toHaveBeenCalled();
  });

  it('读取活跃任务列表失败时记录警告并返回 errors=1', async () => {
    const { deps, logger } = makeDeps({
      readTasks: vi.fn().mockRejectedValue(new Error('disk unreadable')),
    });
    expect(await notifyInterruptedWorkers(deps)).toEqual({
      checked: 0,
      notified: [],
      skipped: 0,
      errors: 1,
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('disk unreadable'));
  });

  it('过滤非 in_progress、无 rootMessageId、调度会话、已归档及运行中 Agent', async () => {
    const tasks: InterruptedTaskCandidate[] = [
      { id: 't_wait', status: 'waiting_user', sessionId: 's_1', rootMessageId: 'om_1' },
      { id: 't_fail', status: 'failed', sessionId: 's_2', rootMessageId: 'om_2' },
      { id: 't_no_root', status: 'in_progress', sessionId: 's_3' },
      { id: 't_blank_root', status: 'in_progress', sessionId: 's_4', rootMessageId: '   ' },
      { id: 't_dispatch', status: 'in_progress', sessionId: 'ses_dispatch', rootMessageId: 'om_5' },
      { id: 't_archived', status: 'in_progress', sessionId: 's_archived', rootMessageId: 'om_6' },
      { id: 't_running', status: 'in_progress', sessionId: 's_running', rootMessageId: 'om_7' },
    ];
    const open = vi.fn();
    const { deps, cliJson, markTaskFailed } = makeDeps({
      readTasks: vi.fn().mockResolvedValue(tasks),
      isSessionArchived: (id) => id === 's_archived',
      isAgentRunning: (id) => id === 's_running',
      getPersistence: () => ({ open }),
    });

    const result = await notifyInterruptedWorkers(deps);
    expect(result).toEqual({ checked: 0, notified: [], skipped: 1, errors: 0 });
    expect(open).not.toHaveBeenCalled();
    expect(cliJson).not.toHaveBeenCalled();
    expect(markTaskFailed).not.toHaveBeenCalled();
  });

  it('命中未闭合 turn/start 的 Worker 时向原 Topic 发消息并标为 failed', async () => {
    const close1 = vi.fn().mockResolvedValue(undefined);
    const close2 = vi.fn().mockResolvedValue(undefined);
    const open = vi.fn().mockImplementation(async (sessionId: string) => {
      if (sessionId === 's_closed') {
        return {
          read: vi.fn().mockResolvedValue({
            events: [{ type: 'turn/start' }, { type: 'turn/end' }],
          }),
          close: close1,
        };
      }
      return {
        read: vi.fn().mockResolvedValue({
          events: [{ type: 'turn/start' }, { type: 'step/start' }],
        }),
        close: close2,
      };
    });
    const { deps, cliJson, markTaskFailed, logger } = makeDeps({
      readTasks: vi.fn().mockResolvedValue([
        { id: 't_closed', status: 'in_progress', sessionId: 's_closed', rootMessageId: 'om_c' },
        { id: 't_interrupted', status: 'in_progress', sessionId: 's_int', rootMessageId: 'om_int' },
      ]),
      getPersistence: () => ({ open }),
    });

    const result = await notifyInterruptedWorkers(deps);
    expect(result).toEqual({ checked: 2, notified: ['t_interrupted'], skipped: 1, errors: 0 });
    expect(open).toHaveBeenCalledWith('s_closed', 'read');
    expect(open).toHaveBeenCalledWith('s_int', 'read');
    expect(close1).toHaveBeenCalledTimes(1);
    expect(close2).toHaveBeenCalledTimes(1);
    expect(cliJson).toHaveBeenCalledTimes(1);
    const [argv, opts] = cliJson.mock.calls[0] as [string[], { input?: string }];
    expect(argv.slice(0, 11)).toEqual([
      'im',
      '+messages-reply',
      '--as',
      'bot',
      '--message-id',
      'om_int',
      '--reply-in-thread',
      '--msg-type',
      'interactive',
      '--content',
      '-',
    ]);
    expect(argv[11]).toBe('--idempotency-key');
    expect(argv[12]).toMatch(/^lark-restart-/);
    const card = JSON.parse(opts.input ?? '{}') as {
      schema?: string;
      header?: unknown;
      body?: {
        elements?: Array<{
          header?: { background_color?: string; title?: { content?: string } };
          elements?: Array<{ columns?: Array<{ elements?: Array<{ content?: string }> }> }>;
        }>;
      };
    };
    expect(card.schema).toBe('2.0');
    expect(card.header).toBeUndefined();
    expect(card.body?.elements?.[0]?.header?.background_color).toBe('red-50');
    expect(card.body?.elements?.[0]?.header?.title?.content).toContain('执行已中断');
    expect(card.body?.elements?.[0]?.elements?.[0]?.columns?.[0]?.elements?.[0]?.content).toBe(
      RESTART_INTERRUPTED_MESSAGE,
    );
    expect(markTaskFailed).toHaveBeenCalledWith('t_interrupted');
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('t_interrupted'));
  });

  it('异步读盘期间 Agent 被重新拉起则跳过通知', async () => {
    let running = false;
    const open = vi.fn().mockImplementation(async () => {
      running = true;
      return {
        read: vi.fn().mockResolvedValue({ events: [{ type: 'turn/start' }] }),
        close: vi.fn().mockResolvedValue(undefined),
      };
    });
    const { deps, cliJson, markTaskFailed } = makeDeps({
      readTasks: vi
        .fn()
        .mockResolvedValue([
          { id: 't_race', status: 'in_progress', sessionId: 's_race', rootMessageId: 'om_race' },
        ]),
      isAgentRunning: () => running,
      getPersistence: () => ({ open }),
    });

    const result = await notifyInterruptedWorkers(deps);
    expect(result).toEqual({ checked: 1, notified: [], skipped: 1, errors: 0 });
    expect(cliJson).not.toHaveBeenCalled();
    expect(markTaskFailed).not.toHaveBeenCalled();
  });

  it('单任务读盘、发送或标状态失败时各自隔离记录警告，不阻断后续任务', async () => {
    const closeFailRead = vi.fn().mockRejectedValue(new Error('close ignored'));
    const open = vi.fn().mockImplementation(async (sessionId: string) => {
      if (sessionId === 's_read_err') {
        return {
          read: vi.fn().mockRejectedValue(new Error('corrupt log')),
          close: closeFailRead,
        };
      }
      return {
        read: vi.fn().mockResolvedValue({ events: [{ type: 'turn/start' }] }),
        close: vi.fn().mockResolvedValue(undefined),
      };
    });
    const cliJson = vi
      .fn()
      .mockRejectedValueOnce(new Error('lark network down'))
      .mockResolvedValueOnce({ message_id: 'om_ok' });
    const markTaskFailed = vi.fn().mockRejectedValue(new Error('ledger busy'));
    const { deps, logger } = makeDeps({
      getCli: () => ({ json: cliJson }) as unknown as LarkCli,
      getPersistence: () => ({ open }),
      markTaskFailed,
      readTasks: vi.fn().mockResolvedValue([
        { id: 't_read_err', status: 'in_progress', sessionId: 's_read_err', rootMessageId: 'om_1' },
        { id: 't_send_err', status: 'in_progress', sessionId: 's_send_err', rootMessageId: 'om_2' },
        { id: 't_mark_err', status: 'in_progress', sessionId: 's_mark_err', rootMessageId: 'om_3' },
      ]),
    });

    const result = await notifyInterruptedWorkers(deps);
    expect(result).toEqual({ checked: 3, notified: ['t_mark_err'], skipped: 0, errors: 3 });
    expect(closeFailRead).toHaveBeenCalledTimes(1);
    expect(markTaskFailed).toHaveBeenCalledTimes(1);
    expect(markTaskFailed).toHaveBeenCalledWith('t_mark_err');
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });
});

describe('RestartRecoveryScheduler', () => {
  it('同一生命周期只调度一次，延迟后触发巡检', async () => {
    vi.useFakeTimers();
    const readTasks = vi.fn().mockResolvedValue([]);
    const { deps } = makeDeps({ readTasks, delayMs: 2_000 });
    const scheduler = new RestartRecoveryScheduler(deps);

    scheduler.schedule();
    scheduler.schedule();
    expect(readTasks).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(readTasks).toHaveBeenCalledTimes(1);

    scheduler.schedule();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readTasks).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });

  it('dispose 会取消尚未触发的定时器并阻止后续调度', async () => {
    vi.useFakeTimers();
    const readTasks = vi.fn().mockResolvedValue([]);
    const { deps } = makeDeps({ readTasks, delayMs: 2_000 });
    const scheduler = new RestartRecoveryScheduler(deps);

    scheduler.schedule();
    scheduler.dispose();
    scheduler.schedule();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(readTasks).not.toHaveBeenCalled();
  });
});

describe('插件启动接线（apply）', () => {
  it('飞书通道与工作区就绪后延迟执行重启中断巡检并通知原 Topic', async () => {
    vi.useFakeTimers();
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), 'lark-restart-recovery-'));
    try {
      vi.spyOn(EventBridge.prototype, 'sync').mockImplementation(() => undefined);
      vi.spyOn(LarkCli.prototype, 'run').mockResolvedValue({
        stdout: '1.0.0',
        stderr: '',
        code: 0,
      });
      const jsonSpy = vi.spyOn(LarkCli.prototype, 'json').mockImplementation(async (argv) => {
        if (argv[0] === 'auth') {
          return {
            appId: 'cli_x',
            identities: {
              bot: { status: 'ready' },
              user: { status: 'ready', openId: 'ou_1', userName: '测试用户' },
            },
          };
        }
        return { message_id: 'om_restart_notice' };
      });

      const updateTask = vi.fn().mockResolvedValue(undefined);
      const ctx = makeCtx({
        services: {
          webServer: { getOrigin: () => 'http://127.0.0.1:1234', register: () => () => undefined },
          workspaceRegistry: {
            list: () => [{ id: 'ws_1', name: 'main', root: workspaceRoot, sessionIds: [] }],
            archivedSessionIds: ['s_arch'],
          },
          sessionPersistence: {
            open: vi.fn().mockResolvedValue({
              read: vi.fn().mockResolvedValue({ events: [{ type: 'turn/start' }] }),
              close: vi.fn().mockResolvedValue(undefined),
            }),
          },
          larkSuperAgent: {
            taskLogContext: vi.fn().mockResolvedValue({
              root: workspaceRoot,
              tasks: [
                {
                  id: 'task_int',
                  title: '被强杀的任务',
                  status: 'in_progress',
                  sessionId: 's_int',
                  rootMessageId: 'om_root_int',
                },
                {
                  id: 'task_arch',
                  title: '已归档任务',
                  status: 'in_progress',
                  sessionId: 's_arch',
                  rootMessageId: 'om_root_arch',
                },
              ],
            }),
            updateTask,
          },
        },
      });

      apply(ctx, { workspaceRoot });

      await vi.advanceTimersByTimeAsync(DEFAULT_STARTUP_SWEEP_DELAY_MS + 500);

      const replyCall = jsonSpy.mock.calls.find(
        ([argv]) => Array.isArray(argv) && argv[1] === '+messages-reply',
      );
      expect(replyCall).toBeDefined();
      expect(replyCall?.[0]).toContain('om_root_int');
      expect(replyCall?.[0]).toContain('interactive');
      const sentCard = JSON.parse(
        ((replyCall?.[1] as { input?: string } | undefined)?.input ?? '{}') as string,
      ) as {
        body?: {
          elements?: Array<{
            elements?: Array<{ columns?: Array<{ elements?: Array<{ content?: string }> }> }>;
          }>;
        };
      };
      expect(
        sentCard.body?.elements?.[0]?.elements?.[0]?.columns?.[0]?.elements?.[0]?.content,
      ).toBe(RESTART_INTERRUPTED_MESSAGE);
      expect(updateTask).toHaveBeenCalledWith({ taskId: 'task_int', status: 'failed' });

      ctx._dispose();
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('缺少 larkSuperAgent 服务时巡检安全返回空列表', async () => {
    vi.useFakeTimers();
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), 'lark-restart-recovery-'));
    try {
      vi.spyOn(EventBridge.prototype, 'sync').mockImplementation(() => undefined);
      vi.spyOn(LarkCli.prototype, 'run').mockResolvedValue({
        stdout: '1.0.0',
        stderr: '',
        code: 0,
      });
      const jsonSpy = vi.spyOn(LarkCli.prototype, 'json').mockResolvedValue({
        appId: 'cli_x',
        identities: {
          bot: { status: 'ready' },
          user: { status: 'ready', openId: 'ou_1', userName: '测试用户' },
        },
      });

      const open = vi.fn();
      const ctx = makeCtx({
        services: {
          webServer: { getOrigin: () => 'http://127.0.0.1:1234', register: () => () => undefined },
          workspaceRegistry: {
            list: () => [{ id: 'ws_1', name: 'main', root: workspaceRoot, sessionIds: [] }],
          },
          sessionPersistence: { open },
        },
      });

      apply(ctx, { workspaceRoot });

      await vi.advanceTimersByTimeAsync(DEFAULT_STARTUP_SWEEP_DELAY_MS + 500);

      expect(open).not.toHaveBeenCalled();
      expect(
        jsonSpy.mock.calls.some(([argv]) => Array.isArray(argv) && argv[1] === '+messages-reply'),
      ).toBe(false);

      ctx._dispose();
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});
