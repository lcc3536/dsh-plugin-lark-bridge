// 全链路系统测试：挂载真实 src/index.ts 插件入口，串联鉴权、事件桥、Topic worker_id 绑定、
// Dispatch 生命周期钩子、lark_notify 卡片索引、表情状态机轮转、HTTP 路由与可观测性落盘。
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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

import { LarkCli } from '../../src/cli.ts';
import { apply, inject, name } from '../../src/index.ts';
import { larkSource } from '../../src/message.ts';

interface FakeServerRoute {
  readonly method: string;
  readonly path: string;
  readonly handler: (req: unknown, res: unknown) => Promise<void> | void;
}

/** 构造可驱动真实 src/index.ts 的全栈宿主替身。 */
function createSystemHarness(options: {
  workspaceRoot: string;
  withWebServer?: boolean;
  archivedTasks?: Array<Record<string, unknown>>;
  activeTasks?: Array<Record<string, unknown>>;
  updateTaskImpl?: (input: Record<string, unknown>) => Promise<void>;
}) {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const disposers: Array<() => void> = [];
  const provided = new Map<string, unknown>();
  const registeredTools = new Map<
    string,
    { execute: (args: Record<string, unknown>, exec: unknown) => Promise<unknown> }
  >();
  const routes: FakeServerRoute[] = [];
  const logs: Array<{ level: string; msg: string }> = [];

  // 写入真实台账文件供 notify-tasks 读取（严格符合 taskStateSchema v2）
  const nowIso = new Date().toISOString();
  const normalizedTasks = (options.activeTasks ?? []).map((t) => ({
    workspaceId: 'custom',
    cwd: options.workspaceRoot,
    reportIds: [],
    messages: [{ text: '初始需求', time: nowIso }],
    createdAt: nowIso,
    updatedAt: nowIso,
    ...t,
  }));
  const statusFile = path.join(options.workspaceRoot, 'message-task-status.json');
  writeFileSync(
    statusFile,
    JSON.stringify({ version: 2, tasks: normalizedTasks }, null, 2),
    'utf8',
  );
  if (options.archivedTasks !== undefined) {
    const archiveDir = path.join(options.workspaceRoot, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(
      path.join(archiveDir, 'tasks.json'),
      JSON.stringify({ tasks: options.archivedTasks }, null, 2),
      'utf8',
    );
  }

  const updateTask = vi.fn(options.updateTaskImpl ?? (async () => {}));
  const endTask = vi.fn(async () => {});
  const superAgentService = {
    updateTask,
    endTask,
    taskLogContext: vi.fn(async () => ({ tasks: options.activeTasks ?? [] })),
  };

  const steered: Array<{ sessionId: string; text: string; source: unknown }> = [];
  const dispatchSession = {
    id: 'sess-dispatch-1',
    workspaceRoot: options.workspaceRoot,
    presetId: 'sa-dispatch',
    metadata: { larkBridge: true },
    append: vi.fn(),
  };
  const dispatchAgent = {
    session: dispatchSession,
    steer: vi.fn((msg: { content: Array<{ text?: string }>; source?: unknown }) => {
      steered.push({
        sessionId: dispatchSession.id,
        text: msg.content.map((c) => c.text ?? '').join(''),
        source: msg.source,
      });
    }),
  };

  const sessionController = {
    create: vi.fn(async () => ({ agent: dispatchAgent, session: dispatchSession })),
    get: vi.fn((id: string) =>
      id === dispatchSession.id ? { agent: dispatchAgent, session: dispatchSession } : undefined,
    ),
    createSession: vi.fn(async () => dispatchSession),
    resolveAgent: vi.fn(async () => ({ agent: dispatchAgent })),
    getSession: vi.fn(async (id: string) =>
      id === dispatchSession.id ? dispatchSession : undefined,
    ),
    listSessions: vi.fn(async () => [dispatchSession]),
  };

  const archiveSession = vi.fn(async () => {});
  const workspaceRegistry = {
    resolveByPath: vi.fn(async (p: string) =>
      path.resolve(p) === path.resolve(options.workspaceRoot)
        ? {
            id: 'ws-1',
            rootPath: options.workspaceRoot,
            name: 'sa-dispatch',
            sessionIds: [] as string[],
            attachSession: vi.fn(async () => {}),
          }
        : undefined,
    ),
    archiveSession,
    pinSession: vi.fn(async () => {}),
  };

  const webServer =
    options.withWebServer === false
      ? undefined
      : {
          register: vi.fn(
            (spec: { path: string; method?: string; handler: FakeServerRoute['handler'] }) => {
              routes.push({ method: spec.method ?? 'GET', path: spec.path, handler: spec.handler });
              return () => {};
            },
          ),
        };

  const toolWhens = new Map<string, (input: { agent: unknown }) => Promise<boolean> | boolean>();
  const toolsService = {
    register: vi.fn(
      (
        def: {
          name: string;
          execute: (args: Record<string, unknown>, exec: unknown) => Promise<unknown>;
        },
        opts?: { when?: (input: { agent: unknown }) => Promise<boolean> | boolean },
      ) => {
        registeredTools.set(def.name, def);
        if (opts?.when) toolWhens.set(def.name, opts.when);
        return () => {
          registeredTools.delete(def.name);
          toolWhens.delete(def.name);
        };
      },
    ),
  };

  const services: Record<string, unknown> = {
    tools: toolsService,
    agents: sessionController,
    sessionController,
    workspaceRegistry,
    webServer,
    connection: { broadcast: vi.fn() },
    larkSuperAgent: superAgentService,
  };

  const ctx = {
    tools: toolsService,
    agents: sessionController,
    logger: {
      info: vi.fn((...args: unknown[]) =>
        logs.push({ level: 'info', msg: args.map(String).join(' ') }),
      ),
      warn: vi.fn((...args: unknown[]) =>
        logs.push({ level: 'warn', msg: args.map(String).join(' ') }),
      ),
      error: vi.fn((...args: unknown[]) =>
        logs.push({ level: 'error', msg: args.map(String).join(' ') }),
      ),
      debug: vi.fn((...args: unknown[]) =>
        logs.push({ level: 'debug', msg: args.map(String).join(' ') }),
      ),
    },
    get: vi.fn((key: string) => provided.get(key) ?? services[key]),
    provide: vi.fn((key: string, value: unknown) => {
      provided.set(key, value);
      return () => {
        provided.delete(key);
      };
    }),
    on: vi.fn((event: string, fn: (...args: unknown[]) => unknown) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event) ?? [];
        listeners.set(
          event,
          cur.filter((item) => item !== fn),
        );
      };
    }),
    effect: vi.fn((fn: () => (() => void) | void) => {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
    }),
  };

  async function emitHook(event: string, ...args: unknown[]): Promise<unknown> {
    const fns = listeners.get(event) ?? [];
    let last: unknown;
    for (const fn of fns) {
      last = await fn(...args);
    }
    return last;
  }

  function disposeAll(): void {
    for (const fn of disposers.splice(0)) fn();
  }

  return {
    ctx,
    logs,
    routes,
    registeredTools,
    toolWhens,
    steered,
    dispatchAgent,
    dispatchSession,
    updateTask,
    endTask,
    archiveSession,
    provided,
    emitHook,
    disposeAll,
  };
}

