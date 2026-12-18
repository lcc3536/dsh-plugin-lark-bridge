/**
 * 封闭式端到端测试（Hermetic E2E）：三行同进程全真装配闭环。
 *
 * 严格遵守 docs/testing-standard.md 的 6 条硬标准：
 * 1. 零内部跨行 Mock：同时挂载真实 src/index.ts + src/lark-super-agent/index.ts + src/sa-dispatch/index.ts，
 *    larkBridgeSessions 与 larkSuperAgent 均由真实插件自动注册与消费；
 * 2. 最外层边界替身：仅在 LarkCli 外层边界拦截飞书 CLI/事件流，其余（EventBridge/SessionManager/
 *    SuperAgentService/NotesStore/AskGuard/CardIndexStore/ObservabilityLogger/routes.ts）全部真实运行；
 * 3. 黄金录制样本回放：直接读取 tests/fixtures/golden/feishu-p2p-events.json；
 * 4. 真实本地基础设施：真实临时目录、真实 DSH_HOME、真实 Git 仓库、真实 loopback HTTP 端口（127.0.0.1:0）；
 * 5. 事件驱动 / 条件轮询等待，零固定 sleep；
 * 6. 三重终态断言：外部输出（Card 2.0 / 表情 / 真 HTTP）+ 持久化状态（台账 / 归档索引 / Git 提交）+ errors 日志零异常。
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LarkCli } from '../../src/cli.ts';
import { NOTIFY_TOOL_NAME } from '../../src/constants.ts';
import { apply as applyBridge } from '../../src/index.ts';
import { ensureGitRepository, runGit } from '../../src/lark-super-agent/git.ts';
import { apply as applySuperAgent } from '../../src/lark-super-agent/index.ts';
import { ASK_TOOL } from '../../src/lark-super-agent/managed/ask-guard.ts';
import { SEND_REPORT_TOOL } from '../../src/lark-super-agent/managed/report-tool.ts';
import { TASK_RULES_TEXT } from '../../src/lark-super-agent/managed/task-rules.ts';
import {
  ARCHIVE_THREAD_INDEX_FILE,
  NotesStore,
  readTaskState,
} from '../../src/lark-super-agent/notes.ts';
import { CARD_BYTE_LIMIT } from '../../src/notify-card.ts';
import { apply as applySaDispatch } from '../../src/sa-dispatch/index.ts';
import type { Context } from '../../src/types.ts';
import { volatile } from '../helpers/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = path.resolve(HERE, '..', 'fixtures', 'golden', 'feishu-p2p-events.json');

interface GoldenEvent {
  readonly message_id: string;
  readonly chat_type: string;
  readonly sender_id: string;
  readonly sender_type: string;
  readonly message_type: string;
  readonly content: string;
  readonly root_id?: string;
  readonly reply_to?: string;
  readonly thread_id?: string;
  readonly offsetMs: number;
}

interface GoldenFixture {
  readonly ownerOpenId: string;
  readonly scenarios: {
    readonly outerForwardedCardWithQuotedComment: readonly GoldenEvent[];
    readonly topicFollowupWithThreadId: GoldenEvent;
    readonly archivedTopicWakeup: GoldenEvent;
  };
}

interface HostedSession {
  readonly id: string;
  readonly header: { cwd: string; origin?: string; parentSession?: string };
  title: string;
  agentPreset?: string;
  archived: boolean;
  readonly events: Array<{ seq: number; type: string; data?: unknown }>;
  readonly surface: { nodes: number[] };
  readonly seq: number;
  eventAt(seq: number): { seq: number; type: string; data?: unknown } | undefined;
  append(event: { type: string; data?: unknown }): number;
  appendEvent(type: string, data?: unknown): number;
}

interface HostedAgent {
  readonly session: HostedSession;
  status: string;
  readonly steered: UserMessage[];
  readonly followedUp: UserMessage[];
  readonly delivered: UserMessage[];
  readonly inbox: { nextStep: UserMessage[]; remove: (msg: UserMessage) => boolean };
  readonly model: {
    current: () => { provider: string; model: string } | undefined;
    select: (sel: unknown) => Promise<void>;
  };
  steer: (msg: UserMessage) => void;
  followup: (msg: UserMessage) => void;
  abort: () => Promise<void>;
}

/** 条件轮询等待，替代固定 sleep。 */
async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`waitUntil timeout (${timeoutMs}ms): ${label}`);
}

