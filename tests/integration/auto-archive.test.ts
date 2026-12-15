// 主动自动归档、O(1) 归档索引、唤醒加固与遥测持久化单元测试。
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBridge } from '../../src/bridge.ts';
import { LarkCli } from '../../src/cli.ts';
import { resolveConfig } from '../../src/config.ts';
import { apply } from '../../src/index.ts';
import { readArchiveNotices } from '../../src/lark-super-agent/archive-notices.ts';
import {
  type AutoArchiveDeps,
  AutoArchiveScheduler,
  DEFAULT_SWEEP_INTERVAL_MS,
  hasUndeliveredReports,
  sweepIdleTasks,
} from '../../src/lark-super-agent/auto-archive.ts';
import { TurnReporter } from '../../src/lark-super-agent/managed/turn-report.ts';
import {
  ARCHIVE_THREAD_INDEX_FILE,
  NotesStore,
  readArchiveThreadIndex,
} from '../../src/lark-super-agent/notes.ts';
import { SuperAgentService } from '../../src/lark-super-agent/service.ts';
import { findTaskByThreadOrRoot, readActiveTasks, resolveTask } from '../../src/notify-tasks.ts';
import { PricingCatalog } from '../../src/pricing.ts';
import { buildWorkerSendTool } from '../../src/sa-dispatch/tools.ts';
import { TurnMetricsCollector } from '../../src/turn-metrics.ts';
import { makeCtx } from '../helpers/index.ts';

const execFileAsync = promisify(execFile);

async function initGitRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
}

async function writeBridgeState(home: string, workspaceRoot: string, sessionId = 's_dispatch') {
  const dir = join(home, 'lark-bridge');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'state.json'),
    JSON.stringify({ sessionId, workspaceRoot }, null, 2),
    'utf8',
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('autoArchiveIdleHours 配置校验', () => {
  it('默认 24 小时，支持 0 关闭与自定义正数，拒绝非法值', () => {
    expect(resolveConfig({}).autoArchiveIdleHours).toBe(24);
    expect(resolveConfig({ autoArchiveIdleHours: 0 }).autoArchiveIdleHours).toBe(0);
    expect(resolveConfig({ autoArchiveIdleHours: 12.5 }).autoArchiveIdleHours).toBe(12.5);
    expect(() => resolveConfig({ autoArchiveIdleHours: -1 })).toThrow(
      'autoArchiveIdleHours must be a non-negative number',
    );
    expect(() => resolveConfig({ autoArchiveIdleHours: Number.NaN })).toThrow(
      'autoArchiveIdleHours must be a non-negative number',
    );
    expect(() => resolveConfig({ autoArchiveIdleHours: '24' })).toThrow(
      'autoArchiveIdleHours must be a non-negative number',
    );
  });
});

