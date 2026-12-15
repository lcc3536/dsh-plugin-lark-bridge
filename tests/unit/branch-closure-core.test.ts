// 核心模块分支收口测试：覆盖 src/index.ts、src/bridge.ts、src/reactions.ts、
// src/notify-card.ts、src/tools.ts、src/notify-tasks.ts 中的边界与异常分支。
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

let testStateDir = '';
vi.mock('../../src/config.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.ts')>();
  return {
    ...actual,
    statePath: () => path.join(testStateDir || tmpdir(), 'lark-bridge', 'state.json'),
    cardIndexPath: () => path.join(testStateDir || tmpdir(), 'lark-bridge', 'card-index.json'),
  };
});

import type { AuthSnapshot } from '../../src/auth.ts';
import { EventBridge, formatLarkMessage } from '../../src/bridge.ts';
import { LarkCli } from '../../src/cli.ts';
import { BridgeError } from '../../src/errors.ts';
import { apply } from '../../src/index.ts';
import { larkSource } from '../../src/message.ts';
import { buildCards, CARD_BYTE_LIMIT } from '../../src/notify-card.ts';
import { findTaskByThreadOrRoot, readActiveTasks, resolveTask } from '../../src/notify-tasks.ts';
import {
  extractReactionId,
  MessageReactionTracker,
  type ReactionClient,
} from '../../src/reactions.ts';
import type { SessionManager } from '../../src/sessions.ts';
import { StateStore } from '../../src/state.ts';
import { buildNotifyTool, type NotifyResult, sendNotification } from '../../src/tools.ts';
import type { Agent, Context, ToolRunContext } from '../../src/types.ts';

const tempDirs: string[] = [];
const originalDshHome = process.env['DSH_HOME'];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number;
    killed: boolean;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 99999;
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  return child;
}

function writeLedger(workspaceRoot: string, tasks: Array<Record<string, unknown>>): void {
  const nowIso = new Date().toISOString();
  const normalized = tasks.map((t) => ({
    workspaceId: 'custom',
    cwd: workspaceRoot,
    reportIds: [],
    messages: [{ text: '初始需求', time: nowIso }],
    createdAt: nowIso,
    updatedAt: nowIso,
    ...t,
  }));
  writeFileSync(
    path.join(workspaceRoot, 'message-task-status.json'),
    JSON.stringify({ version: 2, tasks: normalized }, null, 2),
    'utf8',
  );
}