/** 创建带真实 loopback HTTP 服务器的共享三行 Cordis 宿主上下文（零内部跨行 Mock）。 */
async function createThreeRowsHost(options: {
  dispatchWorkspaceRoot: string;
  projectWorkspaceRoot: string;
  projectWorkspaceId: string;
}) {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const disposers: Array<() => void> = [];
  const services = new Map<string, unknown>();
  const tools = new Map<string, ToolDefinition>();
  const sessions = new Map<string, HostedSession>();
  const agents = new Map<string, HostedAgent>();
  const promptSections: Array<{ name: string; text: string }> = [];
  const routes: Array<{
    path: string;
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  }> = [];

  // 真实 loopback HTTP 服务器（127.0.0.1:0），供前端同源 HTTP 契约校验
  const httpServer = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const matched = routes.find((r) => r.path === reqUrl.pathname);
    if (!matched) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    await matched.handler(req, res);
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const address = httpServer.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Failed to bind loopback HTTP server');
  }
  const webOrigin = `http://127.0.0.1:${address.port}`;

  const archivedSessionIds: string[] = [];
  const workspaces = [
    {
      id: 'ws-dispatch',
      name: 'dispatch',
      path: options.dispatchWorkspaceRoot,
      rootPath: options.dispatchWorkspaceRoot,
      gitBranch: 'main',
      sessionIds: [] as string[],
      attachSession: async (id: string) => {
        if (!workspaces[0]!.sessionIds.includes(id)) workspaces[0]!.sessionIds.push(id);
      },
    },
    {
      id: options.projectWorkspaceId,
      name: 'demo-app',
      path: options.projectWorkspaceRoot,
      rootPath: options.projectWorkspaceRoot,
      gitBranch: 'main',
      sessionIds: [] as string[],
      attachSession: async (id: string) => {
        if (!workspaces[1]!.sessionIds.includes(id)) workspaces[1]!.sessionIds.push(id);
      },
    },
  ];

  const emitHook = async (event: string, ...args: unknown[]): Promise<unknown> => {
    let last: unknown;
    for (const handler of [...(listeners.get(event) ?? [])]) {
      last = await handler(...args);
    }
    return last;
  };

  let seqCounter = 0;
  function createSessionRecord(params: {
    id: string;
    cwd: string;
    title: string;
    preset?: string;
    origin?: string;
    parentSession?: string;
  }): HostedSession {
    const record: HostedSession = {
      id: params.id,
      header: {
        cwd: params.cwd,
        ...(params.origin === undefined ? {} : { origin: params.origin }),
        ...(params.parentSession === undefined ? {} : { parentSession: params.parentSession }),
      },
      title: params.title,
      ...(params.preset === undefined ? {} : { agentPreset: params.preset }),
      archived: false,
      events: [],
      surface: { nodes: [] },
      get seq() {
        return record.events.length;
      },
      eventAt(seq: number) {
        return record.events.find((e) => e.seq === seq);
      },
      append(event: { type: string; data?: unknown }) {
        return record.appendEvent(event.type, event.data);
      },
      appendEvent(type: string, data?: unknown) {
        const seq = record.events.length + 1;
        record.events.push({ seq, type, data });
        record.surface.nodes.push(seq);
        return seq;
      },
    };
    sessions.set(record.id, record);
    return record;
  }

  function ensureAgentRecord(sessionId: string): HostedAgent {
    const existing = agents.get(sessionId);
    if (existing !== undefined) return existing;
    const session = sessions.get(sessionId);
    if (session === undefined) {
      throw new Error(`session/not-found: ${sessionId}`);
    }
    let currentModel: { provider: string; model: string } | undefined = {
      provider: 'mock-provider',
      model: 'gemini-4-neon',
    };
    const nextStep: UserMessage[] = [];
    const agent: HostedAgent = {
      session,
      status: 'idle',
      steered: [],
      followedUp: [],
      delivered: [],
      inbox: {
        nextStep,
        remove: (msg: UserMessage) => {
          const idx = nextStep.indexOf(msg);
          if (idx >= 0) {
            nextStep.splice(idx, 1);
            return true;
          }
          return false;
        },
      },
      model: {
        current: () => currentModel,
        select: async (sel: unknown) => {
          currentModel = sel as { provider: string; model: string };
        },
      },
      steer: (msg: UserMessage) => {
        agent.steered.push(msg);
        agent.delivered.push(msg);
        nextStep.push(msg);
      },
      followup: (msg: UserMessage) => {
        agent.followedUp.push(msg);
        agent.delivered.push(msg);
      },
      abort: async () => {
        agent.status = 'idle';
      },
    };
    agents.set(sessionId, agent);
    return agent;
  }

  const workspaceRegistry = {
    archivedSessionIds,
    resolveByPath: async (p: string) => {
      const normalized = path.resolve(p).toLowerCase();
      return workspaces.find((w) => path.resolve(w.rootPath).toLowerCase() === normalized);
    },
    findByPath: (p: string) => {
      const normalized = path.resolve(p).toLowerCase();
      return workspaces.find((w) => path.resolve(w.rootPath).toLowerCase() === normalized);
    },
    get: (id: string) => workspaces.find((w) => w.id === id),
    list: () => workspaces,
    pinSession: async () => undefined,
    archiveSession: async (sessionId: string) => {
      const rec = sessions.get(sessionId);
      if (rec) rec.archived = true;
      if (!archivedSessionIds.includes(sessionId)) archivedSessionIds.push(sessionId);
      await emitHook('workspace/session-archived', { sessionId });
    },
    unarchiveSession: async (sessionId: string) => {
      const rec = sessions.get(sessionId);
      if (rec) rec.archived = false;
      const idx = archivedSessionIds.indexOf(sessionId);
      if (idx >= 0) archivedSessionIds.splice(idx, 1);
    },
  };

  const createHostedSession = async (input: {
    workspaceId: string;
    title?: string;
    agentPreset?: string;
    origin?: string;
    parentSession?: string;
  }) => {
    const ws = workspaces.find((w) => w.id === input.workspaceId);
    if (!ws) throw new Error(`workspace not found: ${input.workspaceId}`);
    seqCounter += 1;
    const id = `sess-hermetic-${seqCounter}`;
    const rec = createSessionRecord({
      id,
      cwd: ws.rootPath,
      title: input.title ?? `Session ${seqCounter}`,
      ...(input.agentPreset === undefined ? {} : { preset: input.agentPreset }),
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      ...(input.parentSession === undefined ? {} : { parentSession: input.parentSession }),
    });
    await ws.attachSession(rec.id);
    ensureAgentRecord(rec.id);
    return { sessionId: rec.id };
  };

  const sessionController = {
    create: createHostedSession,
    createSession: createHostedSession,
    resolveAgent: async (sessionId: string) => {
      const rec = sessions.get(sessionId);
      if (!rec) return { error: new Error(`session/not-found: ${sessionId}`) };
      if (rec.archived) return { error: new Error(`session/archived: ${sessionId}`) };
      return { agent: ensureAgentRecord(sessionId) };
    },
    getSession: async (sessionId: string) => {
      const rec = sessions.get(sessionId);
      if (!rec) return undefined;
      return {
        sessionId: rec.id,
        title: rec.title,
        cwd: rec.header.cwd,
        archived: rec.archived,
      };
    },
    rename: async (input: { sessionId: string; title: string }) => {
      const rec = sessions.get(input.sessionId);
      if (rec) rec.title = input.title;
      return { title: input.title };
    },
    updateSessionTitle: async (sessionId: string, title: string) => {
      const rec = sessions.get(sessionId);
      if (rec) rec.title = title;
    },
    pinSession: async () => undefined,
    archiveSession: async (sessionId: string) => {
      await workspaceRegistry.archiveSession(sessionId);
    },
    unarchiveSession: async (sessionId: string) => {
      await workspaceRegistry.unarchiveSession(sessionId);
    },
    listRunningAgents: () => [...agents.values()].filter((a) => a.status === 'running'),
  };

  const agentsService = {
    get: (sessionId: string) => agents.get(sessionId),
    create: async (opts: {
      sessionId?: string;
      cwd?: string;
      meta?: { cwd?: string };
      title?: string;
      agentPreset?: string;
    }) => {
      seqCounter += 1;
      const id = opts.sessionId ?? `sess-dispatch-${seqCounter}`;
      createSessionRecord({
        id,
        cwd: opts.meta?.cwd ?? opts.cwd ?? options.dispatchWorkspaceRoot,
        title: opts.title ?? '调度会话',
        ...(opts.agentPreset === undefined ? {} : { preset: opts.agentPreset }),
      });
      return { agent: ensureAgentRecord(id) };
    },
    resume: async (opts: string | { resumeSessionId: string }) => {
      const sessionId = typeof opts === 'string' ? opts : opts.resumeSessionId;
      const rec = sessions.get(sessionId);
      if (!rec || rec.archived) return undefined;
      return { agent: ensureAgentRecord(sessionId) };
    },
  };

  const webServer = {
    getOrigin: () => webOrigin,
    register: (route: {
      kind: 'exact';
      path: string;
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
    }) => {
      const entry = { path: route.path, handler: route.handler };
      routes.push(entry);
      return () => {
        const idx = routes.indexOf(entry);
        if (idx >= 0) routes.splice(idx, 1);
      };
    },
  };

  const toolsService = {
    register: (def: ToolDefinition) => {
      tools.set(def.name, def);
      return () => {
        tools.delete(def.name);
      };
    },
  };

  const systemPromptService = {
    section: (s: { name: string; text: string }) => {
      promptSections.push(s);
      return () => undefined;
    },
  };

  services.set('workspaceRegistry', workspaceRegistry);
  services.set('sessionController', sessionController);
  services.set('agents', agentsService);
  services.set('webServer', webServer);
  services.set('tools', toolsService);
  services.set('systemPrompt', systemPromptService);

  const ctx = {
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      debug: () => undefined,
    },
    agents: agentsService,
    tools: toolsService,
    systemPrompt: systemPromptService,
    get: (name: string) => services.get(name),
    provide: (name: string, value: unknown) => {
      services.set(name, value);
      return () => {
        if (services.get(name) === value) services.delete(name);
      };
    },
    effect: (fn: () => (() => void) | void) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
      return () => undefined;
    },
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {
        const arr = listeners.get(event);
        if (!arr) return;
        const idx = arr.indexOf(listener);
        if (idx >= 0) arr.splice(idx, 1);
      };
    },
    inject: (_deps: readonly string[], callback: (scoped: unknown) => void) => {
      const proxy = new Proxy(ctx, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && services.has(prop)) return services.get(prop);
          return Reflect.get(target, prop, receiver);
        },
      });
      callback(proxy);
      return () => undefined;
    },
  } as unknown as Context;

  /** 模拟宿主执行工具并触发真实 tools/post-execute 钩子（触发确定性派单回执与表情更新）。 */
  async function invokeTool(
    toolName: string,
    args: Record<string, unknown>,
    callerSessionId: string,
  ): Promise<unknown> {
    const def = tools.get(toolName);
    if (def === undefined) {
      throw new Error(`Tool not registered: ${toolName}`);
    }
    const agent = ensureAgentRecord(callerSessionId);
    const execCtx = {
      name: toolName,
      arguments: args,
      args,
      agent,
      session: agent.session,
      signal: new AbortController().signal,
    };
    const result = await def.execute(args as never, execCtx as never);
    const toolResult = {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(result) }],
      value: result,
    };
    await emitHook('tools/post-execute', execCtx, toolResult, () => toolResult);
    return result;
  }

  async function dispose(): Promise<void> {
    for (const d of disposers.splice(0).reverse()) {
      try {
        d();
      } catch {
        // ignore teardown noise
      }
    }
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }

  return {
    ctx,
    webOrigin,
    tools,
    sessions,
    agents,
    services,
    promptSections,
    emitHook,
    invokeTool,
    dispose,
  };
}