describe('hasUndeliveredReports & sweepIdleTasks', () => {
  const baseNow = Date.parse('2026-12-12T12:00:00Z');
  const oldTime = '2026-12-10T10:00:00Z';
  const freshTime = '2026-12-12T06:00:00Z';

  function makeDeps(overrides: Partial<AutoArchiveDeps> = {}) {
    const info = vi.fn();
    const warn = vi.fn();
    const archiveSilently = vi.fn().mockResolvedValue(undefined);
    const deps: AutoArchiveDeps = {
      getIdleHours: () => 24,
      getDispatchSessionId: () => 's_dispatch',
      readTasks: vi.fn().mockResolvedValue([]),
      isSessionBusy: () => false,
      archiveSilently,
      now: () => baseNow,
      logger: { info, warn },
      ...overrides,
    };
    return { deps, info, warn, archiveSilently };
  }

  it('hasUndeliveredReports 正确识别未送达报告', () => {
    expect(hasUndeliveredReports({ reportIds: [], deliveredReportIds: [] })).toBe(false);
    expect(hasUndeliveredReports({ reportIds: ['r1'], deliveredReportIds: ['r1'] })).toBe(false);
    expect(hasUndeliveredReports({ reportIds: ['r1', 'r2'], deliveredReportIds: ['r1'] })).toBe(
      true,
    );
  });

  it('autoArchiveIdleHours <= 0 或非有限数时直接关闭巡检', async () => {
    const readTasks = vi.fn();
    const { deps } = makeDeps({ getIdleHours: () => 0, readTasks });
    expect(await sweepIdleTasks(deps)).toEqual({ scanned: 0, archived: 0, skipped: 0, errors: 0 });
    expect(readTasks).not.toHaveBeenCalled();

    const { deps: nanDeps } = makeDeps({ getIdleHours: () => Number.NaN, readTasks });
    expect(await sweepIdleTasks(nanDeps)).toEqual({
      scanned: 0,
      archived: 0,
      skipped: 0,
      errors: 0,
    });
  });

  it('读取活跃任务列表失败时记录警告并返回 errors=1', async () => {
    const { deps, warn } = makeDeps({
      readTasks: vi.fn().mockRejectedValue(new Error('disk boom')),
    });
    expect(await sweepIdleTasks(deps)).toEqual({ scanned: 0, archived: 0, skipped: 0, errors: 1 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk boom'));
  });

  it('按双层安全护栏跳过调度会话/未送达报告/活跃会话/未满时长任务，并对超时三类状态静默归档', async () => {
    const { deps, archiveSilently, info } = makeDeps({
      readTasks: vi.fn().mockResolvedValue([
        {
          id: 't_dispatch',
          status: 'in_progress',
          sessionId: 's_dispatch',
          reportIds: [],
          deliveredReportIds: [],
          updatedAt: oldTime,
        },
        {
          id: 't_undelivered',
          status: 'waiting_user',
          sessionId: 's_undel',
          reportIds: ['r1'],
          deliveredReportIds: [],
          updatedAt: oldTime,
        },
        {
          id: 't_busy',
          status: 'in_progress',
          sessionId: 's_busy',
          reportIds: [],
          deliveredReportIds: [],
          updatedAt: oldTime,
        },
        {
          id: 't_fresh',
          status: 'waiting_user',
          sessionId: 's_fresh',
          reportIds: [],
          deliveredReportIds: [],
          updatedAt: freshTime,
        },
        {
          id: 't_bad_time',
          status: 'failed',
          sessionId: 's_bad',
          reportIds: [],
          deliveredReportIds: [],
          updatedAt: 'not-a-date',
        },
        {
          id: 't_idle_prog',
          status: 'in_progress',
          sessionId: 's_idle_1',
          reportIds: ['r1'],
          deliveredReportIds: ['r1'],
          updatedAt: oldTime,
        },
        {
          id: 't_idle_wait',
          status: 'waiting_user',
          sessionId: 's_idle_2',
          reportIds: [],
          deliveredReportIds: [],
          updatedAt: oldTime,
        },
        {
          id: 't_idle_fail',
          status: 'failed',
          sessionId: 's_idle_3',
          reportIds: [],
          deliveredReportIds: [],
          updatedAt: oldTime,
        },
      ]),
      isSessionBusy: (sid) => sid === 's_busy',
    });

    const result = await sweepIdleTasks(deps);
    expect(result).toEqual({ scanned: 8, archived: 3, skipped: 5, errors: 0 });
    expect(archiveSilently).toHaveBeenCalledTimes(3);
    expect(archiveSilently).toHaveBeenNthCalledWith(1, 't_idle_prog', 's_idle_1');
    expect(archiveSilently).toHaveBeenNthCalledWith(2, 't_idle_wait', 's_idle_2');
    expect(archiveSilently).toHaveBeenNthCalledWith(3, 't_idle_fail', 's_idle_3');
    expect(info).toHaveBeenCalledTimes(3);
  });

  it('单任务底层安全归档被拒时隔离记录警告，不阻断后续任务', async () => {
    const archiveSilently = vi
      .fn()
      .mockRejectedValueOnce(new Error('session has active turn'))
      .mockResolvedValueOnce(undefined);
    const { deps, warn } = makeDeps({
      readTasks: vi.fn().mockResolvedValue([
        {
          id: 't_1',
          status: 'in_progress',
          sessionId: 's_1',
          reportIds: [],
          deliveredReportIds: [],
          updatedAt: oldTime,
        },
        {
          id: 't_2',
          status: 'waiting_user',
          sessionId: 's_2',
          reportIds: [],
          deliveredReportIds: [],
          updatedAt: oldTime,
        },
      ]),
      archiveSilently,
    });
    const result = await sweepIdleTasks(deps);
    expect(result).toEqual({ scanned: 2, archived: 1, skipped: 0, errors: 1 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('session has active turn'));

    // 非 Error 异常也能格式化记录
    const { deps: strDeps, warn: strWarn } = makeDeps({
      readTasks: vi.fn().mockRejectedValue('raw-read-fail'),
    });
    expect(await sweepIdleTasks(strDeps)).toEqual({
      scanned: 0,
      archived: 0,
      skipped: 0,
      errors: 1,
    });
    expect(strWarn).toHaveBeenCalledWith(expect.stringContaining('raw-read-fail'));

    const { deps: strArchDeps, warn: strArchWarn } = makeDeps({
      readTasks: vi.fn().mockResolvedValue([
        {
          id: 't_raw',
          status: 'waiting_user',
          sessionId: 's_raw',
          reportIds: [],
          deliveredReportIds: [],
          updatedAt: oldTime,
        },
      ]),
      archiveSilently: vi.fn().mockRejectedValue('raw-archive-fail'),
    });
    expect(await sweepIdleTasks(strArchDeps)).toEqual({
      scanned: 1,
      archived: 0,
      skipped: 0,
      errors: 1,
    });
    expect(strArchWarn).toHaveBeenCalledWith(expect.stringContaining('raw-archive-fail'));
  });
});

describe('AutoArchiveScheduler', () => {
  it('定时触发轻扫、内置防重入，stop 后清理定时器并阻止后续执行', async () => {
    vi.useFakeTimers();
    let resolveFirst!: () => void;
    const readTasks = vi.fn().mockImplementation(
      () =>
        new Promise<[]>((resolve) => {
          resolveFirst = () => resolve([]);
        }),
    );
    const scheduler = new AutoArchiveScheduler({
      getIdleHours: () => 24,
      getDispatchSessionId: () => null,
      readTasks,
      isSessionBusy: () => false,
      archiveSilently: vi.fn(),
      intervalMs: 1_000,
      logger: {},
    });

    scheduler.start();
    scheduler.start(); // 幂等
    await vi.advanceTimersByTimeAsync(1_000);
    expect(readTasks).toHaveBeenCalledTimes(1);

    // 防重入：上次尚未结束时再次触发直接跳过
    expect(await scheduler.runOnce()).toBeUndefined();
    resolveFirst();
    await vi.advanceTimersByTimeAsync(0);

    scheduler.stop();
    await vi.advanceTimersByTimeAsync(DEFAULT_SWEEP_INTERVAL_MS);
    expect(readTasks).toHaveBeenCalledTimes(1);
    expect(await scheduler.runOnce()).toBeUndefined();
  });
});

describe('O(1) archive-thread-index.json 与遥测字段持久化', () => {
  it('endTask 写入索引与遥测字段，findTaskByThreadOrRoot 走 O(1) 命中，restoreTask 清理索引并完整保留遥测', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-archive-idx-'));
    const home = mkdtempSync(join(tmpdir(), 'lark-archive-home-'));
    try {
      await initGitRepo(root);
      await writeBridgeState(home, root);
      const notes = new NotesStore(root);
      const { taskId } = await notes.createTask({
        title: '长任务',
        sessionId: 's_long',
        workspaceId: 'ws_1',
        cwd: root,
        message: { text: '开始' },
        rootMessageId: 'om_root_1',
        threadId: 'omt_thread_1',
      });
      await notes.updateTask({
        taskId,
        turns: 7,
        cumulativeCostCny: 3.45,
        lastModel: 'claude-sonnet-4-6',
      });

      // 活跃态可读到遥测字段
      const activeSnap = await readActiveTasks(home);
      expect(activeSnap.tasks[0]).toMatchObject({
        id: taskId,
        turns: 7,
        cumulativeCostCny: 3.45,
        lastModel: 'claude-sonnet-4-6',
      });

      // 归档后写入 archive-thread-index.json
      await notes.endTask(taskId, 'idle_archived');
      const index = await readArchiveThreadIndex(root);
      expect(index).toEqual({
        version: 1,
        byThreadId: { omt_thread_1: taskId },
        byRootId: { om_root_1: taskId },
      });

      // O(1) 索引命中 threadId 与 rootId，且携带持久化遥测
      const byThread = await findTaskByThreadOrRoot({ threadId: 'omt_thread_1' }, home);
      expect(byThread).toMatchObject({
        id: taskId,
        archived: true,
        turns: 7,
        cumulativeCostCny: 3.45,
        lastModel: 'claude-sonnet-4-6',
      });
      const byRoot = await findTaskByThreadOrRoot({ rootId: 'om_root_1' }, home);
      expect(byRoot?.id).toBe(taskId);

      // 索引损坏时自动回退目录扫描
      writeFileSync(join(root, ARCHIVE_THREAD_INDEX_FILE), '{broken-json', 'utf8');
      expect(await readArchiveThreadIndex(root)).toBeUndefined();
      const fallback = await findTaskByThreadOrRoot({ rootId: 'om_root_1' }, home);
      expect(fallback?.id).toBe(taskId);

      // 恢复索引后再 restoreTask，确认索引条目被清理且遥测保留
      writeFileSync(
        join(root, ARCHIVE_THREAD_INDEX_FILE),
        JSON.stringify({
          version: 1,
          byThreadId: { omt_thread_1: taskId },
          byRootId: { om_root_1: taskId },
        }),
        'utf8',
      );
      const archived = await notes.readArchivedTaskById(taskId);
      expect(archived?.endReason).toBe('idle_archived');
      if (archived === undefined) throw new Error('expected archived task');
      await notes.restoreTask(archived);
      const afterRestoreIndex = await readArchiveThreadIndex(root);
      expect(afterRestoreIndex).toEqual({ version: 1, byThreadId: {}, byRootId: {} });

      const resolved = await resolveTask(taskId, home);
      expect(resolved).toMatchObject({
        id: taskId,
        turns: 7,
        cumulativeCostCny: 3.45,
        lastModel: 'claude-sonnet-4-6',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);

  it('archive-thread-index.json 损坏时，下一次 endTask 会从 archive 目录自愈重建而非清空历史条目', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-archive-rebuild-'));
    try {
      await initGitRepo(root);
      const notes = new NotesStore(root);
      const { taskId: t1 } = await notes.createTask({
        title: '历史任务 1',
        sessionId: 's_hist_1',
        workspaceId: 'ws_1',
        cwd: root,
        message: { text: '1' },
        rootMessageId: 'om_hist_1',
        threadId: 'omt_hist_1',
      });
      await notes.endTask(t1, 'idle_archived');

      // 人为破坏索引文件
      writeFileSync(join(root, ARCHIVE_THREAD_INDEX_FILE), '{corrupted-index', 'utf8');

      const { taskId: t2 } = await notes.createTask({
        title: '新归档任务 2',
        sessionId: 's_hist_2',
        workspaceId: 'ws_1',
        cwd: root,
        message: { text: '2' },
        rootMessageId: 'om_hist_2',
        threadId: 'omt_hist_2',
      });
      await notes.endTask(t2, 'idle_archived');

      const rebuilt = await readArchiveThreadIndex(root);
      expect(rebuilt).toEqual({
        version: 1,
        byThreadId: { omt_hist_1: t1, omt_hist_2: t2 },
        byRootId: { om_hist_1: t1, om_hist_2: t2 },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('SuperAgentService 静默归档与唤醒加固', () => {
  it('archiveTaskSilently 走 stopActivity=false + idle_archived 且绕过 archive-notices.json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-silent-root-'));
    const home = mkdtempSync(join(tmpdir(), 'lark-silent-home-'));
    try {
      await initGitRepo(root);
      await writeBridgeState(home, root);
      const archiveSession = vi.fn().mockImplementation(async (sessionId: string) => {
        // 模拟 DSH 归档期间同步/异步触发 workspace/session-archived 回调
        await service.notifyArchived(sessionId);
      });
      const ctx = makeCtx({
        services: {
          workspaceRegistry: { archiveSession, archivedSessionIds: [] },
        },
      });
      const service = new SuperAgentService(ctx as never, {
        home,
        taskModel: () => undefined,
        taskPreset: () => '',
      });
      const { taskId } = await service.createTask({
        title: '静默归档测试',
        sessionId: 's_silent',
        workspaceId: 'ws_1',
        cwd: root,
        message: { text: 'hi' },
        rootMessageId: 'om_s1',
      });

      await service.archiveTaskSilently(taskId, 's_silent');
      expect(archiveSession).toHaveBeenCalledWith('s_silent', { stopActivity: false });

      const notes = new NotesStore(root);
      const archived = await notes.readArchivedTaskById(taskId);
      expect(archived?.endReason).toBe('idle_archived');

      // 确认没有写入 archive-notices.json
      const notices = await readArchiveNotices(root);
      expect(notices).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);

  it('archiveTaskSilently 半成功恢复：会话已在 archivedSessionIds 时跳过 archiveSession 直接补写 idle_archived', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-silent-half-root-'));
    const home = mkdtempSync(join(tmpdir(), 'lark-silent-half-home-'));
    try {
      await initGitRepo(root);
      await writeBridgeState(home, root);
      const archiveSession = vi.fn().mockRejectedValue(new Error('already archived'));
      const ctx = makeCtx({
        services: {
          workspaceRegistry: { archiveSession, archivedSessionIds: ['s_half'] },
        },
      });
      const service = new SuperAgentService(ctx as never, {
        home,
        taskModel: () => undefined,
        taskPreset: () => '',
      });
      const { taskId } = await service.createTask({
        title: '半成功恢复测试',
        sessionId: 's_half',
        workspaceId: 'ws_1',
        cwd: root,
        message: { text: 'hi' },
      });

      await service.archiveTaskSilently(taskId, 's_half');
      expect(archiveSession).not.toHaveBeenCalled();

      const notes = new NotesStore(root);
      const archived = await notes.readArchivedTaskById(taskId);
      expect(archived?.endReason).toBe('idle_archived');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);

  it('restoreArchivedTask 并发去重、幂等返回、校验底层 Session 存在性并补写 threadId', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-restore-root-'));
    const home = mkdtempSync(join(tmpdir(), 'lark-restore-home-'));
    try {
      await initGitRepo(root);
      await writeBridgeState(home, root);
      const unarchiveSession = vi.fn().mockResolvedValue(undefined);
      let sessionExists = true;
      const open = vi.fn().mockImplementation(async () => {
        if (!sessionExists) throw new Error('ENOENT');
        return { close: vi.fn().mockResolvedValue(undefined) };
      });
      const ctx = makeCtx({
        services: {
          workspaceRegistry: {
            archivedSessionIds: ['s_wake'],
            unarchiveSession,
          },
          sessionPersistence: { open },
        },
      });
      const service = new SuperAgentService(ctx as never, {
        home,
        taskModel: () => undefined,
        taskPreset: () => '',
      });
      const { taskId } = await service.createTask({
        title: '待唤醒任务',
        sessionId: 's_wake',
        workspaceId: 'ws_1',
        cwd: root,
        message: { text: 'hello' },
        rootMessageId: 'om_wake',
      });
      await service.endTask(taskId, 'idle_archived');

      // 底层会话不存在时拒绝唤醒（防僵尸活跃任务）
      sessionExists = false;
      await expect(service.restoreArchivedTask(taskId)).rejects.toThrow(
        'session not found for archived task',
      );
      expect(unarchiveSession).not.toHaveBeenCalled();

      // 底层会话存在时：并发调用去重为一次 unarchive + restore，并补写 threadId
      sessionExists = true;
      const [r1, r2] = await Promise.all([
        service.restoreArchivedTask(taskId, { threadId: 'omt_backfill_1' }),
        service.restoreArchivedTask(taskId, { threadId: 'omt_backfill_1' }),
      ]);
      expect(r1).toEqual({ taskId, sessionId: 's_wake' });
      expect(r2).toEqual({ taskId, sessionId: 's_wake' });
      expect(unarchiveSession).toHaveBeenCalledTimes(1);

      const active = await service.managedTask('s_wake');
      expect(active?.threadId).toBe('omt_backfill_1');

      // 再次调用幂等返回，且可更新 threadId
      const r3 = await service.restoreArchivedTask(taskId, { threadId: 'omt_backfill_2' });
      expect(r3).toEqual({ taskId, sessionId: 's_wake' });
      expect((await service.managedTask('s_wake'))?.threadId).toBe('omt_backfill_2');

      // 无 archiveSession 能力时 archiveTaskSilently 明确报错
      const noArchService = new SuperAgentService(makeCtx() as never, {
        home,
        taskModel: () => undefined,
        taskPreset: () => '',
      });
      await expect(noArchService.archiveTaskSilently(taskId, 's_wake')).rejects.toThrow(
        'workspaceRegistry cannot archive sessions',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);

  it('restoreArchivedTask 在仅有 registry.query 时也会拦截不存在的会话', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-restore-q-root-'));
    const home = mkdtempSync(join(tmpdir(), 'lark-restore-q-home-'));
    try {
      await initGitRepo(root);
      await writeBridgeState(home, root);
      const ctx = makeCtx({
        services: {
          workspaceRegistry: {
            archivedSessionIds: [],
            query: () => [{ id: 's_other' }],
          },
        },
      });
      const service = new SuperAgentService(ctx as never, {
        home,
        taskModel: () => undefined,
        taskPreset: () => '',
      });
      const { taskId } = await service.createTask({
        title: '缺失会话测试',
        sessionId: 's_gone',
        workspaceId: 'ws_1',
        cwd: root,
        message: { text: 'bye' },
      });
      await service.endTask(taskId, 'idle_archived');
      await expect(service.restoreArchivedTask(taskId)).rejects.toThrow(
        'session not found for archived task',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);

  it('isSessionBusy 识别运行中 Agent 与 TurnReporter 活跃状态', () => {
    const runningAgent = { status: 'running' };
    const idleAgent = { status: 'idle' };
    const ctx = makeCtx({
      services: {
        agents: {
          get: (id: string) => (id === 's_run' ? runningAgent : idleAgent),
        },
      },
    });
    const service = new SuperAgentService(ctx as never, {
      taskModel: () => undefined,
      taskPreset: () => '',
    });
    const reporter = new TurnReporter({
      service,
      hasRunningSubagent: (id) => id === 's_sub',
      logger: {},
    });
    service.setTakeoverReporter(reporter);

    expect(service.isSessionBusy('s_run')).toBe(true);
    expect(service.isSessionBusy('s_sub')).toBe(true);
    expect(service.isSessionBusy('s_idle')).toBe(false);

    reporter.observe('s_idle', { type: 'turn/start', data: { turn: 1 } });
    expect(service.isSessionBusy('s_idle')).toBe(true);
  });
});

describe('TurnMetricsCollector 遥测基线回填与导出', () => {
  it('hydrateSession 叠加历史轮次与累计花费且不重复叠加，persistedMetrics 导出三字段', () => {
    const collector = new TurnMetricsCollector({
      pricing: new PricingCatalog(),
      isDispatchSession: () => false,
    });
    collector.hydrateSession('s_1', {
      turns: 4,
      cumulativeCostCny: 1.25,
      lastModel: 'claude-sonnet-4-6',
    });
    // 二次调用幂等不重复叠加
    collector.hydrateSession('s_1', {
      turns: 4,
      cumulativeCostCny: 1.25,
      lastModel: 'other-model',
    });
    expect(collector.isHydrated('s_1')).toBe(true);

    collector.recordEvent('s_1', { type: 'turn/start', time: 1000, data: {} });
    collector.recordEvent('s_1', {
      type: 'turn/end',
      time: 2000,
      data: { reason: { kind: 'completed' } },
    });

    const snap = collector.snapshot('s_1');
    expect(snap?.turn).toBe(5);
    expect(snap?.cumulativeCostCny).toBeCloseTo(1.25, 4);
    expect(snap?.model).toBe('claude-sonnet-4-6');

    expect(collector.persistedMetrics('s_1')).toEqual({
      turns: 5,
      cumulativeCostCny: 1.25,
      lastModel: 'claude-sonnet-4-6',
    });
    expect(collector.persistedMetrics('s_unknown')).toBeUndefined();

    // 在活跃轮次进行中及已完成轮次后回填基线，均正确叠加不丢值
    collector.recordEvent('s_2', { type: 'turn/start', time: 1000, data: {} });
    collector.hydrateSession('s_2', {
      turns: 2,
      cumulativeCostCny: 0.5,
      lastModel: 'deepseek-chat',
    });
    expect(collector.snapshot('s_2')?.turn).toBe(3);
    expect(collector.snapshot('s_2')?.model).toBe('deepseek-chat');

    collector.recordEvent('s_3', { type: 'turn/start', time: 1000, data: {} });
    collector.recordEvent('s_3', {
      type: 'turn/end',
      time: 2000,
      data: { reason: { kind: 'completed' } },
    });
    collector.hydrateSession('s_3', { turns: 5, cumulativeCostCny: 2.0 });
    expect(collector.snapshot('s_3')?.turn).toBe(6);
    expect(collector.snapshot('s_3')?.cumulativeCostCny).toBeCloseTo(2.0, 4);

    // 真实 DSH turn/start 携带会话级 data.turn 时，后置回填必须取 max 防止叠加虚高
    collector.recordEvent('s_real_dsh', { type: 'turn/start', time: 1000, data: { turn: 6 } });
    collector.hydrateSession('s_real_dsh', {
      turns: 5,
      cumulativeCostCny: 2.5,
      lastModel: 'claude-sonnet-4-6',
    });
    expect(collector.snapshot('s_real_dsh')?.turn).toBe(6);
    expect(collector.persistedMetrics('s_real_dsh')).toEqual({
      turns: 6,
      cumulativeCostCny: 2.5,
      lastModel: 'claude-sonnet-4-6',
    });

    // 重启/归档后尚未开启新轮次时，hydrateSession 后的 snapshot 仍可返回基线遥测
    collector.hydrateSession('s_idle_hydrated', {
      turns: 8,
      cumulativeCostCny: 4.2,
      lastModel: 'claude-opus-4-6',
    });
    expect(collector.snapshot('s_idle_hydrated')).toMatchObject({
      sessionId: 's_idle_hydrated',
      turn: 8,
      cumulativeCostCny: 4.2,
      model: 'claude-opus-4-6',
      endReason: 'completed',
    });

    // 空遥测回填不会凭空伪造 snapshot
    collector.hydrateSession('s_empty_hydrated', {});
    expect(collector.snapshot('s_empty_hydrated')).toBeUndefined();
  });
});

describe('worker_send 唤醒透传 thread_id 与诊断错误保留', () => {
  it('唤醒归档 Worker 时透传 thread_id，且非 not-found 的恢复错误不被吞掉', async () => {
    const restoreArchivedTask = vi
      .fn()
      .mockRejectedValueOnce(new Error('session not found for archived task t_gone (s_gone)'))
      .mockResolvedValueOnce({ taskId: 't_ok', sessionId: 's_ok' });
    const updateTask = vi.fn().mockResolvedValue({ taskId: 't_ok', status: 'in_progress' });
    let activeTasks: Array<{
      id: string;
      title: string;
      sessionId: string;
      workspaceId: string;
      threadId?: string;
    }> = [];
    const service = {
      taskLogContext: vi
        .fn()
        .mockImplementation(async () => ({ root: '/tmp', tasks: activeTasks })),
      restoreArchivedTask: async (id: string, opts?: { threadId?: string }) => {
        const res = await restoreArchivedTask(id, opts);
        activeTasks = [
          {
            id: 't_ok',
            title: '已恢复任务',
            sessionId: 's_ok',
            workspaceId: 'ws_1',
            ...(opts?.threadId === undefined ? {} : { threadId: opts.threadId }),
          },
        ];
        return res;
      },
      updateTask,
    };
    const steer = vi.fn();
    const tool = buildWorkerSendTool({
      service: service as never,
      sessionController: {
        resolveAgent: vi.fn().mockResolvedValue({ agent: { steer } }),
      } as never,
    });
    const exec = { signal: new AbortController().signal } as never;

    // 底层 session 丢失错误应保留诊断信息，不降级成 worker not found
    await expect(tool.execute({ worker_id: 't_gone', text: '继续' }, exec)).rejects.toThrow(
      "Could not restore archived worker 't_gone': session not found",
    );

    // 传 thread_id 时同步透传给 restoreArchivedTask
    const res = await tool.execute(
      { worker_id: 't_ok', text: '继续执行', thread_id: 'omt_wake_1' },
      exec,
    );
    expect(restoreArchivedTask).toHaveBeenLastCalledWith('t_ok', { threadId: 'omt_wake_1' });
    expect(res).toMatchObject({ workerId: 't_ok', restored: true, delivered: true });
    expect(steer).toHaveBeenCalledTimes(1);
  });
});

describe('插件主入口接线（自动归档与遥测持久化）', () => {
  it('turn/start 回填历史遥测、turn/end 写回台账，且卸载时清理定时器', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'lark-idx-wiring-'));
    try {
      vi.spyOn(EventBridge.prototype, 'sync').mockImplementation(() => undefined);
      vi.spyOn(LarkCli.prototype, 'run').mockResolvedValue({
        stdout: '1.0.0',
        stderr: '',
        code: 0,
      });
      vi.spyOn(LarkCli.prototype, 'json').mockResolvedValue({
        appId: 'cli_x',
        identities: { bot: { status: 'missing' }, user: { status: 'missing' } },
      });

      const updateTask = vi.fn().mockResolvedValue({ taskId: 'task_1', status: 'in_progress' });
      const archiveTaskSilently = vi.fn().mockResolvedValue(undefined);
      const isSessionBusy = vi.fn().mockReturnValue(false);
      const managedTask = vi.fn().mockResolvedValue({
        id: 'task_1',
        title: '测试任务',
        status: 'in_progress',
        sessionId: 's_worker',
        workspaceId: 'ws_1',
        cwd: workspaceRoot,
        reportIds: [],
        deliveredReportIds: [],
        messages: [{ text: 'hi', time: '2026-12-12T00:00:00Z' }],
        turns: 3,
        cumulativeCostCny: 0.8,
        lastModel: 'deepseek-chat',
        createdAt: '2026-12-12T00:00:00Z',
        updatedAt: '2026-12-12T00:00:00Z',
      });

      const ctx = makeCtx({
        services: {
          webServer: { getOrigin: () => 'http://127.0.0.1:1234', register: () => () => undefined },
          workspaceRegistry: {
            list: () => [{ id: 'ws_1', name: 'main', root: workspaceRoot, sessionIds: [] }],
          },
          larkSuperAgent: {
            managedTask,
            updateTask,
            archiveTaskSilently,
            isSessionBusy,
            taskLogContext: vi.fn().mockResolvedValue({
              root: workspaceRoot,
              tasks: [
                {
                  id: 'task_old',
                  status: 'waiting_user',
                  sessionId: 's_old',
                  reportIds: [],
                  deliveredReportIds: [],
                  updatedAt: '2020-01-01T00:00:00Z',
                },
                {
                  id: 'task_busy',
                  status: 'in_progress',
                  sessionId: 's_busy_agent',
                  reportIds: [],
                  deliveredReportIds: [],
                  updatedAt: '2020-01-01T00:00:00Z',
                },
              ],
            }),
          },
        },
      });

      (ctx as { agents?: unknown }).agents = {
        get: (id: string) => (id === 's_busy_agent' ? { status: 'running' } : undefined),
      };

      vi.useFakeTimers();
      apply(ctx, { workspaceRoot });

      ctx._emit('session/event', { id: 's_worker' }, { type: 'turn/start', time: 1000, data: {} });
      await vi.advanceTimersByTimeAsync(20);
      ctx._emit(
        'session/event',
        { id: 's_worker' },
        { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } },
      );
      await vi.advanceTimersByTimeAsync(20);

      expect(updateTask).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: 'task_1',
          turns: 4,
          cumulativeCostCny: 0.8,
          lastModel: 'deepseek-chat',
        }),
      );

      // 快轮次/报错轮次竞态：turn/end 早于 turn/start 的 managedTask 读盘完成，不得抹掉历史累计遥测
      let resolveSlowLookup!: (value: unknown) => void;
      managedTask.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlowLookup = resolve;
          }),
      );
      managedTask.mockResolvedValueOnce({
        id: 'task_race',
        title: '快轮次竞态任务',
        status: 'in_progress',
        sessionId: 's_race',
        workspaceId: 'ws_1',
        cwd: workspaceRoot,
        reportIds: [],
        deliveredReportIds: [],
        messages: [{ text: 'hi', time: '2026-12-12T00:00:00Z' }],
        turns: 10,
        cumulativeCostCny: 5.0,
        lastModel: 'claude-sonnet-4-6',
        createdAt: '2026-12-12T00:00:00Z',
        updatedAt: '2026-12-12T00:00:00Z',
      });
      ctx._emit(
        'session/event',
        { id: 's_race' },
        { type: 'turn/start', time: 3000, data: { turn: 11 } },
      );
      // 立即在 turn/start 读盘未完成前触发 turn/end（报错结束）
      ctx._emit(
        'session/event',
        { id: 's_race' },
        { type: 'turn/end', time: 3010, data: { reason: { kind: 'error' } } },
      );
      await vi.advanceTimersByTimeAsync(20);
      expect(updateTask).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: 'task_race',
          turns: 11,
          cumulativeCostCny: 5.0,
          lastModel: 'claude-sonnet-4-6',
        }),
      );
      // 滞后的 turn/start lookup 最终返回时保持幂等不重复叠加
      resolveSlowLookup({
        id: 'task_race',
        turns: 10,
        cumulativeCostCny: 5.0,
        lastModel: 'claude-sonnet-4-6',
      });
      await vi.advanceTimersByTimeAsync(20);

      // 推进 30 分钟触发一次自动归档巡检
      await vi.advanceTimersByTimeAsync(DEFAULT_SWEEP_INTERVAL_MS);
      expect(archiveTaskSilently).toHaveBeenCalledWith('task_old', 's_old');
      expect(archiveTaskSilently).not.toHaveBeenCalledWith('task_busy', 's_busy_agent');

      // 覆盖 managedTask 返回 undefined 与异常容错分支
      managedTask.mockResolvedValueOnce(undefined);
      ctx._emit(
        'session/event',
        { id: 's_unmanaged' },
        { type: 'turn/start', time: 1000, data: {} },
      );
      await vi.advanceTimersByTimeAsync(20);
      managedTask.mockRejectedValueOnce(new Error('lookup failed'));
      ctx._emit('session/event', { id: 's_err' }, { type: 'turn/start', time: 1000, data: {} });
      await vi.advanceTimersByTimeAsync(20);

      // 覆盖缺少 larkSuperAgent 服务时 autoArchiver 安全返回空列表
      ctx._dispose();
      const emptyCtx = makeCtx({
        services: {
          webServer: { getOrigin: () => 'http://127.0.0.1:1234', register: () => () => undefined },
          workspaceRegistry: {
            list: () => [{ id: 'ws_1', name: 'main', root: workspaceRoot, sessionIds: [] }],
          },
        },
      });
      apply(emptyCtx, { workspaceRoot });
      await vi.advanceTimersByTimeAsync(DEFAULT_SWEEP_INTERVAL_MS);
      emptyCtx._dispose();
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});