function writeBridgeStateFile(
  homeDir: string,
  workspaceRoot: string | null,
  sessionId: string | null = 'sess-dispatch',
): void {
  const dir = path.join(homeDir, 'lark-bridge');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({ workspaceRoot, sessionId, title: null, seen: {}, updatedAt: '' }, null, 2),
    'utf8',
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  testStateDir = '';
  if (originalDshHome === undefined) {
    delete process.env['DSH_HOME'];
  } else {
    process.env['DSH_HOME'] = originalDshHome;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('1. src/index.ts branch closure', () => {
  function createIndexHarness(options: {
    workspaceRoot: string;
    withSuperAgent?: boolean;
    updateTaskImpl?: (input: Record<string, unknown>) => Promise<void>;
    withArchiveSession?: boolean;
    resolveByPathImpl?: (p: string) => Promise<unknown>;
  }) {
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const disposers: Array<() => void> = [];
    const registeredTools = new Map<
      string,
      { execute: (args: unknown, exec: ToolRunContext) => Promise<NotifyResult> }
    >();
    const logs: Array<{ level: string; msg: string }> = [];

    const updateTask = vi.fn(options.updateTaskImpl ?? (async () => {}));
    const endTask = vi.fn(async () => {});
    const superAgentService =
      options.withSuperAgent === false
        ? undefined
        : {
            updateTask,
            endTask,
          };

    const dispatchSession = {
      id: 'sess-dispatch-core',
      header: { cwd: options.workspaceRoot },
      metadata: { larkBridge: true },
      surface: { nodes: [] as number[] },
      eventAt: () => undefined,
    };
    const steered: Array<{ text: string }> = [];
    const recordDelivered = (msg: { content: Array<{ text?: string }> }) => {
      steered.push({ text: msg.content.map((c) => c.text ?? '').join('') });
    };
    const dispatchAgent = {
      session: dispatchSession,
      steer: vi.fn(recordDelivered),
      followup: vi.fn(recordDelivered),
    };

    const workspaceRegistry: Record<string, unknown> = {
      archivedSessionIds: [] as string[],
      resolveByPath: vi.fn(
        options.resolveByPathImpl ??
          (async (p: string) =>
            path.resolve(p) === path.resolve(options.workspaceRoot)
              ? {
                  id: 'ws-1',
                  rootPath: options.workspaceRoot,
                  name: 'ws',
                  sessionIds: ['sess-dispatch-core'],
                  attachSession: vi.fn(async () => {}),
                }
              : undefined),
      ),
    };
    if (options.withArchiveSession !== false) {
      workspaceRegistry['archiveSession'] = vi.fn(async () => {});
    }

    const webServer = {
      register: vi.fn(() => () => {}),
    };

    const services = new Map<string, unknown>([
      ['workspaceRegistry', workspaceRegistry],
      ['webServer', webServer],
      [
        'sessionController',
        {
          create: vi.fn(async () => ({ agent: dispatchAgent, session: dispatchSession })),
          get: vi.fn(() => ({ agent: dispatchAgent, session: dispatchSession })),
          resolveAgent: vi.fn(async () => ({ agent: dispatchAgent })),
        },
      ],
    ]);
    if (superAgentService !== undefined) {
      services.set('larkSuperAgent', superAgentService);
    }

    const ctx = {
      logger: {
        info: (msg: string) => logs.push({ level: 'info', msg }),
        warn: (msg: string) => logs.push({ level: 'warn', msg }),
        error: (msg: string) => logs.push({ level: 'error', msg }),
        debug: (msg: string) => logs.push({ level: 'debug', msg }),
      },
      tools: {
        register: vi.fn(
          (def: {
            name: string;
            execute: (args: unknown, exec: ToolRunContext) => Promise<NotifyResult>;
          }) => {
            registeredTools.set(def.name, def);
            return () => registeredTools.delete(def.name);
          },
        ),
      },
      agents: {
        get: vi.fn(() => dispatchAgent),
        list: vi.fn(() => [dispatchAgent]),
        getBySessionId: vi.fn((id: string) =>
          id === dispatchSession.id ? dispatchAgent : undefined,
        ),
      },
      get: vi.fn((key: string) => services.get(key)),
      provide: vi.fn((key: string, val: unknown) => {
        services.set(key, val);
        return () => services.delete(key);
      }),
      effect: vi.fn((fn: () => (() => void) | undefined) => {
        const dispose = fn();
        if (typeof dispose === 'function') disposers.push(dispose);
      }),
      on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
        const list = listeners.get(event) ?? [];
        list.push(handler);
        listeners.set(event, list);
        return () => {};
      }),
    } as unknown as Context;

    const emit = async (event: string, ...args: unknown[]): Promise<unknown[]> => {
      const list = listeners.get(event) ?? [];
      const results: unknown[] = [];
      for (const h of list) {
        results.push(await h(...args));
      }
      return results;
    };

    const dispose = (): void => {
      for (const fn of disposers) fn();
    };

    return {
      ctx,
      services,
      logs,
      steered,
      updateTask,
      endTask,
      registeredTools,
      dispatchAgent,
      dispatchSession,
      emit,
      dispose,
    };
  }

  function mockReadyCli(fakeChild: ReturnType<typeof createFakeChild>) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            code: 0,
            tenant_access_token: 'tok',
            expire: 7200,
            data: { reaction_id: 'rx_1' },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
    );
    vi.spyOn(LarkCli.prototype, 'run').mockResolvedValue({
      stdout: 'lark-cli 1.0.0',
      stderr: '',
      code: 0,
    });
    vi.spyOn(LarkCli.prototype, 'json').mockImplementation(async (argv: readonly string[]) => {
      if (argv[0] === 'auth' && argv[1] === 'status') {
        return {
          appId: 'cli_test',
          identities: {
            bot: { status: 'ready' },
            user: { openId: 'ou_owner', userName: 'Tester' },
          },
        };
      }
      if (argv[0] === 'im' && argv[1] === 'reactions') {
        return { reaction_id: 'rx_1' };
      }
      return { message_id: 'om_sent_1' };
    });
    vi.spyOn(LarkCli.prototype, 'spawn').mockReturnValue(
      fakeChild as unknown as ReturnType<LarkCli['spawn']>,
    );
  }

  it('covers resolveNativeLarkCli fallback, hook edge branches, and stale reconcile', async () => {
    const home = createTempDir('idx-home-');
    const ws = createTempDir('idx-ws-');
    testStateDir = home;
    process.env['DSH_HOME'] = home;
    writeBridgeStateFile(home, ws, 'sess-dispatch-core');
    writeLedger(ws, []);

    const fakeChild = createFakeChild();
    mockReadyCli(fakeChild);

    let resolveFirst!: (val: unknown) => void;
    let callCount = 0;
    const harness = createIndexHarness({
      workspaceRoot: ws,
      resolveByPathImpl: async (p: string) => {
        callCount += 1;
        if (callCount === 1) {
          return await new Promise((r) => {
            resolveFirst = r;
          });
        }
        return path.resolve(p) === path.resolve(ws)
          ? { id: 'ws-1', rootPath: ws, name: 'ws' }
          : undefined;
      },
    });

    // Clear APPDATA/PATH/Path so resolveNativeLarkCli() returns undefined -> hits cli.command.file fallback (L85)
    const savedAppData = process.env['APPDATA'];
    const savedPath = process.env['PATH'];
    const savedPathMixed = process.env['Path'];
    delete process.env['APPDATA'];
    delete process.env['PATH'];
    delete process.env['Path'];
    try {
      apply(harness.ctx, { workspaceRoot: ws });
    } finally {
      if (savedAppData !== undefined) process.env['APPDATA'] = savedAppData;
      if (savedPath !== undefined) process.env['PATH'] = savedPath;
      if (savedPathMixed !== undefined) process.env['Path'] = savedPathMixed;
    }

    // Trigger a second reconcile via loader/volatile-update while the first resolveByPath is pending, then resolve the first -> stale (L181)
    await new Promise((r) => setTimeout(r, 20));
    await harness.emit('loader/volatile-update');
    await new Promise((r) => setTimeout(r, 20));
    resolveFirst?.({
      id: 'ws-1',
      rootPath: ws,
      name: 'ws',
      sessionIds: ['sess-dispatch-core'],
      attachSession: vi.fn(async () => {}),
    });
    await new Promise((r) => setTimeout(r, 20));

    // agent/pre-step: empty sessionId (L239)
    const preStepEmpty = await harness.emit(
      'agent/pre-step',
      { agent: { session: { id: '' } } },
      async () => ({ kind: 'allow', messages: [] }),
    );
    expect(preStepEmpty.length).toBeGreaterThanOrEqual(1);

    // agent/pre-step: message with larkLastCreatedAt (L245)
    await harness.emit('agent/pre-step', { agent: harness.dispatchAgent }, async () => ({
      kind: 'allow',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '<lark-message message_id="om_pre_1">hi</lark-message>' },
          ],
          source: larkSource(['om_pre_1'], 1_700_000_000_000),
        },
      ],
    }));

    // tools/post-execute: non-dispatch tool, error result, and missing sessionId (L253, L255)
    const nextFn = vi.fn(() => 'next-ok');
    await harness.emit(
      'tools/post-execute',
      { name: 'read', agent: { session: { id: 'sess-dispatch-core' } } },
      { isError: false },
      nextFn,
    );
    await harness.emit(
      'tools/post-execute',
      { name: 'worker_create', agent: { session: { id: 'sess-dispatch-core' } } },
      { isError: true },
      nextFn,
    );
    await harness.emit(
      'tools/post-execute',
      { name: 'worker_create', agent: { session: { id: '' } } },
      { isError: false },
      nextFn,
    );
    expect(nextFn).toHaveBeenCalledTimes(3);

    // session/event: non-object data & non-turn/end type (L270, L275), turn/end with null reason & non-string kind (L279, L280)
    await harness.emit(
      'session/event',
      { id: 'sess-dispatch-core' },
      { type: 'other/event', data: null },
    );
    await harness.emit(
      'session/event',
      { id: 'sess-dispatch-core' },
      { type: 'turn/end', data: { reason: null } },
    );
    await harness.emit(
      'session/event',
      { id: 'sess-dispatch-core' },
      { type: 'turn/end', data: { reason: { kind: 42 } } },
    );

    harness.dispose();
  });

  it('covers resolveThreadWorker branches (not found, backfill ok/error/no-service, already bound, archived)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const home = createTempDir('idx-tw-home-');
    const ws = createTempDir('idx-tw-ws-');
    testStateDir = home;
    process.env['DSH_HOME'] = home;
    writeBridgeStateFile(home, ws, 'sess-dispatch-core');
    writeLedger(ws, [
      {
        id: 'task-20260401120001-0001',
        title: '回填成功任务',
        sessionId: 'sess-w1',
        status: 'in_progress',
        rootMessageId: 'om_root_ok',
      },
      {
        id: 'task-20260401120002-0002',
        title: '回填失败任务',
        sessionId: 'sess-w2',
        status: 'in_progress',
        rootMessageId: 'om_root_err',
      },
      {
        id: 'task-20260401120003-0003',
        title: '无服务任务',
        sessionId: 'sess-w3',
        status: 'in_progress',
        rootMessageId: 'om_root_nosvc',
      },
      {
        id: 'task-20260401120004-0004',
        title: '已绑定任务',
        sessionId: 'sess-w4',
        status: 'in_progress',
        rootMessageId: 'om_root_bound',
        threadId: 'omt_bound',
      },
    ]);
    // Write archived task in archive/<taskId>/task.json
    const archDir = path.join(ws, 'archive', 'task-20260401120005-0005');
    mkdirSync(archDir, { recursive: true });
    writeFileSync(
      path.join(archDir, 'task.json'),
      JSON.stringify({
        id: 'task-20260401120005-0005',
        title: '已归档任务',
        sessionId: 'sess-arch',
        rootMessageId: 'om_root_arch',
        threadId: 'omt_arch',
      }),
      'utf8',
    );

    const fakeChild = createFakeChild();
    mockReadyCli(fakeChild);

    const harness = createIndexHarness({
      workspaceRoot: ws,
      updateTaskImpl: async (input) => {
        if (input['taskId'] === 'task-20260401120002-0002') {
          throw new Error('updateTask failed');
        }
      },
    });

    const waitUntil = async (
      predicate: () => boolean,
      label: string,
      maxMs = 1500,
    ): Promise<void> => {
      const start = performance.now();
      while (!predicate()) {
        if (performance.now() - start > maxMs) {
          throw new Error(
            `waitUntil(${label}) timed out after ${maxMs}ms; logs=${JSON.stringify(harness.logs)}`,
          );
        }
        await new Promise((r) => setImmediate(r));
      }
    };

    const spawnSpy = vi.mocked(LarkCli.prototype.spawn);
    apply(harness.ctx, { workspaceRoot: ws });
    await waitUntil(() => spawnSpy.mock.calls.length > 0, 'spawn');

    const sendEvent = async (ev: Record<string, unknown>) => {
      const beforeSteered = harness.steered.length;
      const now = String(Date.now() + 1000);
      fakeChild.stdout.write(
        `${JSON.stringify({
          chat_type: 'p2p',
          sender_type: 'user',
          sender_id: 'ou_owner',
          message_type: 'text',
          content: 'hello',
          timestamp: now,
          ...ev,
        })}\n`,
      );
      const start = performance.now();
      while (harness.steered.length === beforeSteered) {
        if (performance.now() - start > 3000) {
          throw new Error(
            `sendEvent(${String(ev['message_id'])}) timed out; logs=${JSON.stringify(harness.logs)}`,
          );
        }
        await new Promise((r) => setImmediate(r));
        await vi.advanceTimersByTimeAsync(1000);
      }
    };

    // 1. Not found + empty rootId
    await sendEvent({ message_id: 'om_tw_1', thread_id: 'omt_missing' });
    // 2. Active task backfill succeeds (with rootId)
    await sendEvent({ message_id: 'om_tw_2', thread_id: 'omt_new_ok', root_id: 'om_root_ok' });
    // 3. Active task backfill throws -> warn logged
    await sendEvent({ message_id: 'om_tw_3', thread_id: 'omt_new_err', root_id: 'om_root_err' });
    // 4. Active task already bound (task.threadId === query.threadId)
    await sendEvent({ message_id: 'om_tw_4', thread_id: 'omt_bound', root_id: 'om_root_bound' });
    // 5. Archived task
    await sendEvent({ message_id: 'om_tw_5', thread_id: 'omt_arch', root_id: 'om_root_arch' });
    // 6. Active task backfill when larkSuperAgent service is absent
    harness.services.delete('larkSuperAgent');
    await sendEvent({
      message_id: 'om_tw_6',
      thread_id: 'omt_new_nosvc',
      root_id: 'om_root_nosvc',
    });

    expect(harness.updateTask).toHaveBeenCalledWith({
      taskId: 'task-20260401120001-0001',
      threadId: 'omt_new_ok',
    });
    expect(
      harness.logs.some((l) => l.level === 'warn' && l.msg.includes('failed to backfill threadId')),
    ).toBe(true);
    expect(harness.steered.some((s) => s.text.includes('worker_archived="true"'))).toBe(true);

    harness.dispose();
  });

  it('covers onRootMessageGone when larkSuperAgent and archiveSession are absent', async () => {
    const home = createTempDir('idx-rmg-home-');
    const ws = createTempDir('idx-rmg-ws-');
    testStateDir = home;
    process.env['DSH_HOME'] = home;
    writeBridgeStateFile(home, ws, 'sess-dispatch-core');
    writeLedger(ws, [
      {
        id: 'task-20260401120006-0006',
        title: '根消息消失任务',
        sessionId: 'sess-w-rmg',
        status: 'in_progress',
        rootMessageId: 'om_root_gone',
      },
    ]);

    const fakeChild = createFakeChild();
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            code: 0,
            tenant_access_token: 'tok',
            expire: 7200,
            data: { reaction_id: 'rx_1' },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
    );
    vi.spyOn(LarkCli.prototype, 'run').mockResolvedValue({
      stdout: 'lark-cli 1.0.0',
      stderr: '',
      code: 0,
    });
    vi.spyOn(LarkCli.prototype, 'json').mockImplementation(async (argv: readonly string[]) => {
      if (argv[0] === 'auth' && argv[1] === 'status') {
        return {
          appId: 'cli_test',
          identities: {
            bot: { status: 'ready' },
            user: { openId: 'ou_owner', userName: 'Tester' },
          },
        };
      }
      throw new Error('230011 message recalled');
    });
    vi.spyOn(LarkCli.prototype, 'spawn').mockReturnValue(
      fakeChild as unknown as ReturnType<LarkCli['spawn']>,
    );

    const harness = createIndexHarness({
      workspaceRoot: ws,
      withSuperAgent: false,
      withArchiveSession: false,
    });

    apply(harness.ctx, { workspaceRoot: ws });
    await new Promise((r) => setTimeout(r, 40));

    const notifyTool = harness.registeredTools.get('lark_notify');
    expect(notifyTool).toBeDefined();
    const res = await notifyTool!.execute(
      { text: 'update', worker_id: 'task-20260401120006-0006' },
      { agent: harness.dispatchAgent as unknown as Agent } as ToolRunContext,
    );
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('root-message-gone');
    expect(
      harness.logs.some((l) => l.level === 'warn' && l.msg.includes('root message gone')),
    ).toBe(true);

    harness.dispose();
  });
});