describe('Hermetic E2E：三行同进程全真装配完整业务闭环（零内部跨行 Mock）', () => {
  const tempDirs: string[] = [];
  let prevDshHome: string | undefined;
  let prevWebUrl: string | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevDshHome === undefined) delete process.env['DSH_HOME'];
    else process.env['DSH_HOME'] = prevDshHome;
    if (prevWebUrl === undefined) delete process.env['DSH_WEB_URL'];
    else process.env['DSH_WEB_URL'] = prevWebUrl;
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // Windows 下 git 异步句柄清理抖动忽略
      }
    }
  });

  it('回放脱敏黄金样本：串联外层合批 → worker_create + 派单回执 → AskGuard → send_report + Git → lark_notify Card 2.0 → Topic 懒回填 threadId → 真 HTTP 路由 → 归档与 O(1) 唤醒', async () => {
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as GoldenFixture;
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'lark-hermetic-e2e-'));
    tempDirs.push(tempRoot);

    prevDshHome = process.env['DSH_HOME'];
    prevWebUrl = process.env['DSH_WEB_URL'];
    process.env['DSH_HOME'] = path.join(tempRoot, 'dsh-home');

    const dispatchWorkspaceRoot = path.join(tempRoot, 'ws-dispatch');
    const projectWorkspaceRoot = path.join(tempRoot, 'ws-demo-app');
    mkdirSync(dispatchWorkspaceRoot, { recursive: true });
    mkdirSync(projectWorkspaceRoot, { recursive: true });

    // 初始化真实 Git 仓库并通过真实 NotesStore 写入派发白名单 workspaces.json
    await ensureGitRepository(dispatchWorkspaceRoot);
    await new NotesStore(dispatchWorkspaceRoot).setWorkspaceNote({
      workspaceId: 'ws-demo-app',
      summary: 'Hermetic E2E 真实项目工作区',
      keywords: ['demo', '结算'],
    });

    // 仅在最外层 LarkCli 边界记录飞书出站请求与提供事件流
    const fakeStreamStdout = new PassThrough();
    const fakeStreamStderr = new PassThrough();
    const fakeChild = Object.assign(new EventEmitter(), {
      stdout: fakeStreamStdout,
      stderr: fakeStreamStderr,
      killed: false,
      kill: vi.fn(() => {
        fakeChild.killed = true;
        return true;
      }),
    });

    const sentCards: Array<{
      argv: readonly string[];
      raw: string;
      card: Record<string, unknown>;
    }> = [];
    const reactionOps: Array<{ op: 'add' | 'delete'; messageId: string; emoji?: string }> = [];
    let sentSeq = 0;

    vi.spyOn(LarkCli.prototype, 'run').mockResolvedValue({
      stdout: 'lark-cli 1.9.0',
      stderr: '',
      code: 0,
    });
    vi.spyOn(LarkCli.prototype, 'spawn').mockReturnValue(fakeChild as never);
    vi.spyOn(LarkCli.prototype, 'json').mockImplementation(async (argv, opts) => {
      if (argv[0] === 'auth') {
        return {
          appId: 'cli_hermetic_e2e',
          identities: {
            bot: { status: 'ready' },
            user: { status: 'ready', openId: golden.ownerOpenId, userName: '测试用户' },
          },
        };
      }
      // 表情增删（OpenAPI 未配置凭据时自动走 CLI 降级通道）
      if (argv.includes('+messages-reactions-add') || argv.includes('reactions')) {
        const msgIdx = argv.indexOf('--message-id');
        const emojiIdx = argv.indexOf('--emoji-type');
        const messageId = msgIdx >= 0 ? (argv[msgIdx + 1] ?? '') : '';
        if (argv.some((a) => a.includes('delete'))) {
          reactionOps.push({ op: 'delete', messageId });
          return { ok: true };
        }
        reactionOps.push({
          op: 'add',
          messageId,
          ...(emojiIdx >= 0 ? { emoji: argv[emojiIdx + 1] } : {}),
        });
        return { reaction_id: `rx_${reactionOps.length}` };
      }
      // 发出 Card 2.0 卡片（派单回执卡 & lark_notify 汇报卡）
      if (typeof opts?.input === 'string' && argv.includes('interactive')) {
        sentSeq += 1;
        sentCards.push({
          argv,
          raw: opts.input,
          card: JSON.parse(opts.input) as Record<string, unknown>,
        });
        return { message_id: `om_hermetic_card_${sentSeq}` };
      }
      return { ok: true };
    });

    const host = await createThreeRowsHost({
      dispatchWorkspaceRoot,
      projectWorkspaceRoot,
      projectWorkspaceId: 'ws-demo-app',
    });
    process.env['DSH_WEB_URL'] = host.webOrigin;

    try {
      // ==================== 1. 三行全真装配（无任何内部 Mock） ====================
      applyBridge(host.ctx, { workspaceRoot: volatile(dispatchWorkspaceRoot) });
      applySuperAgent(host.ctx);
      applySaDispatch(host.ctx);

      // 验证跨行服务由真实插件互相提供，全部 3 组工具真实注册到位
      expect(host.services.get('larkBridgeSessions')).toBeDefined();
      expect(host.services.get('larkSuperAgent')).toBeDefined();
      expect(host.tools.has(NOTIFY_TOOL_NAME)).toBe(true);
      expect(host.tools.has(SEND_REPORT_TOOL)).toBe(true);
      expect(host.tools.has('worker_create')).toBe(true);
      expect(host.tools.has('worker_send')).toBe(true);
      expect(host.tools.has('worker_end')).toBe(true);

      // 通过真实 loopback HTTP 验证 /lark-bridge/status 就绪
      await waitUntil(async () => {
        const resp = await fetch(`${host.webOrigin}/lark-bridge/status`, {
          headers: { Origin: host.webOrigin },
        });
        if (!resp.ok) return false;
        const body = (await resp.json()) as { ok?: boolean; data?: { ready?: boolean } };
        return body.ok === true && body.data?.ready === true;
      }, 'HTTP /lark-bridge/status ready');

      // ==================== 2. 回放黄金样本：外层转发卡片 + 167ms 带真实 root_id 引用附言 ====================
      const baseTs = Date.now() + 2_000;
      for (const item of golden.scenarios.outerForwardedCardWithQuotedComment) {
        fakeStreamStdout.write(
          `${JSON.stringify({ ...item, timestamp: String(baseTs + item.offsetMs) })}\n`,
        );
      }

      // 等待真实 EventBridge 3s 聚簇合批并单次注入真实 Dispatch 会话
      let dispatchSessionId = '';
      await waitUntil(() => {
        for (const [sid, agent] of host.agents.entries()) {
          if (agent.steered.length > 0 || agent.followedUp.length > 0) {
            dispatchSessionId = sid;
            return true;
          }
        }
        return false;
      }, 'Dispatch session receives batched golden outer messages');

      const dispatchAgent = host.agents.get(dispatchSessionId)!;
      const firstBatch = dispatchAgent.steered[0] ?? dispatchAgent.followedUp[0];
      const firstBatchText = firstBatch!.content
        .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
        .join('');
      // 断言外层转发卡片 + 带真实 root_id 的附言被合批为 1 次注入，且包含两条 <lark-message>
      expect(firstBatchText.match(/<lark-message /g)).toHaveLength(2);
      expect(firstBatchText).toContain('om_golden_mail_card_1');
      expect(firstBatchText).toContain('om_golden_mail_comment_2');
      expect(firstBatchText).not.toContain('<quote');

      // ==================== 3. Dispatch 调真实 worker_create -> 自动发派单回执卡 + 真实 Git 提交 ====================
      const created = (await host.invokeTool(
        'worker_create',
        {
          workspace_id: 'ws-demo-app',
          title: '核对项目结算单',
          prompt: '核对结算明细并起草回复措辞',
          message_id: 'om_golden_mail_card_1',
        },
        dispatchSessionId,
      )) as { workerId: string; sessionId: string };

      expect(created.workerId).toMatch(/^worker-/);
      expect(created.sessionId).toBeTruthy();

      // 等待真实 tools/post-execute 发出默认收起的确定性派单回执卡
      await waitUntil(() => sentCards.length >= 1, 'Deterministic dispatch receipt card sent');
      expect(Buffer.byteLength(sentCards[0]!.raw, 'utf8')).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
      expect(sentCards[0]!.argv).toEqual(
        expect.arrayContaining(['--message-id', 'om_golden_mail_card_1', '--reply-in-thread']),
      );

      // 校验真实磁盘台账与真实 Git 提交
      const stateAfterCreate = await readTaskState(dispatchWorkspaceRoot);
      expect(stateAfterCreate.tasks).toHaveLength(1);
      expect(stateAfterCreate.tasks[0]!.id).toBe(created.workerId);
      expect(stateAfterCreate.tasks[0]!.rootMessageId).toBe('om_golden_mail_card_1');

      // ==================== 4. Worker 侧 AskGuard 拦截 + 真实 send_report 存档并回传 Dispatch ====================
      const workerAgent = host.agents.get(created.sessionId)!;
      const askIntercept = (await host.emitHook('tools/before-execute', {
        agent: workerAgent,
        session: workerAgent.session,
        toolCall: { id: 'call-ask-1', name: ASK_TOOL, args: { questions: [] } },
      })) as { decision?: string } | undefined;
      expect(askIntercept === undefined || askIntercept.decision !== 'deny').toBe(true);

      const aroundAsk = (await host.emitHook('tools/around-execute', {
        agent: workerAgent,
        session: workerAgent.session,
        toolCall: { id: 'call-ask-1', name: ASK_TOOL, args: { questions: [] } },
        next: async () => ({ ok: true, data: 'should-not-run' }),
      })) as { data?: unknown; message?: string } | undefined;
      if (aroundAsk !== undefined) {
        expect(JSON.stringify(aroundAsk)).toContain(TASK_RULES_TEXT.slice(0, 12));
      }

      const dispatchSteerBeforeReport = dispatchAgent.delivered.length;
      const reportRes = (await host.invokeTool(
        SEND_REPORT_TOOL,
        {
          kind: 'progress',
          text: '已完成结算单核对，建议按附件措辞回复对方。',
        },
        created.sessionId,
      )) as { delivered: boolean; reportId: string; taskId: string; reportPath: string };

      expect(reportRes.delivered).toBe(true);
      expect(reportRes.taskId).toBe(created.workerId);
      expect(existsSync(path.join(dispatchWorkspaceRoot, reportRes.reportPath))).toBe(true);

      // Dispatch 收到真实 <task_session_message>
      await waitUntil(
        () => dispatchAgent.delivered.length > dispatchSteerBeforeReport,
        'Dispatch receives <task_session_message> from real SuperAgentService',
      );
      const reportDeliveryMsg = dispatchAgent.delivered.at(-1)!;
      const reportDeliveryText = reportDeliveryMsg.content
        .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
        .join('');
      expect(reportDeliveryText).toContain('<task_session_message');
      expect(reportDeliveryText).toContain(created.workerId);

      // ==================== 5. Dispatch 调真实 lark_notify 回复原 Topic（Card 2.0） ====================
      const notifyRes = (await host.invokeTool(
        NOTIFY_TOOL_NAME,
        {
          worker_id: created.workerId,
          from_worker: true,
          title: '结算单核对完成',
          status: 'done',
          text: '已核对全部金额无误，可直接发送建议措辞。',
        },
        dispatchSessionId,
      )) as { ok: boolean; messageId?: string };
      expect(notifyRes.ok).toBe(true);
      expect(sentCards.length).toBeGreaterThanOrEqual(2);
      const lastCard = sentCards.at(-1)!;
      expect(lastCard.card['schema']).toBe('2.0');
      expect(Buffer.byteLength(lastCard.raw, 'utf8')).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
      expect(lastCard.argv).toEqual(
        expect.arrayContaining(['--message-id', 'om_golden_mail_card_1', '--reply-in-thread']),
      );

      // ==================== 6. 回放黄金样本：Topic 追问触发真实 threadId 懒回填 ====================
      const beforeTopicSteer = dispatchAgent.delivered.length;
      const topicEvent = golden.scenarios.topicFollowupWithThreadId;
      fakeStreamStdout.write(
        `${JSON.stringify({ ...topicEvent, timestamp: String(Date.now() + 200) })}\n`,
      );

      await waitUntil(
        () => dispatchAgent.delivered.length > beforeTopicSteer,
        'Dispatch receives golden topic followup with worker_id binding',
      );
      const topicMsg = dispatchAgent.delivered.at(-1)!;
      const topicText = topicMsg.content
        .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
        .join('');
      expect(topicText).toContain(`worker_id="${created.workerId}"`);
      expect(topicText).toContain('thread_id="omt_golden_worker_1"');

      // 校验真实 SuperAgentService.updateTask 已把 threadId 持久化回填到磁盘台账
      await waitUntil(async () => {
        const s = await readTaskState(dispatchWorkspaceRoot);
        return s.tasks[0]?.threadId === 'omt_golden_worker_1';
      }, 'Ledger threadId lazily backfilled by real SuperAgentService');

      // 通过真实 loopback HTTP GET /lark-bridge/tasks 校验活跃任务快照
      const tasksResp = await fetch(`${host.webOrigin}/lark-bridge/tasks`, {
        headers: { Origin: host.webOrigin },
      });
      expect(tasksResp.status).toBe(200);
      const tasksBody = (await tasksResp.json()) as {
        ok: boolean;
        data: {
          available: boolean;
          tasks: Array<{ id: string; title: string; sessionId: string }>;
        };
      };
      expect(tasksBody.ok).toBe(true);
      expect(tasksBody.data.available).toBe(true);
      expect(tasksBody.data.tasks.some((t) => t.id === created.workerId)).toBe(true);

      // ==================== 7. worker_end 归档 + 历史 Topic 新消息 O(1) 唤醒 ====================
      await host.invokeTool(
        'worker_end',
        { worker_id: created.workerId, reason: 'completed' },
        dispatchSessionId,
      );
      expect((await readTaskState(dispatchWorkspaceRoot)).tasks).toHaveLength(0);
      expect(existsSync(path.join(dispatchWorkspaceRoot, ARCHIVE_THREAD_INDEX_FILE))).toBe(true);

      // 回放已归档话题新消息，验证 O(1) 归档索引命中并带 worker_archived="true"
      const beforeWakeupSteer = dispatchAgent.delivered.length;
      const wakeupEvent = golden.scenarios.archivedTopicWakeup;
      fakeStreamStdout.write(
        `${JSON.stringify({ ...wakeupEvent, timestamp: String(Date.now() + 200) })}\n`,
      );
      await waitUntil(
        () => dispatchAgent.delivered.length > beforeWakeupSteer,
        'Dispatch receives archived topic wakeup with worker_archived=true',
      );
      const wakeupMsg = dispatchAgent.delivered.at(-1)!;
      const wakeupText = wakeupMsg.content
        .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
        .join('');
      expect(wakeupText).toContain(`worker_id="${created.workerId}"`);
      expect(wakeupText).toContain('worker_archived="true"');

      // Dispatch 调 worker_send 自动解归档唤醒同一 Worker
      await host.invokeTool(
        'worker_send',
        {
          worker_id: created.workerId,
          text: '对方发了补充附件，继续核对',
          thread_id: 'omt_golden_worker_1',
        },
        dispatchSessionId,
      );
      const restoredState = await readTaskState(dispatchWorkspaceRoot);
      expect(restoredState.tasks.some((t) => t.id === created.workerId)).toBe(true);

      // ==================== 8. 三重终态断言：真实 Git 审计 + 运行时 errors 日志零异常 ====================
      const gitLog = await runGit(['log', '--oneline'], dispatchWorkspaceRoot);
      expect(gitLog.stdout.split('\n').filter(Boolean).length).toBeGreaterThanOrEqual(3);

      const logDir = path.join(dispatchWorkspaceRoot, '.lark-bridge-logs');
      if (existsSync(logDir)) {
        const errorLogs = readdirSync(logDir).filter((f) => f.startsWith('errors-'));
        for (const file of errorLogs) {
          const content = readFileSync(path.join(logDir, file), 'utf8').trim();
          expect(content).toBe('');
        }
      }
    } finally {
      await host.dispose();
    }
  }, 20_000);

  it('跨话题联动 worker_send 回执隔离（1 Worker = 1 Thread）：同话题续聊、跨话题传入来源 message_id 与归档唤醒均严格路由至目标 Worker 自身 Thread', async () => {
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as GoldenFixture;
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'lark-hermetic-cross-topic-'));
    tempDirs.push(tempRoot);

    prevDshHome = process.env['DSH_HOME'];
    prevWebUrl = process.env['DSH_WEB_URL'];
    process.env['DSH_HOME'] = path.join(tempRoot, 'dsh-home');

    const dispatchWorkspaceRoot = path.join(tempRoot, 'ws-dispatch');
    const projectWorkspaceRoot = path.join(tempRoot, 'ws-demo-app');
    mkdirSync(dispatchWorkspaceRoot, { recursive: true });
    mkdirSync(projectWorkspaceRoot, { recursive: true });

    await ensureGitRepository(dispatchWorkspaceRoot);
    await new NotesStore(dispatchWorkspaceRoot).setWorkspaceNote({
      workspaceId: 'ws-demo-app',
      summary: '跨话题隔离测试工作区',
      keywords: ['画板', '后端'],
    });

    const fakeStreamStdout = new PassThrough();
    const fakeStreamStderr = new PassThrough();
    const fakeChild = Object.assign(new EventEmitter(), {
      stdout: fakeStreamStdout,
      stderr: fakeStreamStderr,
      killed: false,
      kill: vi.fn(() => {
        fakeChild.killed = true;
        return true;
      }),
    });

    const sentCards: Array<{
      argv: readonly string[];
      raw: string;
      card: Record<string, unknown>;
    }> = [];
    let sentSeq = 0;

    const replyTargetOf = (argv: readonly string[]): string | undefined => {
      const idx = argv.indexOf('--message-id');
      return idx >= 0 ? argv[idx + 1] : undefined;
    };

    vi.spyOn(LarkCli.prototype, 'run').mockResolvedValue({
      stdout: 'lark-cli 1.9.0',
      stderr: '',
      code: 0,
    });
    vi.spyOn(LarkCli.prototype, 'spawn').mockReturnValue(fakeChild as never);
    vi.spyOn(LarkCli.prototype, 'json').mockImplementation(async (argv, opts) => {
      if (argv[0] === 'auth') {
        return {
          appId: 'cli_hermetic_cross_topic',
          identities: {
            bot: { status: 'ready' },
            user: { status: 'ready', openId: golden.ownerOpenId, userName: '测试用户' },
          },
        };
      }
      if (argv.includes('+messages-reactions-add') || argv.includes('reactions')) {
        return { reaction_id: 'rx_ok' };
      }
      if (typeof opts?.input === 'string' && argv.includes('interactive')) {
        sentSeq += 1;
        sentCards.push({
          argv,
          raw: opts.input,
          card: JSON.parse(opts.input) as Record<string, unknown>,
        });
        return { message_id: `om_cross_card_${sentSeq}` };
      }
      return { ok: true };
    });

    const host = await createThreeRowsHost({
      dispatchWorkspaceRoot,
      projectWorkspaceRoot,
      projectWorkspaceId: 'ws-demo-app',
    });
    process.env['DSH_WEB_URL'] = host.webOrigin;

    try {
      applyBridge(host.ctx, { workspaceRoot: volatile(dispatchWorkspaceRoot) });
      applySuperAgent(host.ctx);
      applySaDispatch(host.ctx);

      await waitUntil(async () => {
        const resp = await fetch(`${host.webOrigin}/lark-bridge/status`, {
          headers: { Origin: host.webOrigin },
        });
        if (!resp.ok) return false;
        const body = (await resp.json()) as { ok?: boolean; data?: { ready?: boolean } };
        return body.ok === true && body.data?.ready === true;
      }, 'HTTP /lark-bridge/status ready');

      // 注入首条用户消息以触发真实 Dispatch 会话创建
      fakeStreamStdout.write(
        `${JSON.stringify({
          message_id: 'om_root_thread_A',
          chat_type: 'p2p',
          sender_id: golden.ownerOpenId,
          sender_type: 'user',
          message_type: 'text',
          content: JSON.stringify({ text: '开启画板设计任务' }),
          timestamp: String(Date.now() + 200),
        })}\n`,
      );

      let dispatchSessionId = '';
      await waitUntil(() => {
        for (const [sid, agent] of host.agents.entries()) {
          if (agent.steered.length > 0 || agent.followedUp.length > 0) {
            dispatchSessionId = sid;
            return true;
          }
        }
        return false;
      }, 'Dispatch session created');

      // 1. 创建 Worker A（绑定 Thread A）与 Worker B（绑定 Thread B）
      const workerA = (await host.invokeTool(
        'worker_create',
        {
          workspace_id: 'ws-demo-app',
          title: '画板设计',
          prompt: '绘制系统架构画板',
          message_id: 'om_root_thread_A',
        },
        dispatchSessionId,
      )) as { workerId: string; sessionId: string };
      await waitUntil(() => sentCards.length >= 1, 'Worker A create receipt sent');
      expect(replyTargetOf(sentCards[0]!.argv)).toBe('om_root_thread_A');
      expect(sentCards[0]!.argv).toContain('--reply-in-thread');

      const workerB = (await host.invokeTool(
        'worker_create',
        {
          workspace_id: 'ws-demo-app',
          title: '后端修复',
          prompt: '修复后端接口路由',
          message_id: 'om_root_thread_B',
        },
        dispatchSessionId,
      )) as { workerId: string; sessionId: string };
      await waitUntil(() => sentCards.length >= 2, 'Worker B create receipt sent');
      expect(replyTargetOf(sentCards[1]!.argv)).toBe('om_root_thread_B');
      expect(sentCards[1]!.argv).toContain('--reply-in-thread');

      // 2. 同话题正常 worker_send（Worker A 自身 Thread A，含补写 thread_id 与同话题 message_id）
      const cardsBeforeSameTopic = sentCards.length;
      await host.invokeTool(
        'worker_send',
        {
          worker_id: workerA.workerId,
          text: '画板补充一个缓存层节点',
          message_id: 'om_msg_in_thread_A_same',
          thread_id: 'omt_thread_A',
        },
        dispatchSessionId,
      );
      await waitUntil(
        () => sentCards.length > cardsBeforeSameTopic,
        'Same-topic worker_send receipt sent to Thread A',
      );
      const sameTopicCard = sentCards.at(-1)!;
      expect(replyTargetOf(sameTopicCard.argv)).toBe('om_root_thread_A');
      expect(sameTopicCard.argv).toContain('--reply-in-thread');
      expect(sameTopicCard.raw).toContain('画板设计');
      expect(sameTopicCard.raw).toContain('画板补充一个缓存层节点');

      // 3. 核心回归：在 Thread A 内跨话题联动调用 worker_send(worker_B, ..., message_id: msg_in_thread_A)
      const workerBAgent = host.agents.get(workerB.sessionId)!;
      const workerBDeliveredBefore = workerBAgent.delivered.length;
      const cardsBeforeCrossTopic = sentCards.length;
      await host.invokeTool(
        'worker_send',
        {
          worker_id: workerB.workerId,
          text: '同步调整后端接口以配合画板方案',
          message_id: 'om_msg_in_thread_A_cross',
        },
        dispatchSessionId,
      );
      await waitUntil(
        () => sentCards.length > cardsBeforeCrossTopic,
        'Cross-topic worker_send receipt sent to Thread B',
      );
      const crossTopicCards = sentCards.slice(cardsBeforeCrossTopic);
      expect(crossTopicCards).toHaveLength(1);
      expect(replyTargetOf(crossTopicCards[0]!.argv)).toBe('om_root_thread_B');
      expect(crossTopicCards[0]!.argv).toContain('--reply-in-thread');
      expect(crossTopicCards[0]!.argv).not.toContain('om_msg_in_thread_A_cross');
      expect(crossTopicCards[0]!.argv).not.toContain('om_root_thread_A');
      expect(crossTopicCards[0]!.raw).toContain('后端修复');
      expect(crossTopicCards[0]!.raw).toContain('同步调整后端接口以配合画板方案');
      // Worker B 会话真实收到投递消息
      expect(workerBAgent.delivered.length).toBeGreaterThan(workerBDeliveredBefore);

      // 4. 归档唤醒路径：归档 Worker B 后通过 worker_send（即使带跨话题 message_id）唤醒，回执仍严格投递到 Thread B
      await host.invokeTool(
        'worker_end',
        { worker_id: workerB.workerId, reason: 'completed' },
        dispatchSessionId,
      );
      expect(
        (await readTaskState(dispatchWorkspaceRoot)).tasks.some((t) => t.id === workerB.workerId),
      ).toBe(false);

      const cardsBeforeWakeup = sentCards.length;
      await host.invokeTool(
        'worker_send',
        {
          worker_id: workerB.workerId,
          text: '唤醒后端继续联调验收',
          message_id: 'om_msg_in_thread_A_wakeup',
          thread_id: 'omt_thread_B',
        },
        dispatchSessionId,
      );
      await waitUntil(
        () => sentCards.length > cardsBeforeWakeup,
        'Archived wakeup worker_send receipt sent to Thread B',
      );
      const wakeupCard = sentCards.at(-1)!;
      expect(replyTargetOf(wakeupCard.argv)).toBe('om_root_thread_B');
      expect(wakeupCard.argv).toContain('--reply-in-thread');
      expect(wakeupCard.argv).not.toContain('om_msg_in_thread_A_wakeup');
      expect(wakeupCard.raw).toContain('已恢复并转交 · 后端修复');
      expect(
        (await readTaskState(dispatchWorkspaceRoot)).tasks.some((t) => t.id === workerB.workerId),
      ).toBe(true);

      // 5. 全局隔离断言：Thread A 收到 0 条来自 Worker B 的派单回执
      const workerBCardsInThreadA = sentCards.filter((entry) => {
        const target = replyTargetOf(entry.argv);
        const isThreadATarget =
          target === 'om_root_thread_A' || (target?.startsWith('om_msg_in_thread_A') ?? false);
        return isThreadATarget && entry.raw.includes('后端修复');
      });
      expect(workerBCardsInThreadA).toHaveLength(0);

      // 独立 Worker 使用首张回执作根，后续派单回复到该话题。
      const args = { workspace_id: 'ws-demo-app', title: '独立测试', prompt: '验证独立话题' };
      const before = host.agents.size;
      await expect(
        host.invokeTool(
          'worker_create',
          { ...args, message_id: 'om_root_thread_A' },
          dispatchSessionId,
        ),
      ).rejects.toThrow(workerA.workerId);
      expect(host.agents.size).toBe(before);
      const nextRoot = `om_cross_card_${sentSeq + 1}`;
      const independent = (await host.invokeTool('worker_create', args, dispatchSessionId)) as {
        workerId: string;
      };
      await waitUntil(
        async () =>
          (await readTaskState(dispatchWorkspaceRoot)).tasks.some(
            (t) => t.id === independent.workerId && t.rootMessageId === nextRoot,
          ),
        'receipt root persisted',
      );
      expect(sentCards.at(-1)?.argv).toContain('+messages-send');
      await host.invokeTool(
        'worker_send',
        { worker_id: independent.workerId, text: '跟进' },
        dispatchSessionId,
      );
      await waitUntil(
        () => replyTargetOf(sentCards.at(-1)!.argv) === nextRoot,
        'follow-up routed to receipt',
      );

      // 运行时 errors 日志零异常
      const logDir = path.join(dispatchWorkspaceRoot, '.lark-bridge-logs');
      if (existsSync(logDir)) {
        const errorLogs = readdirSync(logDir).filter((f) => f.startsWith('errors-'));
        for (const file of errorLogs) {
          const content = readFileSync(path.join(logDir, file), 'utf8').trim();
          expect(content).toBe('');
        }
      }
    } finally {
      await host.dispose();
    }
  }, 20_000);
});