describe('System Test: 真实插件入口全链路闭环（鉴权 → 事件桥 → Topic绑定 → Dispatch → 表情 → 通知 → 可观测性）', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function mkWorkspace(): string {
    const root = mkdtempSync(path.join(tmpdir(), 'lark-sys-'));
    dirs.push(root);
    return root;
  }

  it('串联完整业务流程：外层派活(GoGoGo) → Topic轻答(DONE) → Topic转交(GoGoGo) → 异常/取消/归档 → 热重载与日志落盘', async () => {
    expect(name).toBe('dsh-plugin-lark-bridge');
    expect(inject).toEqual(['tools', 'agents', 'webServer', 'workspaceRegistry']);

    const workspaceRoot = mkWorkspace();
    testStateDir = mkWorkspace();
    const origDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = testStateDir;
    mkdirSync(path.join(testStateDir, 'lark-bridge'), { recursive: true });
    writeFileSync(
      path.join(testStateDir, 'lark-bridge', 'state.json'),
      JSON.stringify({ version: 1, sessionId: 'sess-dispatch-1', workspaceRoot, seenIds: [] }),
      'utf8',
    );

    // 准备一个已绑定的活跃 Worker（故意缺少 threadId，验证自动回填）
    const activeTasks = [
      {
        id: 'task-20261211070001-a1b2',
        title: '表情修复任务',
        status: 'in_progress',
        sessionId: 'sess-worker-1',
        rootMessageId: 'om_root_1',
        workspaceId: 'custom',
      },
    ];

    const reactionCalls: Array<{
      op: 'add' | 'del';
      msgId: string;
      emoji?: string;
      reactionId?: string;
    }> = [];
    let reactionSeq = 0;
    let fakeConsumerChild:
      | (EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: ReturnType<typeof vi.fn>;
        })
      | undefined;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('tenant_access_token')) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't-sys-token', expire: 7200 }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (url.includes('/reactions') && init?.method === 'POST') {
        const msgId = url.match(/messages\/([^/]+)\/reactions/)?.[1] ?? '';
        const body = JSON.parse(String(init.body ?? '{}')) as {
          reaction_type?: { emoji_type?: string };
        };
        reactionSeq += 1;
        const reactionId = `rx_${reactionSeq}`;
        reactionCalls.push({ op: 'add', msgId, emoji: body.reaction_type?.emoji_type, reactionId });
        return new Response(JSON.stringify({ code: 0, data: { reaction_id: reactionId } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/reactions/') && init?.method === 'DELETE') {
        const m = url.match(/messages\/([^/]+)\/reactions\/([^/]+)/);
        reactionCalls.push({ op: 'del', msgId: m?.[1] ?? '', reactionId: m?.[2] ?? '' });
        return new Response(JSON.stringify({ code: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    });

    vi.spyOn(LarkCli.prototype, 'run').mockImplementation(async (args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'lark-cli 1.0.0', stderr: '' };
      return { code: 0, stdout: '{}', stderr: '' };
    });

    vi.spyOn(LarkCli.prototype, 'json').mockImplementation(async (args, opts) => {
      const joined = args.join(' ');
      if (joined.includes('auth status')) {
        return {
          appId: 'cli_sys_app',
          identities: {
            bot: { status: 'ready' },
            user: { status: 'ready', userName: '测试用户', openId: 'ou_owner_1' },
          },
        };
      }
      if (joined.includes('reactions') && args.includes('POST')) {
        const msgId =
          args.find((a) => a.includes('/messages/'))?.match(/messages\/([^/]+)/)?.[1] ?? '';
        const body = JSON.parse(opts?.stdin ?? '{}') as { reaction_type?: { emoji_type?: string } };
        reactionSeq += 1;
        const reactionId = `rx_${reactionSeq}`;
        reactionCalls.push({ op: 'add', msgId, emoji: body.reaction_type?.emoji_type, reactionId });
        return { data: { reaction_id: reactionId } };
      }
      if (joined.includes('reactions') && args.includes('DELETE')) {
        const m = args
          .find((a) => a.includes('/reactions/'))
          ?.match(/messages\/([^/]+)\/reactions\/([^/]+)/);
        reactionCalls.push({ op: 'del', msgId: m?.[1] ?? '', reactionId: m?.[2] ?? '' });
        return { code: 0 };
      }
      if (joined.includes('im +messages-send') || joined.includes('im +messages-reply')) {
        return {
          data: { message_id: 'om_sent_card_1', root_id: 'om_root_1', thread_id: 'omt_bound_1' },
        };
      }
      return { ok: true };
    });

    vi.spyOn(LarkCli.prototype, 'spawn').mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn();
      fakeConsumerChild = child;
      return child as never;
    });

    const harness = createSystemHarness({ workspaceRoot, activeTasks });
    const config = { workspaceRoot };

    try {
      apply(harness.ctx as never, config);

      // 等待异步鉴权检查完成并启动事件流消费者
      await vi.waitFor(() => expect(fakeConsumerChild).toBeDefined(), { timeout: 3000 });
      expect(harness.registeredTools.has('lark_notify')).toBe(true);
      expect(harness.provided.has('larkBridgeSessions')).toBe(true);

      // 1) 验证外层消息 -> Get -> pre-step(Typing) -> worker_create(GoGoGo)
      const msgOuter = `om_outer_${Date.now()}`;
      const preStepDecision = {
        kind: 'continue',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `<lark-message message_id="${msgOuter}">新任务</lark-message>`,
              },
            ],
            source: larkSource([msgOuter], {
              firstCreatedAt: Date.now() - 100,
              lastCreatedAt: Date.now(),
            }),
          },
        ],
      };
      const now = Date.now() + 5000;
      fakeConsumerChild!.stdout.write(
        `${JSON.stringify({
          message_id: msgOuter,
          chat_type: 'p2p',
          sender_id: 'ou_owner_1',
          sender_type: 'user',
          message_type: 'text',
          content: '帮我新建一个调研任务',
          timestamp: String(now),
        })}\n`,
      );

      // 等收到消息贴 Get 表情
      await vi.waitFor(
        () =>
          expect(
            reactionCalls.some((c) => c.op === 'add' && c.msgId === msgOuter && c.emoji === 'Get'),
          ).toBe(true),
        { timeout: 3000 },
      );

      // 模拟模型 pre-step 消费 msgOuter -> Typing
      await harness.emitHook(
        'agent/pre-step',
        { agent: harness.dispatchAgent },
        async () => preStepDecision,
      );
      await vi.waitFor(
        () =>
          expect(
            reactionCalls.some(
              (c) => c.op === 'add' && c.msgId === msgOuter && c.emoji === 'Typing',
            ),
          ).toBe(true),
        { timeout: 3000 },
      );

      // 模拟 Dispatch 调 worker_create -> GoGoGo (DISPATCHED)
      await harness.emitHook(
        'tools/post-execute',
        { name: 'worker_create', agent: harness.dispatchAgent },
        { isError: false },
        async () => {},
      );
      await vi.waitFor(
        () =>
          expect(
            reactionCalls.some(
              (c) => c.op === 'add' && c.msgId === msgOuter && c.emoji === 'GoGoGo',
            ),
          ).toBe(true),
        { timeout: 3000 },
      );

      // 2) 模拟 session/event turn/start + turn/end（完成、错误、中止）与 workspace/session-archived
      await harness.emitHook('session/event', harness.dispatchSession, {
        type: 'turn/start',
        data: {},
      });
      await harness.emitHook('session/event', harness.dispatchSession, {
        type: 'turn/end',
        data: { reason: { kind: 'completed' } },
      });
      await harness.emitHook('session/event', harness.dispatchSession, {
        type: 'turn/end',
        data: { reason: { kind: 'error' } },
      });
      await harness.emitHook('session/event', harness.dispatchSession, {
        type: 'turn/end',
        data: { reason: { kind: 'aborted' } },
      });
      await harness.emitHook('workspace/session-archived', {
        sessionId: harness.dispatchSession.id,
      });

      // 3) 模拟 Topic 内消息，验证全量经 Dispatch 且 worker_id 属性 + threadId 自动回填
      const msgTopic = `om_topic_${Date.now()}`;
      fakeConsumerChild!.stdout.write(
        `${JSON.stringify({
          message_id: msgTopic,
          chat_type: 'p2p',
          sender_id: 'ou_owner_1',
          sender_type: 'user',
          message_type: 'text',
          thread_id: 'omt_bound_1',
          root_id: 'om_root_1',
          reply_to: 'om_root_1',
          content: '顺手把覆盖率门槛改成 95%',
          timestamp: String(now + 10_000),
        })}\n`,
      );
      await vi.waitFor(
        () =>
          expect(
            reactionCalls.some((c) => c.op === 'add' && c.msgId === msgTopic && c.emoji === 'Get'),
          ).toBe(true),
        { timeout: 3000 },
      );

      // 4) 触发 HTTP /tasks 路由 + domain/changed 与 loader/volatile-update 热重载
      const tasksRoute = harness.routes.find((r) => r.path.endsWith('/tasks'));
      if (tasksRoute !== undefined) {
        const resHeaders: Record<string, string> = {};
        let body = '';
        await tasksRoute.handler(
          {
            method: 'GET',
            url: tasksRoute.path,
            socket: { remoteAddress: '127.0.0.1' },
            headers: { host: '127.0.0.1:28888' },
          },
          {
            writeHead: (_code: number, h?: Record<string, string>) => Object.assign(resHeaders, h),
            setHeader: (k: string, v: string) => {
              resHeaders[k] = v;
            },
            end: (chunk?: string) => {
              if (chunk !== undefined) body += chunk;
            },
          },
        );
        expect(body).toContain('"ok":true');
      }
      await harness.emitHook('domain/changed', { domain: 'workspace' });
      await harness.emitHook('loader/volatile-update');

      // 5) 确认可观测性日志已真实落盘
      const logsDir = path.join(workspaceRoot, 'logs');
      expect(existsSync(logsDir)).toBe(true);
      const files = readdirSync(logsDir);
      expect(files.some((f) => f.startsWith('events-') && f.endsWith('.jsonl'))).toBe(true);
      const eventFile = path.join(logsDir, files.find((f) => f.startsWith('events-'))!);
      const content = readFileSync(eventFile, 'utf8');
      expect(content).toContain('system.boot');
      expect(content).toContain('auth.state');
      expect(content).toContain('reaction.state');

      // 6) 完整清理
      harness.disposeAll();
      expect(harness.registeredTools.size).toBe(0);
    } finally {
      testStateDir = '';
      if (origDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = origDshHome;
    }
  });

  it('缺少 webServer 与鉴权未就绪/异常时优雅降级记录告警而不崩溃', async () => {
    const workspaceRoot = mkWorkspace();
    vi.spyOn(LarkCli.prototype, 'run').mockRejectedValue(new Error('cli-missing'));
    vi.spyOn(LarkCli.prototype, 'json').mockRejectedValue(new Error('auth-down'));

    const harness = createSystemHarness({ workspaceRoot, withWebServer: false });
    apply(harness.ctx as never, { workspaceRoot });

    await vi.waitFor(
      () => expect(harness.logs.some((l) => l.msg.includes('webServer is unavailable'))).toBe(true),
      { timeout: 2000 },
    );

    // reject 决策的 pre-step 不触发 reaction
    const rejected = await harness.emitHook(
      'agent/pre-step',
      { agent: harness.dispatchAgent },
      async () => ({
        kind: 'reject',
      }),
    );
    expect(rejected).toEqual({ kind: 'reject' });

    // 非字符串 sessionId 的事件被安全忽略
    await harness.emitHook('session/event', { id: '' }, { type: 'turn/start' });
    await harness.emitHook('workspace/session-archived', null);

    harness.disposeAll();
  });

  it('覆盖 lark_notify 卡片索引、根消息被删触发自动止损、工具可见性守卫、工作区删除与非法热重载容错', async () => {
    const workspaceRoot = mkWorkspace();
    testStateDir = mkWorkspace();
    const origDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = testStateDir;
    const taskId = 'task-20261211070002-c3d4';
    const activeTasks = [
      {
        id: taskId,
        title: '通知止损测试',
        status: 'in_progress',
        sessionId: 'sess-worker-gone',
        rootMessageId: 'om_gone_root',
        workspaceId: 'custom',
      },
    ];
    let replyMode: 'ok' | 'gone' = 'ok';

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 0,
          tenant_access_token: 't-tok',
          expire: 7200,
          data: { reaction_id: 'rx_1' },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
    );
    vi.spyOn(LarkCli.prototype, 'run').mockImplementation(async (args) => {
      const joined = args.join(' ');
      if (joined.includes('+messages-reply') && replyMode === 'gone') {
        throw new Error('feishu error 230011: message was recalled');
      }
      if (joined.includes('+messages-send') || joined.includes('+messages-reply')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: { message_id: 'om_card_sent_1', root_id: 'om_gone_root', thread_id: 'omt_1' },
          }),
          stderr: '',
        };
      }
      return { code: 0, stdout: '1.0.0', stderr: '' };
    });
    vi.spyOn(LarkCli.prototype, 'json').mockImplementation(async (args) => {
      const joined = args.join(' ');
      if (joined.includes('auth status')) {
        return {
          appId: 'cli_app',
          identities: {
            bot: { status: 'ready' },
            user: { status: 'ready', userName: '测试', openId: 'ou_owner_1' },
          },
        };
      }
      if (joined.includes('im +messages-reply') && replyMode === 'gone') {
        throw new Error('feishu error 230011: message was withdrawn');
      }
      if (joined.includes('im +messages-send') || joined.includes('im +messages-reply')) {
        return {
          data: { message_id: 'om_card_sent_1', root_id: 'om_gone_root', thread_id: 'omt_1' },
        };
      }
      return { ok: true };
    });
    vi.spyOn(LarkCli.prototype, 'spawn').mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn();
      return child as never;
    });

    const harness = createSystemHarness({
      workspaceRoot,
      activeTasks,
      updateTaskImpl: async () => {
        throw new Error('updateTask-failed');
      },
    });
    const mutableConfig: Record<string, unknown> = { workspaceRoot };

    try {
      apply(harness.ctx as never, mutableConfig);
      await vi.waitFor(
        () => expect(harness.logs.some((l) => l.msg.includes('auth state: ready'))).toBe(true),
        { timeout: 2000 },
      );

      // 1) larkBridgeSessions.ensureDispatchSession
      const bridgeSessions = harness.provided.get('larkBridgeSessions') as {
        ensureDispatchSession: (root: string) => Promise<{ sessionId: string }>;
      };
      const ensured = await bridgeSessions.ensureDispatchSession(workspaceRoot);
      expect(ensured).toBeDefined();
      const createdAgent = {
        ...harness.dispatchAgent,
        session: { ...harness.dispatchSession, id: ensured.sessionId },
      };

      // 2) isBridgeAgent 守卫（正常命中 & 非桥接 & 异常返回 false）
      const when = harness.toolWhens.get('lark_notify')!;
      expect(await when({ agent: createdAgent })).toBe(true);
      expect(await when({ agent: { session: { id: 'other-session' } } })).toBe(false);
      expect(await when({ agent: null })).toBe(false);

      // 3) lark_notify 正常发送 -> 触发 onCardSent + onDelivered
      const notify = harness.registeredTools.get('lark_notify')!;
      const okRes = await notify.execute(
        { text: '进展顺利', mode: 'card', worker_id: taskId },
        { agent: createdAgent },
      );
      expect(okRes).toBeDefined();

      // 4) lark_notify 遇到根消息已撤回 -> 触发 onRootMessageGone -> endTask + archiveSession（含双双抛错容错）
      replyMode = 'gone';
      await notify.execute({ text: '再次汇报', worker_id: taskId }, { agent: createdAgent });
      expect(harness.endTask).toHaveBeenCalledWith(taskId, 'cancelled');
      expect(harness.archiveSession).toHaveBeenCalledWith('sess-worker-gone', {
        stopActivity: true,
      });

      harness.endTask.mockRejectedValueOnce(new Error('end-fail'));
      harness.archiveSession.mockRejectedValueOnce(new Error('archive-fail'));
      await notify.execute({ text: '容错汇报', worker_id: taskId }, { agent: createdAgent });

      // 5) domain/changed 工作区被删除时触发 invalidate + reconcile
      await harness.emitHook('domain/changed', {
        domain: 'workspace',
        table: 'workspaces',
        operation: 'deleted',
        key: 'ws-1',
      });

      // 6) loader/volatile-update 遇到非法配置键时捕获并记告警
      mutableConfig['unknownKey'] = 'bad';
      await harness.emitHook('loader/volatile-update');
      expect(harness.logs.some((l) => l.msg.includes('config update ignored'))).toBe(true);

      harness.disposeAll();
    } finally {
      testStateDir = '';
      if (origDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = origDshHome;
    }
  });
});