describe('2. src/bridge.ts branch closure', () => {
  const readyAuth: AuthSnapshot = {
    cli: 'ok',
    bot: 'ok',
    user: 'ok',
    ready: true,
    ownerOpenId: 'ou_owner',
  };

  it('covers formatLarkMessage fallback branches', () => {
    // Missing message_id/id, out-of-range timestamp (so formatTime -> ''), non-string content, missing message_type/msg_type
    const emptyBlock = formatLarkMessage({ timestamp: '9999999999999999' });
    expect(emptyBlock).toContain('message_id=""');
    expect(emptyBlock).toContain('[text 消息]');
    expect(emptyBlock).not.toContain('time=');

    // create_time fallback, msg_type fallback, non-string content
    const fallbackBlock = formatLarkMessage({
      message_id: 'om_fb_1',
      create_time: '1700000000000',
      msg_type: 'image',
      content: 123 as unknown as string,
    });
    expect(fallbackBlock).toContain('[image 消息]');
    expect(fallbackBlock).toContain('time=');

    // thread_id without root_id, boundWorker with blank title and archived !== true
    const threadBlock = formatLarkMessage(
      { message_id: 'om_fb_2', thread_id: 'omt_1', content: 'hi' },
      undefined,
      { boundWorker: { id: 'w1', title: '   ' } },
    );
    expect(threadBlock).toContain('thread_id="omt_1"');
    expect(threadBlock).toContain('worker_id="w1"');
    expect(threadBlock).not.toContain('root_id=');
    expect(threadBlock).not.toContain('worker_title=');
    expect(threadBlock).not.toContain('worker_archived=');
  });

  it('covers EventBridge spawn guard, stderr blank, close null/fast/stopped, scheduleRestart stopped', () => {
    const dir = createTempDir('bridge-life-');
    const store = new StateStore(path.join(dir, 'state.json'));
    const logs: string[] = [];
    const fakeChild1 = createFakeChild();
    let spawnCount = 0;

    const cli = {
      spawn: vi.fn(() => {
        spawnCount += 1;
        if (spawnCount === 1) return fakeChild1;
        // On second spawn attempt, stop the bridge then throw -> triggers scheduleRestart while stopped (L343)
        bridge.stop();
        throw new Error('spawn failed after stop');
      }),
    } as unknown as LarkCli;

    const bridge = new EventBridge({
      getCli: () => cli,
      getAuth: () => readyAuth,
      getWorkspaceReady: () => true,
      store,
      sessions: { inject: vi.fn() } as unknown as SessionManager,
      logger: {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
      },
    });

    bridge.start();
    // Second start while child !== undefined -> hits L273
    bridge.start();
    expect(cli.spawn).toHaveBeenCalledTimes(1);

    // Blank stderr chunk -> hits L320 implicit-else
    fakeChild1.stderr.emit('data', Buffer.from('   \n'));

    // Close with null code within 30s -> hits L332 implicit-else and L338 code ?? 'unknown'
    fakeChild1.emit('close', null);
    expect(logs.some((m) => m.includes('exit unknown'))).toBe(true);

    // Start again -> spawns #2 which stops bridge and throws -> hits L343 (stopped in scheduleRestart)
    bridge.start();

    // Now test close after stop() where this.child !== child and this.stopped === true (L330, L331)
    const fakeChild3 = createFakeChild();
    const cli3 = { spawn: vi.fn(() => fakeChild3) } as unknown as LarkCli;
    const bridge3 = new EventBridge({
      getCli: () => cli3,
      getAuth: () => readyAuth,
      getWorkspaceReady: () => true,
      store,
      sessions: { inject: vi.fn() } as unknown as SessionManager,
      logger: { info: () => {}, warn: () => {} },
    });
    bridge3.start();
    bridge3.stop();
    fakeChild3.emit('close', 0);
  });

  it('covers create_time fallback, thread_id clusterKeyOf, and drain hasRemainder recursion', async () => {
    const dir = createTempDir('bridge-drain-');
    const store = new StateStore(path.join(dir, 'state.json'));
    const injected: string[] = [];

    const bridge = new EventBridge({
      getCli: () => ({ json: vi.fn() }) as unknown as LarkCli,
      getAuth: () => readyAuth,
      getWorkspaceReady: () => true,
      store,
      sessions: {
        inject: vi.fn(async (text: string) => {
          injected.push(text);
          return { sessionId: 'sess-1', created: false };
        }),
      } as unknown as SessionManager,
      logger: { info: () => {}, warn: () => {} },
      messageWindowMs: 120,
      mergeWindowMs: 5000,
    });

    const baseTs = String(Date.now() + 1000);
    // Two messages in same window with different thread_id and using create_time
    await Promise.all([
      bridge.handleEvent({
        message_id: 'om_r_1',
        chat_type: 'p2p',
        sender_type: 'user',
        sender_id: 'ou_owner',
        thread_id: 'omt_A',
        root_id: 'om_root_A',
        create_time: baseTs,
        content: 'first cluster',
      }),
      bridge.handleEvent({
        message_id: 'om_r_2',
        chat_type: 'p2p',
        sender_type: 'user',
        sender_id: 'ou_owner',
        thread_id: 'omt_B',
        root_id: 'om_root_B',
        create_time: String(Number(baseTs) + 10),
        content: 'second cluster',
      }),
    ]);
    await new Promise((r) => setTimeout(r, 200));

    expect(injected).toHaveLength(2);
    expect(injected[0]).toContain('first cluster');
    expect(injected[1]).toContain('second cluster');
    bridge.stop();
  });
});

describe('3. src/reactions.ts branch closure', () => {
  it('covers extractReactionId non-record and tracker no-op guards', () => {
    expect(extractReactionId(null)).toBeUndefined();
    expect(extractReactionId('not-an-object')).toBeUndefined();

    const client: ReactionClient = {
      addReaction: vi.fn(async () => 'rx-1'),
      deleteReaction: vi.fn(async () => {}),
    };
    const tracker = new MessageReactionTracker({
      client,
      logger: { warn: () => {} },
    });

    expect(tracker.onReceived('')).toBe(false);
    expect(tracker.onReceived('om_dup')).toBe(true);
    expect(tracker.onReceived('om_dup')).toBe(false);

    expect(tracker.onQueued('om_missing', 's1')).toBe(false);
    expect(tracker.onProcessing('om_missing', 's1')).toBe(false);
    expect(tracker.onFailed('om_missing')).toBe(false);
    expect(tracker.onCancelled('om_missing')).toBe(false);

    tracker.onTurnStart('');
    tracker.onReplied('');
    tracker.onDispatched('');
    tracker.onDispatched('sess-no-matching-messages');
    tracker.onTurnEnd('', 'completed');

    tracker.dispose();
  });

  it('covers addReaction undefined id, delete-ok+add-fail reactionId reset, double cleanup, and syncing cleanup skip', async () => {
    const events: unknown[] = [];
    const logs: string[] = [];

    // 1. addReaction returns undefined (L519, L527)
    const trackerUndef = new MessageReactionTracker({
      client: {
        addReaction: vi.fn(async () => undefined),
        deleteReaction: vi.fn(async () => {}),
      },
      logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
      onEvent: (e) => events.push(e),
    });
    trackerUndef.onReceived('om_undef');
    await trackerUndef.flush();
    expect(logs.some((m) => m.includes('(none)'))).toBe(true);
    trackerUndef.dispose();

    // 2. deleteReaction succeeds while addReaction rejects -> clears reactionId (L506)
    let call = 0;
    const trackerFailAdd = new MessageReactionTracker({
      client: {
        addReaction: vi.fn(async () => {
          call += 1;
          if (call === 1) return 'rx-initial';
          throw new Error('add failed');
        }),
        deleteReaction: vi.fn(async () => {}),
      },
      logger: { warn: () => {} },
    });
    trackerFailAdd.onReceived('om_fail_add');
    await trackerFailAdd.flush();
    trackerFailAdd.onProcessing('om_fail_add', 's1');
    await trackerFailAdd.flush();
    trackerFailAdd.dispose();

    // 3. DONE -> DISPATCHED calls scheduleCleanup twice (L539)
    const trackerDoubleCleanup = new MessageReactionTracker({
      client: {
        addReaction: vi.fn(async () => 'rx-ok'),
        deleteReaction: vi.fn(async () => {}),
      },
      logger: { warn: () => {} },
      retainTerminalMs: 5000,
    });
    trackerDoubleCleanup.onReceived('om_dc');
    trackerDoubleCleanup.onProcessing('om_dc', 's-dc');
    trackerDoubleCleanup.onReplied('s-dc'); // -> DONE (schedules cleanupTimer)
    trackerDoubleCleanup.onDispatched('s-dc'); // -> DISPATCHED (clears previous cleanupTimer & reschedules)
    await trackerDoubleCleanup.flush();
    expect(trackerDoubleCleanup.getState('om_dc')).toBe('DISPATCHED');
    trackerDoubleCleanup.dispose();

    // 4. Cleanup timer fires while record.syncing === true -> skips deletion (L543)
    let releaseSlowAdd!: () => void;
    const trackerSyncCleanup = new MessageReactionTracker({
      client: {
        addReaction: vi.fn(
          async () =>
            await new Promise<string>((resolve) => {
              releaseSlowAdd = () => resolve('rx-slow');
            }),
        ),
        deleteReaction: vi.fn(async () => {}),
      },
      logger: { warn: () => {} },
      retainTerminalMs: 15,
    });
    trackerSyncCleanup.onReceived('om_slow');
    trackerSyncCleanup.onProcessing('om_slow', 's-slow');
    trackerSyncCleanup.onReplied('s-slow'); // schedules cleanup in 15ms while addReaction is still pending
    await new Promise((r) => setTimeout(r, 40));
    expect(trackerSyncCleanup.getState('om_slow')).toBe('DONE');
    releaseSlowAdd();
    await trackerSyncCleanup.flush();
    trackerSyncCleanup.dispose();
  });
});

describe('4. src/notify-card.ts branch closure', () => {
  it('covers whitespace-only markdown fallback, multi-section fitting elements, and splitParagraph empty trailing current', () => {
    // 1. Whitespace-only markdown in non-plain mode -> L401 implicit-else & L408
    const emptyCards = buildCards({ markdown: '   \n\t  ' });
    expect(emptyCards).toHaveLength(1);

    // 2. Multi-section document: total > CARD_BYTE_LIMIT, each section < CARD_BYTE_LIMIT -> L324 [element]
    const sectionBody = 'a'.repeat(11_000);
    const multiSectionMd = `## 第一节\n\n${sectionBody}\n\n## 第二节\n\n${sectionBody}\n\n## 第三节\n\n${sectionBody}`;
    const multiCards = buildCards({ summary: '多节报告', markdown: multiSectionMd });
    expect(multiCards.length).toBeGreaterThan(1);
    for (const card of multiCards) {
      expect(Buffer.byteLength(JSON.stringify(card), 'utf8')).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
    }

    // 3. Plain oversized single paragraph ending with trailing newline where last line fills budget -> L251 implicit-else
    // Plain card shellBytes with no header + markdown overhead leaves exact budget = CARD_BYTE_LIMIT - shellBytes - 30
    const emptyPlainCard = {
      schema: '2.0',
      config: { update_multi: true, width_mode: 'default', summary: { content: '通知' } },
      body: {
        direction: 'vertical',
        padding: '12px 12px 20px 12px',
        vertical_spacing: '8px',
        elements: [],
      },
    };
    const shellBytes = Buffer.byteLength(JSON.stringify(emptyPlainCard), 'utf8');
    const overhead = Buffer.byteLength(JSON.stringify({ tag: 'markdown', content: '' }), 'utf8');
    const exactBudget = CARD_BYTE_LIMIT - shellBytes - overhead;
    // Line 1 is exactBudget bytes -> stays as current; Line 2 is '' -> candidate = line1 + '\n' exceeds budget -> pushes line1, sets current = ''
    const md = `${'x'.repeat(exactBudget)}\n`;
    const cards = buildCards({ plain: true, markdown: md });
    expect(cards.length).toBeGreaterThanOrEqual(1);
  });
});

describe('5. src/tools.ts branch closure', () => {
  it('covers reply_in_thread validation, non-BridgeError resolveTask, null CLI response, card without summary, partial failure without messageId, render without error, and execute catch', async () => {
    const dir = createTempDir('tools-edge-');
    const filePath = path.join(dir, 'note.txt');
    writeFileSync(filePath, 'hello attachment', 'utf8');

    const baseCli = {
      json: vi.fn(async () => ({ message_id: 'om_1' })),
    } as unknown as LarkCli;

    // 1. Invalid reply_in_thread (L272)
    const badThread = await sendNotification(
      { getCli: () => baseCli, getOwner: () => 'ou_1' },
      { text: 'hi', reply_in_thread: 'yes' },
    );
    expect(badThread.ok).toBe(false);
    expect(badThread.error?.code).toBe('invalid-reply-in-thread');

    // 2. resolveTask throws non-BridgeError (L231)
    const nonBridgeErr = await sendNotification(
      {
        getCli: () => baseCli,
        getOwner: () => 'ou_1',
        resolveTask: async () => {
          throw new Error('disk io failure');
        },
      },
      { text: 'hi', worker_id: 'w1' },
    );
    expect(nonBridgeErr.ok).toBe(false);
    expect(nonBridgeErr.error?.code).toBe('task-ledger-unavailable');
    expect(nonBridgeErr.error?.message).toContain('disk io failure');

    // 3. cli.json returns null (L358)
    const nullCli = {
      json: vi.fn(async () => null),
    } as unknown as LarkCli;
    const nullRes = await sendNotification(
      { getCli: () => nullCli, getOwner: () => 'ou_1' },
      { text: 'hi' },
    );
    expect(nullRes.ok).toBe(true);
    expect(nullRes.messageId).toBeUndefined();

    // 4. Interactive card with worker_id and NO title -> onCardSent receives extracted body excerpt
    const cardSent = vi.fn();
    const cardRes = await sendNotification(
      {
        getCli: () => baseCli,
        getOwner: () => 'ou_1',
        resolveTask: async () => ({ id: 'w1', title: '任务一', sessionId: 's1' }),
        onCardSent: cardSent,
      },
      { text: 'card body', worker_id: 'w1' },
    );
    expect(cardRes.ok).toBe(true);
    expect(cardSent).toHaveBeenCalledWith('om_1', {
      summary: 'card body',
      taskId: 'w1',
      taskTitle: '任务一',
    });

    // 5. Partial send failure when first message returned no message_id (L410, L412)
    let sendAttempt = 0;
    const partialCli = {
      json: vi.fn(async () => {
        sendAttempt += 1;
        if (sendAttempt === 1) return {};
        throw new Error('second item failed');
      }),
    } as unknown as LarkCli;
    const partialRes = await sendNotification(
      { getCli: () => partialCli, getOwner: () => 'ou_1' },
      { text: 'body first', attachments: [filePath] },
      dir,
    );
    expect(partialRes.ok).toBe(false);
    expect(partialRes.error?.sentCount).toBe(1);
    expect(partialRes.error?.firstMessageId).toBeUndefined();

    // 6. output.render when ok: false and error is undefined (L503)
    const tool = buildNotifyTool({
      getCli: () => baseCli,
      getOwner: () => 'ou_1',
      isBridgeAgent: async () => true,
    });
    const rendered = tool.output?.render?.({}, { ok: false });
    expect(rendered).toEqual([{ type: 'text', text: '发送失败（unknown）：发送失败' }]);

    // 7. execute() catch for BridgeError and generic Error (L519)
    const fakeExec = {
      agent: { session: { id: 's1', header: { cwd: dir } } },
    } as unknown as ToolRunContext;

    const toolBridgeErr = buildNotifyTool({
      getCli: () => baseCli,
      getOwner: () => {
        throw new BridgeError('custom-bridge', 'bridge boom');
      },
      isBridgeAgent: async () => true,
    });
    const resBridgeErr = (await toolBridgeErr.execute({ text: 'hi' }, fakeExec)) as NotifyResult;
    expect(resBridgeErr).toEqual({
      ok: false,
      error: { code: 'custom-bridge', message: 'bridge boom' },
    });

    const toolGenericErr = buildNotifyTool({
      getCli: () => baseCli,
      getOwner: () => {
        throw new Error('generic boom');
      },
      isBridgeAgent: async () => true,
    });
    const resGenericErr = (await toolGenericErr.execute({ text: 'hi' }, fakeExec)) as NotifyResult;
    expect(resGenericErr).toEqual({
      ok: false,
      error: { code: 'send-failed', message: 'generic boom' },
    });
  });
});

describe('6. src/notify-tasks.ts branch closure', () => {
  it('covers all 9 uncovered branches across readActiveTasks, resolveTask, readArchivedTask, and findTaskByThreadOrRoot', async () => {
    const emptyHome = createTempDir('nt-empty-');
    // 1. findTaskByThreadOrRoot with workspaceRoot === null (L150)
    expect(await findTaskByThreadOrRoot({ threadId: 'omt_1' }, emptyHome)).toBeUndefined();

    // 2. findTaskByThreadOrRoot with invalid ledger (L153)
    const invalidHome = createTempDir('nt-invalid-home-');
    const invalidWs = createTempDir('nt-invalid-ws-');
    writeBridgeStateFile(invalidHome, invalidWs);
    writeFileSync(path.join(invalidWs, 'message-task-status.json'), '{not-valid-json', 'utf8');
    expect(await findTaskByThreadOrRoot({ threadId: 'omt_1' }, invalidHome)).toBeUndefined();

    // 3. Valid workspace with active tasks (full, threadId-only, rootMessageId-only) + malformed archives
    const home = createTempDir('nt-valid-home-');
    const ws = createTempDir('nt-valid-ws-');
    writeBridgeStateFile(home, ws);
    writeLedger(ws, [
      {
        id: 'task-20260401130001-0001',
        title: '完整任务',
        sessionId: 'sess-full',
        status: 'in_progress',
        rootMessageId: 'om_full_root',
        threadId: 'omt_full',
      },
      {
        id: 'task-20260401130002-0002',
        title: '仅话题任务',
        sessionId: 'sess-t-only',
        status: 'in_progress',
        threadId: 'omt_only',
      },
      {
        id: 'task-20260401130003-0003',
        title: '仅根消息任务',
        sessionId: 'sess-r-only',
        status: 'in_progress',
        rootMessageId: 'om_root_only',
      },
    ]);

    // readActiveTasks includes rootMessageId & threadId (L55, L56)
    const activeSnap = await readActiveTasks(home);
    expect(activeSnap.available).toBe(true);
    const fullActive = activeSnap.tasks.find((t) => t.id === 'task-20260401130001-0001');
    expect(fullActive?.rootMessageId).toBe('om_full_root');
    expect(fullActive?.threadId).toBe('omt_full');

    // resolveTask includes threadId (L132)
    const resolvedFull = await resolveTask('task-20260401130001-0001', home);
    expect(resolvedFull.threadId).toBe('omt_full');

    // findTaskByThreadOrRoot active without rootMessageId (L168) and without threadId (L169)
    const foundThreadOnly = await findTaskByThreadOrRoot({ threadId: 'omt_only' }, home);
    expect(foundThreadOnly?.id).toBe('task-20260401130002-0002');
    expect(foundThreadOnly?.rootMessageId).toBeUndefined();

    const foundRootOnly = await findTaskByThreadOrRoot({ rootId: 'om_root_only' }, home);
    expect(foundRootOnly?.id).toBe('task-20260401130003-0003');
    expect(foundRootOnly?.threadId).toBeUndefined();

    // readArchivedTask: JSON array (L79) and mismatched id / invalid fields (L81)
    const archArrayDir = path.join(ws, 'archive', 'arch-array');
    mkdirSync(archArrayDir, { recursive: true });
    writeFileSync(path.join(archArrayDir, 'task.json'), '[]', 'utf8');
    await expect(resolveTask('arch-array', home)).rejects.toThrow('Worker 不存在或已结束');

    const archBadFieldsDir = path.join(ws, 'archive', 'arch-bad-fields');
    mkdirSync(archBadFieldsDir, { recursive: true });
    writeFileSync(
      path.join(archBadFieldsDir, 'task.json'),
      JSON.stringify({ id: 'different-id', title: 't', sessionId: 's' }),
      'utf8',
    );
    await expect(resolveTask('arch-bad-fields', home)).rejects.toThrow('Worker 不存在或已结束');
  });
});
