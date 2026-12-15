// 端到端系统/集成测试：在共享内存 Cordis 上下文与真实临时工作区（含真实 git 仓库）中
// 同时挂载真实的 src/lark-super-agent/*、src/lark-super-agent/managed/* 与 src/sa-dispatch/* 模块，
// 覆盖完整 Dispatch -> Worker -> Managed -> Report -> Archive -> Auto-Restore 生命周期及组合异常流。
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelSelection } from '@deepseek-ai/dsh-agent';
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm';
import {
  type PostToolDecision,
  type PreToolDecision,
  ToolArgsError,
  type ToolDefinition,
  type ToolExecutionResult,
} from '@deepseek-ai/dsh-tools';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  appendArchiveNotice,
  readArchiveNotices,
  removeArchiveNotices,
} from '../../src/lark-super-agent/archive-notices.ts';
import { bridgeStatePath, readBridgeState } from '../../src/lark-super-agent/bridge.ts';
import {
  commitFiles,
  ensureGitRepository,
  GitCommandError,
  gitErrorMessage,
  runGit,
} from '../../src/lark-super-agent/git.ts';
import { createReportId, createTaskId, idTimestamp } from '../../src/lark-super-agent/ids.ts';
import {
  apply as applySuperAgent,
  Config as SuperAgentConfig,
  inject as superAgentInject,
  name as superAgentName,
} from '../../src/lark-super-agent/index.ts';
import { ASK_BLOCKED_ERROR, ASK_TOOL } from '../../src/lark-super-agent/managed/ask-guard.ts';
import { wrapDispatchMessages } from '../../src/lark-super-agent/managed/dispatch-message.ts';
import { SEND_REPORT_TOOL } from '../../src/lark-super-agent/managed/report-tool.ts';
import { TASK_LOG_SOURCE_KIND } from '../../src/lark-super-agent/managed/task-log-injector.ts';
import {
  TASK_RULES_SOURCE_KIND,
  TASK_RULES_TEXT,
} from '../../src/lark-super-agent/managed/task-rules.ts';
import {
  ARCHIVED_TASK_LOG,
  isoTime,
  NotesStore,
  readTaskState,
  readWorkspaceState,
  TASK_LOG_DIR,
  TASKS_FILE,
  WORKSPACES_FILE,
} from '../../src/lark-super-agent/notes.ts';
import { NOT_MANAGED_ERROR, SuperAgentService } from '../../src/lark-super-agent/service.ts';
import {
  appendTaskLogEntry,
  readTaskLog,
  TASK_LOG_TEXT_LIMIT,
} from '../../src/lark-super-agent/task-log.ts';
import {
  apply as applySaDispatch,
  inject as saDispatchInject,
  name as saDispatchName,
} from '../../src/sa-dispatch/index.ts';
import { SA_DISPATCH_PROMPT } from '../../src/sa-dispatch/prompt.ts';
import { MESSAGE_SOURCE } from '../../src/sa-dispatch/session-create.ts';
import type { Context } from '../../src/types.ts';
import { volatile } from '../helpers/index.ts';

interface PreStepDecision {
  kind: 'enter' | 'reject';
  messages: UserMessage[];
}

interface FakeSessionRecord {
  id: string;
  header: { cwd: string; origin?: string; parentSession?: string };
  title: string;
  agentPreset?: string;
  events: Array<{ seq: number; type: string; data?: unknown }>;
  readonly seq: number;
  surface: { nodes: number[] };
  eventAt(seq: number): { seq: number; type: string; data?: unknown } | undefined;
  appendEvent(type: string, data?: unknown): number;
}

interface FakeAgentRecord {
  session: FakeSessionRecord;
  steered: UserMessage[];
  followedUp: UserMessage[];
  status: string;
  inbox: {
    nextStep: UserMessage[];
    remove: ReturnType<typeof vi.fn>;
  };
  modelSelection: ModelSelection | undefined;
  model: {
    current: () => ModelSelection | undefined;
    select: ReturnType<typeof vi.fn>;
  };
  steer: ReturnType<typeof vi.fn>;
  followup: ReturnType<typeof vi.fn>;
}

const tempRoots: string[] = [];
const originalDshHome = process.env['DSH_HOME'];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function createFakeSession(
  id: string,
  cwd: string,
  options: { title?: string; origin?: string; parentSession?: string; agentPreset?: string } = {},
): FakeSessionRecord {
  const events: Array<{ seq: number; type: string; data?: unknown }> = [];
  const surfaceNodes: number[] = [];
  const session: FakeSessionRecord = {
    id,
    header: {
      cwd,
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      ...(options.parentSession === undefined ? {} : { parentSession: options.parentSession }),
    },
    title: options.title ?? id,
    ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
    events,
    get seq() {
      return events.length;
    },
    surface: { nodes: surfaceNodes },
    eventAt(seq: number) {
      return events[seq];
    },
    appendEvent(type: string, data?: unknown) {
      const seq = events.length;
      events.push({ seq, type, data });
      surfaceNodes.push(seq);
      return seq;
    },
  };
  return session;
}

function createFakeAgent(
  session: FakeSessionRecord,
  initialModel?: ModelSelection,
): FakeAgentRecord {
  const steered: UserMessage[] = [];
  const followedUp: UserMessage[] = [];
  const nextStep: UserMessage[] = [];
  const inbox = {
    nextStep,
    remove: vi.fn((id: string) => {
      const idx = nextStep.findIndex((m) => m.id === id);
      if (idx >= 0) nextStep.splice(idx, 1);
    }),
  };
  const record: FakeAgentRecord = {
    session,
    steered,
    followedUp,
    status: 'idle',
    inbox,
    modelSelection: initialModel,
    model: {
      current: () => record.modelSelection,
      select: vi.fn((selection: ModelSelection) => {
        record.modelSelection = selection;
      }),
    },
    steer: vi.fn((msg: UserMessage) => {
      steered.push(msg);
    }),
    followup: vi.fn((msg: UserMessage) => {
      followedUp.push(msg);
    }),
  };
  return record;
}

/**
 * 构建真实挂载 `lark-super-agent`（含 `managed`）与 `sa-dispatch` 的一体化内存 Cordis 系统。
 */
function createDispatchWorkerSystem(
  options: {
    dispatchSessionId?: string | null;
    workspaceRoot?: string | null;
    config?: Record<string, unknown>;
    withSessionController?: boolean;
    withLlm?: boolean;
    withBridgeSessions?: boolean;
    presets?: Array<{ id: string; broken?: string }>;
  } = {},
) {
  const dshHome = makeTempDir('e2e-dsh-home-');
  const workspaceRoot =
    options.workspaceRoot === undefined ? makeTempDir('e2e-dispatch-ws-') : options.workspaceRoot;
  const projectWorkspacePath = makeTempDir('e2e-project-ws-');
  process.env['DSH_HOME'] = dshHome;

  const dispatchSessionId =
    options.dispatchSessionId === undefined ? 'sess-dispatch-main' : options.dispatchSessionId;

  const writeBridgeStateFile = (state: {
    sessionId: string | null;
    workspaceRoot: string | null;
  }) => {
    mkdirSync(join(dshHome, 'lark-bridge'), { recursive: true });
    writeFileSync(join(dshHome, 'lark-bridge', 'state.json'), JSON.stringify(state), 'utf8');
  };

  writeBridgeStateFile({
    sessionId: dispatchSessionId,
    workspaceRoot,
  });

  const agentsMap = new Map<string, FakeAgentRecord>();
  const workingDirs = new Map<string, string>();
  const archivedSessions = new Set<string>();
  const pinnedSessions = new Set<string>();
  const cancelledSessions: string[] = [];
  const workspaces: Array<{ id: string; path: string }> = [
    { id: 'ws-app', path: projectWorkspacePath },
  ];

  if (dispatchSessionId !== null) {
    const dispatchSession = createFakeSession(
      dispatchSessionId,
      workspaceRoot ?? projectWorkspacePath,
      { title: 'SA 调度会话' },
    );
    agentsMap.set(
      dispatchSessionId,
      createFakeAgent(dispatchSession, { provider: 'deepseek', model: 'deepseek-chat' }),
    );
  }

  let nextWorkerNum = 1;
  const sessionController = {
    create: vi.fn(async (req: { workspaceId?: string; cwd?: string; agentPreset?: string }) => {
      const id = `sess-worker-${nextWorkerNum++}`;
      const ws = workspaces.find((w) => w.id === req.workspaceId);
      const cwd = req.cwd ?? ws?.path ?? projectWorkspacePath;
      const session = createFakeSession(id, cwd, {
        ...(req.agentPreset === undefined ? {} : { agentPreset: req.agentPreset }),
      });
      agentsMap.set(id, createFakeAgent(session));
      return {
        sessionId: id,
        ...(req.agentPreset === undefined ? {} : { agentPreset: req.agentPreset }),
      };
    }),
    rename: vi.fn(async (req: { sessionId: string; title: string }) => {
      const agent = agentsMap.get(req.sessionId);
      if (agent !== undefined) agent.session.title = req.title;
      return { title: req.title };
    }),
    cancel: vi.fn(async (req: { sessionId: string }) => {
      cancelledSessions.push(req.sessionId);
    }),
    resolveAgent: vi.fn(async (sessionId: string) => {
      const agent = agentsMap.get(sessionId);
      if (agent === undefined) {
        const err = Object.assign(new Error(`session ${sessionId} not found`), {
          code: 'session/not-found',
        });
        return { error: err };
      }
      return { agent };
    }),
  };

  const workspaceRegistry = {
    list: () => workspaces,
    get archivedSessionIds() {
      return [...archivedSessions];
    },
    archiveSession: vi.fn(async (sessionId: string) => {
      archivedSessions.add(sessionId);
    }),
    unarchiveSession: vi.fn(async (sessionId: string) => {
      archivedSessions.delete(sessionId);
    }),
    pinSession: vi.fn(async (sessionId: string) => {
      pinnedSessions.add(sessionId);
    }),
  };

  const sessionQuery = {
    listSessions: vi.fn(async () =>
      [...agentsMap.values()].map((a) => ({
        live: true,
        persisted: true,
        header: { id: a.session.id },
      })),
    ),
  };

  const sessionTitle = {
    get: (session: FakeSessionRecord) => ({ title: session.title }),
  };

  const workingDirectory = {
    get: (session: FakeSessionRecord) => workingDirs.get(session.id) ?? '',
  };

  const agentsService = {
    get: (sessionId: string) => agentsMap.get(sessionId),
    list: () => [...agentsMap.values()],
  };

  const agentPresets = {
    list: vi.fn(
      async () =>
        options.presets ?? [
          { id: 'worker-default' },
          { id: 'broken-preset', broken: 'invalid config' },
        ],
    ),
  };

  const llm = {
    listProviders: () => [{ id: 'anthropic' }, { id: 'deepseek' }],
    listModels: vi.fn(async (providerId: string) =>
      providerId === 'anthropic'
        ? [{ id: 'claude-sonnet-4' }]
        : [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }],
    ),
    resolveModelInfo: vi.fn(async (_provider: string, modelId: string) => ({
      reasoning: {
        efforts: modelId === 'claude-sonnet-4' ? [{ id: 'high' }, { id: 'medium' }] : [],
      },
    })),
    resolveCallConfig: vi.fn(async (selection: ModelSelection) => {
      if (selection.provider === 'invalid' || selection.model === 'bad-model') {
        throw new Error(`unknown route ${selection.provider}/${selection.model}`);
      }
      return selection;
    }),
  };

  const pendingRemoteEvents = new Map<
    string,
    { frame?: { event?: string; agentId?: string }; cancelled?: Error }
  >();
  const typertGateway = {
    pendingRemoteEvents,
    cancelRemoteEvent: vi.fn((pending: { cancelled?: Error }, reason: Error) => {
      pending.cancelled = reason;
      for (const [key, val] of pendingRemoteEvents.entries()) {
        if (val === pending) pendingRemoteEvents.delete(key);
      }
    }),
  };

  let createdDispatchSeq = 1;
  const larkBridgeSessions = {
    ensureDispatchSession: vi.fn(async (root: string) => {
      const id = `sess-dispatch-auto-${createdDispatchSeq++}`;
      const session = createFakeSession(id, root, { title: 'Auto Dispatch' });
      agentsMap.set(id, createFakeAgent(session));
      writeBridgeStateFile({ sessionId: id, workspaceRoot: root });
      return { sessionId: id };
    }),
  };

  // 共享 Cordis 服务表、事件表、工具注册表
  const services = new Map<string, unknown>([
    ['workspaceRegistry', workspaceRegistry],
    ['sessionQuery', sessionQuery],
    ['sessionTitle', sessionTitle],
    ['workingDirectory', workingDirectory],
    ['agents', agentsService],
    ['agentPresets', agentPresets],
    ['typertGateway', typertGateway],
  ]);
  if (options.withSessionController !== false) services.set('sessionController', sessionController);
  if (options.withLlm !== false) services.set('llm', llm);
  if (options.withBridgeSessions !== false) services.set('larkBridgeSessions', larkBridgeSessions);

  const registeredTools = new Map<
    string,
    {
      def: ToolDefinition;
      when?: (input: { agent?: FakeAgentRecord }) => boolean | Promise<boolean>;
    }
  >();
  const promptSections: Array<{ name: string; order: number; text: string }> = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const effects: Array<() => void> = [];
  const logs: Array<{ level: string; args: unknown[] }> = [];

  const toolsService = {
    register: vi.fn(
      (
        def: ToolDefinition,
        opts?: { when?: (input: { agent?: FakeAgentRecord }) => boolean | Promise<boolean> },
      ) => {
        registeredTools.set(def.name, { def, ...(opts?.when ? { when: opts.when } : {}) });
        return () => {
          if (registeredTools.get(def.name)?.def === def) registeredTools.delete(def.name);
        };
      },
    ),
  };

  const systemPromptService = {
    section: vi.fn((s: { name: string; order: number; text: string }) => {
      promptSections.push(s);
    }),
  };

  services.set('tools', toolsService);
  services.set('systemPrompt', systemPromptService);

  const ctxObj: Record<string, unknown> = {
    tools: toolsService,
    systemPrompt: systemPromptService,
    logger: {
      debug: vi.fn((...args: unknown[]) => logs.push({ level: 'debug', args })),
      info: vi.fn((...args: unknown[]) => logs.push({ level: 'info', args })),
      warn: vi.fn((...args: unknown[]) => logs.push({ level: 'warn', args })),
      error: vi.fn((...args: unknown[]) => logs.push({ level: 'error', args })),
    },
    get(key: string) {
      return services.get(key);
    },
    provide(key: string, value: unknown) {
      services.set(key, value);
      ctxObj[key] = value;
      return () => {
        if (services.get(key) === value) services.delete(key);
      };
    },
    effect(fn: () => unknown) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effects.push(cleanup as () => void);
      return () => true;
    },
    on(event: string, fn: (...args: unknown[]) => unknown) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => true;
    },
    inject(deps: readonly string[], callback: (scoped: unknown) => void) {
      if (deps.every((d) => services.has(d))) callback(ctxObj);
      return () => true;
    },
  };

  // 挂载真实插件：先全局 lark-super-agent（含 managed），再 sa-dispatch 预设子行
  applySuperAgent(ctxObj as unknown as Context, options.config);
  applySaDispatch(ctxObj as unknown as Context);

  const service = services.get('larkSuperAgent') as SuperAgentService;

  const getTool = (toolName: string): ToolDefinition => {
    const entry = registeredTools.get(toolName);
    if (entry === undefined) throw new Error(`tool not registered: ${toolName}`);
    return entry.def;
  };

  const isToolVisible = async (toolName: string, sessionId?: string): Promise<boolean> => {
    const entry = registeredTools.get(toolName);
    if (entry === undefined) return false;
    if (entry.when === undefined) return true;
    const agent = sessionId === undefined ? undefined : agentsMap.get(sessionId);
    return entry.when({
      agent:
        agent ?? (sessionId === undefined ? undefined : ({ session: { id: sessionId } } as never)),
    });
  };

  const executeTool = async (
    toolName: string,
    args: Record<string, unknown>,
    callerSessionId?: string,
  ): Promise<unknown> => {
    const def = getTool(toolName);
    const agent = callerSessionId === undefined ? undefined : agentsMap.get(callerSessionId);
    const exec = {
      signal: new AbortController().signal,
      ...(agent === undefined ? {} : { agent }),
    };
    return def.execute(args as never, exec as never);
  };

  /** 按真实 Cordis 洋葱模型执行 tools/pre-execute -> tools/execute -> tools/post-execute。 */
  const runToolPipeline = async (
    toolName: string,
    sessionId: string,
    innerExecute: (signal: AbortSignal) => Promise<ToolExecutionResult>,
  ): Promise<{
    pre: PreToolDecision;
    result?: ToolExecutionResult;
    post?: PostToolDecision;
  }> => {
    const agent = agentsMap.get(sessionId);
    const exec = {
      name: toolName,
      signal: new AbortController().signal,
      agent: agent ?? { session: { id: sessionId } },
    };

    const preListeners = listeners.get('tools/pre-execute') ?? [];
    let runPre: () => Promise<PreToolDecision> = async () => ({ kind: 'ask' }) as PreToolDecision;
    for (const fn of [...preListeners].reverse()) {
      const next = runPre;
      runPre = async () => (await fn(exec, next)) as PreToolDecision;
    }
    const pre = await runPre();
    if (pre.kind === 'deny' || pre.kind === 'cancel') return { pre };

    const execListeners = listeners.get('tools/execute') ?? [];
    let runExec: () => Promise<ToolExecutionResult> = () => innerExecute(exec.signal);
    for (const fn of [...execListeners].reverse()) {
      const next = runExec;
      runExec = async () => (await fn(exec, next)) as ToolExecutionResult;
    }
    const result = await runExec();

    const postListeners = listeners.get('tools/post-execute') ?? [];
    let runPost: () => Promise<PostToolDecision> = async () => ({ kind: 'accept' });
    for (const fn of [...postListeners].reverse()) {
      const next = runPost;
      runPost = async () => (await fn(exec, result, next)) as PostToolDecision;
    }
    const post = await runPost();
    return { pre, result, post };
  };

  /** 执行 agent/pre-step 洋葱链路。 */
  const runPreStep = async (
    sessionId: string,
    messages: UserMessage[],
    step = 1,
    initialKind: 'enter' | 'reject' = 'enter',
  ): Promise<PreStepDecision> => {
    const agent = agentsMap.get(sessionId);
    const payload = {
      agent: agent ?? { session: { id: sessionId } },
      step,
    };
    const preStepListeners = listeners.get('agent/pre-step') ?? [];
    let next: () => Promise<PreStepDecision> = async () => ({ kind: initialKind, messages });
    for (const fn of [...preStepListeners].reverse()) {
      const after = next;
      next = async () => (await fn(payload, after)) as PreStepDecision;
    }
    return next();
  };

  /** 发送 session/event 给所有监听器。 */
  const emitSessionEvent = (
    sessionId: string,
    event: { seq?: number; type: string; data?: unknown },
  ) => {
    const agent = agentsMap.get(sessionId);
    const session = agent?.session ?? { id: sessionId };
    for (const fn of listeners.get('session/event') ?? []) {
      fn(session, event);
    }
  };

  /** 发送 workspace/session-archived 事件。 */
  const emitSessionArchived = (sessionId: string) => {
    archivedSessions.add(sessionId);
    for (const fn of listeners.get('workspace/session-archived') ?? []) {
      fn({ sessionId });
    }
  };

  const dispose = () => {
    for (const fn of effects.splice(0)) fn();
  };

  return {
    dshHome,
    workspaceRoot,
    projectWorkspacePath,
    dispatchSessionId,
    service,
    services,
    agentsMap,
    workingDirs,
    archivedSessions,
    pinnedSessions,
    cancelledSessions,
    workspaces,
    sessionController,
    workspaceRegistry,
    sessionQuery,
    llm,
    typertGateway,
    pendingRemoteEvents,
    larkBridgeSessions,
    registeredTools,
    promptSections,
    logs,
    writeBridgeStateFile,
    getTool,
    isToolVisible,
    executeTool,
    runToolPipeline,
    runPreStep,
    emitSessionEvent,
    emitSessionArchived,
    dispose,
  };
}

/** 等待异步条件满足，避免与真实 git 子进程竞争。 */
async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

/** 短暂等待微任务/后台队列（用于断言“不应触发”的场景）。 */
async function flushAsync(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeAll(async () => {
  const { stdout } = await runGit(['--version']);
  expect(stdout).toContain('git version');
  process.env.GIT_CONFIG_COUNT = '2';
  process.env.GIT_CONFIG_KEY_0 = 'user.name';
  process.env.GIT_CONFIG_VALUE_0 = 'Lark E2E Test';
  process.env.GIT_CONFIG_KEY_1 = 'user.email';
  process.env.GIT_CONFIG_VALUE_1 = 'lark-e2e@example.invalid';
});

afterEach(async () => {
  if (originalDshHome === undefined) delete process.env['DSH_HOME'];
  else process.env['DSH_HOME'] = originalDshHome;
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {
        rmSync(dir, { recursive: true, force: true });
      });
    }
  }
});

describe('System E2E: Dispatch + Worker + Managed + Report + Archive + Auto-Restore', {
  timeout: 60000,
}, () => {
  it('completes full lifecycle from worker_create through ask-guard, send_report, task-log injection, update, stop, end, and topic auto-restore', async () => {
    const sys = createDispatchWorkerSystem({
      config: {
        commonTaskProvider: volatile('anthropic'),
        commonTaskModel: volatile('claude-sonnet-4'),
        commonTaskEffort: volatile('high'),
        commonTaskPreset: volatile('worker-default'),
        defaultTaskType: volatile('common'),
      },
    });
    const root = sys.workspaceRoot!;
    const dispatchId = sys.dispatchSessionId!;

    // 1. 验证插件元数据、服务暴露、系统提示词与工具可见性
    expect(superAgentName).toBe('lark-super-agent');
    expect(superAgentInject).toEqual(['tools']);
    expect(saDispatchName).toBe('sa-dispatch');
    expect(saDispatchInject).toEqual(['larkSuperAgent', 'systemPrompt', 'tools']);
    expect(SuperAgentConfig).toBeDefined();
    expect(sys.service).toBeInstanceOf(SuperAgentService);
    expect(sys.promptSections).toEqual([
      { name: 'sa-dispatch:instructions', order: 700, text: SA_DISPATCH_PROMPT },
    ]);
    expect([...sys.registeredTools.keys()].sort()).toEqual([
      'model_list',
      'model_set',
      'send_report',
      'worker_create',
      'worker_end',
      'worker_send',
      'worker_stop',
      'worker_update',
    ]);
    // send_report 对调度会话隐藏、对其他会话可见、对空 sessionId 隐藏
    expect(await sys.isToolVisible(SEND_REPORT_TOOL, dispatchId)).toBe(false);
    expect(await sys.isToolVisible(SEND_REPORT_TOOL, 'sess-any-worker')).toBe(true);
    expect(await sys.isToolVisible(SEND_REPORT_TOOL, '')).toBe(false);

    // 2. 登记工作区笔记（新建 + 覆盖更新）并验证 git 提交
    const createdNote = await sys.service.setWorkspaceNote({
      workspaceId: 'ws-app',
      summary: 'Main application repository',
      keywords: ['app', 'backend'],
      notes: 'initial note',
    });
    expect(createdNote).toEqual({ workspaceId: 'ws-app', created: true });
    const updatedNote = await sys.service.setWorkspaceNote({
      workspaceId: 'ws-app',
      summary: 'Main application repository v2',
      keywords: ['app', 'backend', 'e2e'],
      notes: 'updated note',
    });
    expect(updatedNote).toEqual({ workspaceId: 'ws-app', created: false });
    const wsState = await readWorkspaceState(root);
    expect(wsState.workspaces).toHaveLength(1);
    expect(wsState.workspaces[0]?.summary).toBe('Main application repository v2');

    // 3. 调用 model_list 枚举可用模型目录
    const catalog = (await sys.executeTool('model_list', {}, dispatchId)) as {
      providers: Array<{ provider: string; models: Array<{ model: string; efforts: string[] }> }>;
      skipped: unknown[];
    };
    expect(catalog.skipped).toEqual([]);
    expect(catalog.providers).toEqual([
      {
        provider: 'anthropic',
        models: [{ model: 'claude-sonnet-4', efforts: ['high', 'medium'] }],
      },
      {
        provider: 'deepseek',
        models: [
          { model: 'deepseek-chat', efforts: [] },
          { model: 'deepseek-reasoner', efforts: [] },
        ],
      },
    ]);

    // 4. 调用 worker_create 创建 Worker 会话与任务台账
    const created = (await sys.executeTool(
      'worker_create',
      {
        title: 'Implement OAuth Flow',
        prompt: 'Build OAuth callback handler and tests.',
        workspace_id: 'ws-app',
        message_id: 'om_root_001',
      },
      dispatchId,
    )) as {
      workerId: string;
      sessionId: string;
      agentPreset?: string;
      title: string;
      prompted: boolean;
    };
    expect(created.workerId).toMatch(/^worker-\d{14}-[0-9a-f]{4}$/);
    expect(created.sessionId).toBe('sess-worker-1');
    expect(created.agentPreset).toBe('worker-default');
    expect(created.prompted).toBe(true);

    // 验证渲染输出
    const workerCreateTool = sys.getTool('worker_create');
    expect(workerCreateTool.output?.render?.({} as never, created as never)).toEqual([
      {
        type: 'text',
        text: `created worker ${created.workerId} (session ${created.sessionId}, prompted)`,
      },
    ]);

    const workerAgent = sys.agentsMap.get(created.sessionId)!;
    expect(workerAgent.modelSelection).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      reasoningEffort: 'high',
    });
    expect(workerAgent.steered).toHaveLength(1);
    expect(workerAgent.steered[0]?.source.kind).toBe(MESSAGE_SOURCE);

    // 5. Worker pre-step 包装调度消息（含剥离 system-reminder 帧与闭标签转义）
    const framedDispatchMsg = createUserMessage({
      content: [
        {
          type: 'text',
          text: '<system-reminder>\nCheck </dispatch_session_message> and <\\/system-reminder>\n</system-reminder>',
        },
      ],
      source: { kind: MESSAGE_SOURCE },
    });
    const workerPreStep = await sys.runPreStep(created.sessionId, [
      workerAgent.steered[0]!,
      framedDispatchMsg,
    ]);
    expect(workerPreStep.kind).toBe('enter');
    expect(workerPreStep.messages[0]?.content[0]).toEqual({
      type: 'text',
      text: '<dispatch_session_message>\n',
    });
    const framedText = workerPreStep.messages[1]?.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(framedText).toContain('<\\/dispatch_session_message>');
    expect(framedText).toContain('</system-reminder>');
    // 再次包装保持幂等
    expect(wrapDispatchMessages(workerPreStep.messages)).toBe(workerPreStep.messages);

    // 6. 被管理 Worker 调用 ask_user_question 被 AskGuard 拦截并返回 TASK_RULES_TEXT
    const askOutcome = await sys.runToolPipeline(ASK_TOOL, created.sessionId, async () => ({
      isError: false,
      value: { answers: ['should-not-run'] },
      content: [{ type: 'text', text: 'should-not-run' }],
    }));
    expect(askOutcome.pre).toEqual({ kind: 'allow' });
    expect(askOutcome.result?.content).toEqual([{ type: 'text', text: TASK_RULES_TEXT }]);
    expect(askOutcome.post).toEqual({
      kind: 'accept',
      content: [{ type: 'text', text: TASK_RULES_TEXT }],
    });

    // 7. Worker 写入真实 Markdown 报告文件并调用 send_report(progress)
    const reportAttachment = join(sys.projectWorkspacePath, 'oauth-design.md');
    await writeFile(reportAttachment, '# OAuth Design\n\nCallback flow ready.\n', 'utf8');

    const dispatchAgent = sys.agentsMap.get(dispatchId)!;
    // 启用 settleSteering 分支：令 dispatchAgent 处于 running 且 inbox 尚未消化（或 idle 后检查）
    dispatchAgent.status = 'idle';

    const progressReport = (await sys.executeTool(
      SEND_REPORT_TOOL,
      {
        kind: 'progress',
        text: 'Completed OAuth callback handler; unit tests pass.',
        files: ['oauth-design.md'],
        desc: 'OAuth callback implementation',
      },
      created.sessionId,
    )) as {
      reportId: string;
      taskId: string;
      reportPath: string;
      delivered: boolean;
    };
    expect(progressReport.delivered).toBe(true);
    expect(progressReport.taskId).toBe(created.workerId);
    expect(progressReport.reportId).toMatch(/^report-\d{14}-[0-9a-f]{6}$/);
    expect(existsSync(join(root, progressReport.reportPath))).toBe(true);
    expect(
      existsSync(
        join(root, 'reports', created.workerId, `${progressReport.reportId}-1-oauth-design.md`),
      ),
    ).toBe(true);
    // 调度会话收到 <task_session_message>
    expect(dispatchAgent.steered.length).toBeGreaterThanOrEqual(1);
    const deliveredBlock = dispatchAgent.steered
      .at(-1)!
      .content.map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(deliveredBlock).toContain('<task_session_message');
    expect(deliveredBlock).toContain(`reportid="${progressReport.reportId}"`);
    expect(deliveredBlock).toContain('oauth-design.md');
    // 台账中报告已标记为已投递
    const ledgerAfterProgress = await readTaskState(root);
    expect(ledgerAfterProgress.tasks[0]?.deliveredReportIds).toContain(progressReport.reportId);

    // 本轮已调用过 send_report，turn/end 正常结束不应触发重复自动上报
    const steeredBeforeTurnEnd = dispatchAgent.steered.length;
    sys.emitSessionEvent(created.sessionId, { type: 'turn/start', data: { turn: 1 } });
    sys.emitSessionEvent(created.sessionId, {
      type: 'tool/call',
      data: { turn: 1, name: SEND_REPORT_TOOL },
    });
    sys.emitSessionEvent(created.sessionId, {
      type: 'assistant/message',
      data: { turn: 1, message: { content: [{ type: 'text', text: 'Short closing line.' }] } },
    });
    sys.emitSessionEvent(created.sessionId, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    });
    await flushAsync();
    expect(dispatchAgent.steered.length).toBe(steeredBeforeTurnEnd);

    // 8. 用户直接在 Worker 会话发消息、重启与停止 -> TaskLogObserver 写任务日志 -> Dispatch pre-step 注入快照与增量日志
    sys.emitSessionEvent(created.sessionId, {
      seq: 10,
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Please add PKCE support' }],
      },
    });
    sys.emitSessionEvent(created.sessionId, {
      seq: 11,
      type: 'user/message',
      data: { source: { kind: 'retry' }, content: [] },
    });
    sys.emitSessionEvent(created.sessionId, {
      seq: 12,
      type: 'turn/end',
      data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
    });
    await waitFor(async () => (await readTaskLog(root, created.workerId)).length === 3);

    const logEntries = await readTaskLog(root, created.workerId);
    expect([...logEntries.map((e) => e.type)].sort()).toEqual([
      'user_message',
      'user_restart',
      'user_stop',
    ]);

    // 调度会话首次 pre-step（全新会话）：注入 <task_snapshot> + 近期日志，且插在 <lark-message> 之前
    const larkUserMsg = createUserMessage({
      content: [{ type: 'text', text: '<lark-message>What is the status?</lark-message>' }],
      source: { kind: 'lark', chatId: 'oc_1', messageId: 'om_q1' } as never,
    });
    const dispatchPreStep1 = await sys.runPreStep(dispatchId, [larkUserMsg], 1);
    expect(dispatchPreStep1.messages).toHaveLength(2);
    expect(dispatchPreStep1.messages[0]?.source.kind).toBe(TASK_LOG_SOURCE_KIND);
    const snapshotText = dispatchPreStep1.messages[0]!.content.map((b) =>
      b.type === 'text' ? b.text : '',
    ).join('');
    expect(snapshotText).toContain('<task_snapshot');
    expect(snapshotText).toContain(`id="${created.workerId}"`);
    expect(snapshotText).toContain('Please add PKCE support');
    // 将注入的消息写入调度会话事件日志，模拟真实宿主持久化
    dispatchAgent.session.appendEvent('user/message', dispatchPreStep1.messages[0]);

    // 无新日志时再次 pre-step 不重复注入
    const dispatchPreStepNoop = await sys.runPreStep(dispatchId, [larkUserMsg], 2);
    expect(dispatchPreStepNoop.messages).toHaveLength(1);

    // Worker 再次收到用户消息 -> 调度会话增量注入仅新条目
    sys.emitSessionEvent(created.sessionId, {
      seq: 13,
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Also check refresh tokens' }],
      },
    });
    await waitFor(async () => (await readTaskLog(root, created.workerId)).length === 4);
    const dispatchPreStep2 = await sys.runPreStep(dispatchId, [larkUserMsg], 3);
    expect(dispatchPreStep2.messages).toHaveLength(2);
    const incrementalText = dispatchPreStep2.messages[0]!.content.map((b) =>
      b.type === 'text' ? b.text : '',
    ).join('');
    expect(incrementalText).not.toContain('<task_snapshot');
    expect(incrementalText).toContain('Also check refresh tokens');
    dispatchAgent.session.appendEvent('user/message', dispatchPreStep2.messages[0]);

    // 9. Dispatch 通过 worker_send 引导 Worker -> Worker 调用 send_report(question) -> worker_update + model_set
    const sendRes = (await sys.executeTool(
      'worker_send',
      {
        worker_id: created.workerId,
        text: 'Use S256 for PKCE and confirm token expiry.',
        message_id: 'om_steer_002',
      },
      dispatchId,
    )) as { workerId: string; sessionId: string; delivered: boolean; restored?: boolean };
    expect(sendRes).toEqual({
      workerId: created.workerId,
      sessionId: created.sessionId,
      title: 'Implement OAuth Flow',
      workspaceId: 'ws-app',
      delivered: true,
    });
    expect(workerAgent.steered).toHaveLength(2);

    const questionReport = (await sys.executeTool(
      SEND_REPORT_TOOL,
      {
        kind: 'question',
        text: 'Should access token TTL be 15m or 1h?',
      },
      created.sessionId,
    )) as { reportId: string; delivered: boolean };
    expect(questionReport.delivered).toBe(true);

    const updated = (await sys.executeTool(
      'worker_update',
      {
        worker_id: created.workerId,
        status: 'waiting_user',
        title: 'Implement OAuth + PKCE',
        note: 'Waiting for TTL decision from user',
      },
      dispatchId,
    )) as { workerId: string; status: string };
    expect(updated).toEqual({ workerId: created.workerId, status: 'waiting_user' });

    // 更新 threadId（由 Topic 绑定写入）
    await sys.service.updateTask({ taskId: created.workerId, threadId: 'omt_topic_001' });

    // model_set 切换 Worker 模型与 Dispatch 自身模型
    const workerModelSet = (await sys.executeTool(
      'model_set',
      {
        worker_id: created.workerId,
        provider: 'deepseek',
        model: 'deepseek-reasoner',
      },
      dispatchId,
    )) as {
      workerId: string;
      sessionId: string;
      provider: string;
      model: string;
      previous?: ModelSelection;
    };
    expect(workerModelSet.workerId).toBe(created.workerId);
    expect(workerModelSet.previous).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      reasoningEffort: 'high',
    });
    expect(sys.getTool('model_set').output?.render?.({} as never, workerModelSet as never)).toEqual(
      [{ type: 'text', text: `worker ${created.workerId} now uses deepseek/deepseek-reasoner` }],
    );

    const dispatchModelSet = (await sys.executeTool(
      'model_set',
      {
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        effort: 'medium',
      },
      dispatchId,
    )) as { sessionId: string; provider: string; model: string; effort?: string };
    expect(dispatchModelSet.sessionId).toBe(dispatchId);
    expect(
      sys.getTool('model_set').output?.render?.({} as never, dispatchModelSet as never),
    ).toEqual([
      {
        type: 'text',
        text: `dispatch (${dispatchId}) now uses anthropic/claude-sonnet-4 (medium)`,
      },
    ]);

    // 10. worker_stop 紧急取消活跃 Worker
    const stopRes = (await sys.executeTool(
      'worker_stop',
      { worker_id: created.workerId },
      dispatchId,
    )) as { workerId: string; sessionId: string; accepted: boolean };
    expect(stopRes).toEqual({
      workerId: created.workerId,
      sessionId: created.sessionId,
      accepted: true,
    });
    expect(sys.cancelledSessions).toContain(created.sessionId);

    // 11. 轮次结束自动上报（无 send_report 且无子代理）+ 有运行中子代理时抑制 + 失败通知
    // 11a. 有运行中子代理时抑制自动上报
    const subSession = createFakeSession('sess-sub-1', sys.projectWorkspacePath, {
      origin: 'subagent',
      parentSession: created.sessionId,
    });
    sys.agentsMap.set('sess-sub-1', createFakeAgent(subSession));
    const steeredBeforeSub = dispatchAgent.steered.length;
    sys.emitSessionEvent(created.sessionId, { type: 'turn/start', data: { turn: 2 } });
    sys.emitSessionEvent(created.sessionId, {
      type: 'assistant/message',
      data: { turn: 2, message: { content: [{ type: 'text', text: 'Waiting on subagent...' }] } },
    });
    sys.emitSessionEvent(created.sessionId, {
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'completed' } },
    });
    await flushAsync();
    expect(dispatchAgent.steered.length).toBe(steeredBeforeSub);
    sys.agentsMap.delete('sess-sub-1');

    // 11b. 无子代理且未调 send_report -> 自动上报 turn_end
    sys.emitSessionEvent(created.sessionId, { type: 'turn/start', data: { turn: 3 } });
    sys.emitSessionEvent(created.sessionId, {
      type: 'assistant/message',
      data: {
        turn: 3,
        message: { content: [{ type: 'text', text: 'Auto-reported final summary.' }] },
      },
    });
    sys.emitSessionEvent(created.sessionId, {
      type: 'turn/end',
      data: { turn: 3, reason: { kind: 'completed' } },
    });
    await waitFor(() => dispatchAgent.steered.length === steeredBeforeSub + 1);
    expect(dispatchAgent.steered.length).toBe(steeredBeforeSub + 1);
    const autoReportBlock = dispatchAgent.steered
      .at(-1)!
      .content.map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(autoReportBlock).toContain('origin="turn_end"');

    // 11c. 轮次失败 -> 投递 <task_session_failure>
    const steeredBeforeErr = dispatchAgent.steered.length;
    sys.emitSessionEvent(created.sessionId, {
      type: 'turn/end',
      data: { turn: 4, reason: { kind: 'error', error: new Error('context overflow') } },
    });
    await waitFor(() => dispatchAgent.steered.length === steeredBeforeErr + 1);
    expect(dispatchAgent.steered.length).toBe(steeredBeforeErr + 1);
    const failureBlock = dispatchAgent.steered
      .at(-1)!
      .content.map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(failureBlock).toContain('<task_session_failure');
    expect(failureBlock).toContain('context overflow');

    // 12. worker_end 结束任务并归档台账、报告、任务日志与会话
    const endRes = (await sys.executeTool(
      'worker_end',
      { worker_id: created.workerId, reason: 'completed' },
      dispatchId,
    )) as { workerId: string; sessionId: string; archived: boolean };
    expect(endRes).toEqual({
      workerId: created.workerId,
      sessionId: created.sessionId,
      archived: true,
    });
    expect(sys.archivedSessions.has(created.sessionId)).toBe(true);
    expect((await readTaskState(root)).tasks).toHaveLength(0);
    expect(existsSync(join(root, 'archive', created.workerId, 'task.json'))).toBe(true);
    expect(existsSync(join(root, 'archive', created.workerId, 'reports'))).toBe(true);
    expect(existsSync(join(root, 'archive', created.workerId, ARCHIVED_TASK_LOG))).toBe(true);

    // 13. 话题收到新消息 -> worker_send 自动恢复已归档任务、解除会话归档、迁回报告与日志并恢复执行
    const resumeRes = (await sys.executeTool(
      'worker_send',
      {
        worker_id: created.workerId,
        text: 'User reopened topic: please also handle token revocation.',
        message_id: 'om_reopen_003',
      },
      dispatchId,
    )) as { workerId: string; sessionId: string; delivered: boolean; restored?: boolean };
    expect(resumeRes).toEqual({
      workerId: created.workerId,
      sessionId: created.sessionId,
      title: 'Implement OAuth + PKCE',
      workspaceId: 'ws-app',
      delivered: true,
      restored: true,
    });
    expect(sys.archivedSessions.has(created.sessionId)).toBe(false);
    expect(existsSync(join(root, 'archive', created.workerId))).toBe(false);
    expect(existsSync(join(root, 'reports', created.workerId))).toBe(true);
    expect(existsSync(join(root, TASK_LOG_DIR, `${created.workerId}.jsonl`))).toBe(true);
    const restoredState = await readTaskState(root);
    expect(restoredState.tasks).toHaveLength(1);
    expect(restoredState.tasks[0]?.status).toBe('in_progress');
    expect(restoredState.tasks[0]?.threadId).toBe('omt_topic_001');
    expect(restoredState.tasks[0]?.messages.at(-1)?.text).toContain('token revocation');

    // 验证真实 git 历史记录包含创建、报告、更新、归档、恢复全流程提交
    const gitLog = await runGit(['log', '--oneline'], root);
    expect(gitLog.stdout).toContain(`create ${created.workerId}`);
    expect(gitLog.stdout).toContain(`report ${progressReport.reportId}`);
    expect(gitLog.stdout).toContain(`archive ${created.workerId}`);
    expect(gitLog.stdout).toContain(`restore ${created.workerId}`);

    // 卸载清理
    sys.dispose();
    expect(sys.registeredTools.has(SEND_REPORT_TOOL)).toBe(false);
  });

  it('handles manual session takeover, waiting AskGuard abort + rules injection, archive notice pruning, restoreSession, and pruneTasks', async () => {
    const sys = createDispatchWorkerSystem();
    const root = sys.workspaceRoot!;
    const dispatchId = sys.dispatchSessionId!;
    const dispatchAgent = sys.agentsMap.get(dispatchId)!;

    // 创建一个尚未被管理的手动会话，并写入首条用户消息与一次已完成的轮次
    const manualId = 'sess-manual-1';
    const manualSession = createFakeSession(manualId, sys.projectWorkspacePath, {
      title: 'Manual Investigation\nLine 2',
    });
    manualSession.appendEvent('user/message', {
      content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }],
    });
    sys.agentsMap.set(manualId, createFakeAgent(manualSession));
    sys.workingDirs.set(manualId, sys.projectWorkspacePath);

    // 模拟该会话在接管前刚完成一轮输出（未调 send_report）
    sys.emitSessionEvent(manualId, { type: 'turn/start', data: { turn: 1 } });
    sys.emitSessionEvent(manualId, {
      type: 'assistant/message',
      data: {
        turn: 1,
        message: { content: [{ type: 'text', text: 'Found leaked event listener.' }] },
      },
    });
    sys.emitSessionEvent(manualId, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    });

    // 同时在网关里放一个等待中的 user-questions/request，并启动一个正在等待的 ask_user_question 调用
    sys.pendingRemoteEvents.set('req-1', {
      frame: { event: 'user-questions/request', agentId: manualId },
    });
    let observedAbort = false;
    const waitingAskPromise = sys.runToolPipeline(ASK_TOOL, manualId, (signal) => {
      return new Promise<ToolExecutionResult>((resolve) => {
        signal.addEventListener('abort', () => {
          observedAbort = true;
          resolve({ isError: true, content: [{ type: 'text', text: 'aborted' }] });
        });
      });
    });

    // 接管该会话：取消等待中的提问、补发最后轮次文本、排队任务规则 S
    const managed = await sys.service.manageSession(manualId);
    expect(managed.sessionId).toBe(manualId);
    expect(managed.title).toBe('Manual Investigation Line 2');

    const askResult = await waitingAskPromise;
    expect(observedAbort).toBe(true);
    expect(askResult.post).toEqual({
      kind: 'block',
      feedback: [{ type: 'text', text: ASK_BLOCKED_ERROR }],
    });
    expect(sys.typertGateway.cancelRemoteEvent).toHaveBeenCalledTimes(1);

    // 接管后补发了最后轮次文本给调度会话
    await waitFor(() => dispatchAgent.steered.length >= 1);
    expect(dispatchAgent.steered.length).toBeGreaterThanOrEqual(1);
    const catchUpBlock = dispatchAgent.steered
      .at(-1)!
      .content.map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(catchUpBlock).toContain('origin="turn_end"');

    // 下一次 pre-step 注入 TASK_RULES_TEXT（S）
    const plainMsg = createUserMessage({
      content: [{ type: 'text', text: 'continue' }],
      source: { kind: 'user' },
    });
    const manualPreStep = await sys.runPreStep(manualId, [plainMsg]);
    expect(manualPreStep.messages).toHaveLength(2);
    expect(manualPreStep.messages[0]?.source.kind).toBe(TASK_RULES_SOURCE_KIND);
    // 再次 pre-step 不重复注入 S
    const manualPreStep2 = await sys.runPreStep(manualId, [plainMsg]);
    expect(manualPreStep2.messages).toHaveLength(1);

    // 重复接管或接管调度会话/空 id/不存在会话均抛错
    await expect(sys.service.manageSession('')).rejects.toThrow(
      'session_manage needs a session id',
    );
    await expect(sys.service.manageSession(dispatchId)).rejects.toThrow(
      'the dispatch session cannot be managed',
    );
    await expect(sys.service.manageSession(manualId)).rejects.toThrow('is already managed');
    await expect(sys.service.manageSession('sess-missing')).rejects.toThrow('not found');

    // 模拟宿主归档被管理会话 -> 记录归档通知 -> 调度会话 pre-step 注入并随后自动清理
    sys.emitSessionArchived(manualId);
    await waitFor(async () => (await readArchiveNotices(root)).length === 1);
    const noticesBefore = await readArchiveNotices(root);
    expect(noticesBefore).toHaveLength(1);
    expect(noticesBefore[0]?.taskId).toBe(managed.taskId);

    const dispatchStepWithArchive = await sys.runPreStep(dispatchId, [plainMsg], 1);
    const archivedInjectedText = dispatchStepWithArchive.messages[0]!.content.map((b) =>
      b.type === 'text' ? b.text : '',
    ).join('');
    expect(archivedInjectedText).toContain('<task_session_archived');
    expect(archivedInjectedText).toContain(`taskid="${managed.taskId}"`);
    dispatchAgent.session.appendEvent('user/message', dispatchStepWithArchive.messages[0]);

    // 下一次 pre-step 自动清理已在事件日志里出现过的归档通知
    await sys.runPreStep(dispatchId, [plainMsg], 2);
    expect(await readArchiveNotices(root)).toHaveLength(0);

    // 通过 restoreSession 恢复因 session_archived 结束的任务并置顶
    const restoreResult = await sys.service.restoreSession(manualId, { pin: true });
    expect(restoreResult).toEqual({
      sessionId: manualId,
      taskId: managed.taskId,
      taskRestored: true,
      pinned: true,
    });
    expect(sys.pinnedSessions.has(manualId)).toBe(true);
    expect(sys.archivedSessions.has(manualId)).toBe(false);

    // restoreSession 异常与告警分支
    await expect(sys.service.restoreSession('', { pin: false })).rejects.toThrow(
      'session_restore needs a session id',
    );
    await expect(sys.service.restoreSession(manualId, { pin: false })).rejects.toThrow(
      'is not archived',
    );
    // 已结束原因为 completed 的归档任务不被 restoreSession 恢复，返回 warning
    await sys.service.endTask(managed.taskId, 'completed');
    sys.archivedSessions.add(manualId);
    const restoreCompleted = await sys.service.restoreSession(manualId, { pin: false });
    expect(restoreCompleted.taskRestored).toBe(false);
    expect(restoreCompleted.warning).toContain('completed');

    // pruneTasks：分别清理已归档会话与已不存在会话对应的任务
    const tArchived = await sys.service.createTask({
      title: 'Stale Archived',
      sessionId: 'sess-stale-archived',
      workspaceId: 'ws-app',
      cwd: sys.projectWorkspacePath,
      message: { text: 'run' },
    });
    const tMissing = await sys.service.createTask({
      title: 'Stale Missing',
      sessionId: 'sess-stale-missing',
      workspaceId: 'ws-app',
      cwd: sys.projectWorkspacePath,
      message: { text: 'run' },
    });
    sys.archivedSessions.add('sess-stale-archived');
    const pruned = await sys.service.pruneTasks();
    expect(pruned).toEqual({ ended: 2 });
    const archived1 = await new NotesStore(root).readArchivedTaskById(tArchived.taskId);
    const archived2 = await new NotesStore(root).readArchivedTaskById(tMissing.taskId);
    expect(archived1?.endReason).toBe('session_archived');
    expect(archived2?.endReason).toBe('session_missing');
  });

  it('auto-creates dispatch session on report delivery when missing or archived, serializes concurrent reports, and validates report inputs', async () => {
    // 初始无调度会话（sessionId: null），由 larkBridgeSessions.ensureDispatchSession 懒创建
    const sys = createDispatchWorkerSystem({ dispatchSessionId: null });
    const root = sys.workspaceRoot!;

    const w1 = createFakeSession('sess-w1', sys.projectWorkspacePath);
    const w2 = createFakeSession('sess-w2', sys.projectWorkspacePath);
    sys.agentsMap.set('sess-w1', createFakeAgent(w1));
    sys.agentsMap.set('sess-w2', createFakeAgent(w2));

    const { taskId: t1 } = await sys.service.createTask({
      title: 'Concurrent Task 1',
      sessionId: 'sess-w1',
      workspaceId: 'ws-app',
      cwd: sys.projectWorkspacePath,
      message: { text: 'first' },
    });
    const { taskId: t2 } = await sys.service.createTask({
      title: 'Concurrent Task 2',
      sessionId: 'sess-w2',
      workspaceId: 'ws-app',
      cwd: sys.projectWorkspacePath,
      message: { text: 'second' },
    });

    // 并发调用 send_report，验证懒创建调度会话（仅创建一次）、串行投递与首次快照注入
    const [r1, r2] = (await Promise.all([
      sys.executeTool(SEND_REPORT_TOOL, { kind: 'progress', text: 'Report 1' }, 'sess-w1'),
      sys.executeTool(SEND_REPORT_TOOL, { kind: 'progress', text: 'Report 2' }, 'sess-w2'),
    ])) as Array<{ reportId: string; taskId: string; delivered: boolean }>;
    expect(r1.delivered).toBe(true);
    expect(r2.delivered).toBe(true);
    expect(r1.taskId).toBe(t1);
    expect(r2.taskId).toBe(t2);
    expect(sys.larkBridgeSessions.ensureDispatchSession).toHaveBeenCalledTimes(1);

    const autoDispatch = sys.agentsMap.get('sess-dispatch-auto-1')!;
    expect(autoDispatch.steered.length).toBeGreaterThanOrEqual(1);
    const firstMsg = autoDispatch.steered[0]!.content.map((b) =>
      b.type === 'text' ? b.text : '',
    ).join('');
    // 新建调度会话时随首条上报附带 <task_snapshot>
    expect(firstMsg).toContain('<task_snapshot>');

    // 校验 send_report 各类非法输入与边界条件
    // 1. 缺少调用会话
    await expect(
      sys.executeTool(SEND_REPORT_TOOL, { kind: 'progress', text: 'no session' }),
    ).rejects.toThrow('send_report requires an agent session');
    // 2. 未被管理的会话
    sys.agentsMap.set('sess-unmanaged', createFakeAgent(createFakeSession('sess-unmanaged', root)));
    await expect(
      sys.executeTool(SEND_REPORT_TOOL, { kind: 'progress', text: 'hello' }, 'sess-unmanaged'),
    ).rejects.toThrow(NOT_MANAGED_ERROR);
    // 3. 空正文且无附件
    await expect(
      sys.executeTool(SEND_REPORT_TOOL, { kind: 'progress', text: '   ' }, 'sess-w1'),
    ).rejects.toThrow('send_report needs text or files');
    // 4. 非法 kind（工具参数校验 + service 层校验）
    await expect(
      sys.executeTool(SEND_REPORT_TOOL, { kind: 'invalid', text: 'hi' }, 'sess-w1'),
    ).rejects.toThrow('must be one of');
    await expect(
      sys.service.sendReport({ kind: 'invalid' as never, text: 'hi' }, 'sess-w1'),
    ).rejects.toThrow('send_report kind must be one of');
    // 5. 不存在或非 .md 附件
    const txtFile = join(sys.projectWorkspacePath, 'notes.txt');
    await writeFile(txtFile, 'plain text', 'utf8');
    await expect(
      sys.executeTool(
        SEND_REPORT_TOOL,
        { kind: 'progress', files: ['notes.txt', 'missing.md'] },
        'sess-w1',
      ),
    ).rejects.toThrow('send_report files must be existing .md files');
    // 6. workspaceRoot 为 null 时返回 no_workspace
    sys.writeBridgeStateFile({ sessionId: null, workspaceRoot: null });
    const noWsRes = (await sys.executeTool(
      SEND_REPORT_TOOL,
      { kind: 'progress', text: 'still valid' },
      'sess-w1',
    )) as { delivered: boolean; reason?: string };
    expect(noWsRes).toEqual({ delivered: false, reason: 'no_workspace' });
  });

  it('exercises sa-dispatch error paths, larkBridgeSessions missing fallback, and low-level notes/git/ids/bridge/task-log/archive-notices edge cases', async () => {
    const sys = createDispatchWorkerSystem({
      withBridgeSessions: false,
      config: {
        commonTaskProvider: volatile('invalid'),
        commonTaskModel: volatile('bad-model'),
        commonTaskPreset: volatile('broken-preset'),
      },
    });
    const root = sys.workspaceRoot!;
    const dispatchId = sys.dispatchSessionId!;

    // 1. sa-dispatch 参数与业务错误分支
    await expect(
      sys.executeTool(
        'worker_create',
        { title: ' ', prompt: 'p', workspace_id: 'ws-app' },
        dispatchId,
      ),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      sys.executeTool(
        'worker_create',
        { title: 't', prompt: ' ', workspace_id: 'ws-app' },
        dispatchId,
      ),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      sys.executeTool('worker_create', { title: 't', prompt: 'p', workspace_id: '' }, dispatchId),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      sys.executeTool(
        'worker_create',
        { title: 't', prompt: 'p', workspace_id: 'ws-app', provider: 'anthropic' },
        dispatchId,
      ),
    ).rejects.toThrow(ToolArgsError);
    // 工作区已注册但尚无 workspaces.json 笔记
    await expect(
      sys.executeTool(
        'worker_create',
        { title: 't', prompt: 'p', workspace_id: 'ws-app' },
        dispatchId,
      ),
    ).rejects.toThrow('has no note in workspaces.json');
    // 工作区未注册
    await expect(
      sys.executeTool(
        'worker_create',
        { title: 't', prompt: 'p', workspace_id: 'ws-unknown' },
        dispatchId,
      ),
    ).rejects.toThrow('is not registered in DSH');

    // 登记笔记后：配置的 preset(broken-preset) 与 model(invalid/bad-model) 不可用 -> 降级为宿主默认并记警告，不阻断创建
    await sys.service.setWorkspaceNote({
      workspaceId: 'ws-app',
      summary: 'App workspace',
      keywords: ['app'],
    });
    const fallbackWorker = (await sys.executeTool(
      'worker_create',
      { title: 'Fallback Worker', prompt: 'Do work', workspace_id: 'ws-app' },
      dispatchId,
    )) as { workerId: string; sessionId: string };
    expect(fallbackWorker.workerId).toMatch(/^worker-/);
    expect(sys.logs.some((l) => l.level === 'warn')).toBe(true);

    // 显式指定非法模型 -> 立即抛错
    await expect(
      sys.executeTool(
        'worker_create',
        {
          title: 'Bad Explicit Model',
          prompt: 'Do work',
          workspace_id: 'ws-app',
          provider: 'invalid',
          model: 'bad-model',
        },
        dispatchId,
      ),
    ).rejects.toThrow('Invalid model selection');

    // worker_update / worker_send / worker_stop / worker_end / model_set 错误分支
    await expect(sys.executeTool('worker_update', { worker_id: '' }, dispatchId)).rejects.toThrow(
      ToolArgsError,
    );
    await expect(
      sys.executeTool('worker_update', { worker_id: fallbackWorker.workerId }, dispatchId),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      sys.executeTool(
        'worker_update',
        { worker_id: fallbackWorker.workerId, title: '  ' },
        dispatchId,
      ),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      sys.executeTool(
        'worker_update',
        { worker_id: fallbackWorker.workerId, note: '  ' },
        dispatchId,
      ),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      sys.executeTool(
        'worker_update',
        { worker_id: 'task-00000000000000-0000', status: 'failed' },
        dispatchId,
      ),
    ).rejects.toThrow('task not found');

    // 非法状态转换：in_progress -> failed -> waiting_user（不允许）
    await sys.executeTool(
      'worker_update',
      { worker_id: fallbackWorker.workerId, status: 'failed' },
      dispatchId,
    );
    await expect(
      sys.executeTool(
        'worker_update',
        { worker_id: fallbackWorker.workerId, status: 'waiting_user' },
        dispatchId,
      ),
    ).rejects.toThrow('invalid task status transition');

    await expect(
      sys.executeTool('worker_send', { worker_id: '', text: 'hi' }, dispatchId),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      sys.executeTool('worker_send', { worker_id: fallbackWorker.workerId, text: ' ' }, dispatchId),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      sys.executeTool('worker_send', { worker_id: 'task-nonexistent', text: 'hi' }, dispatchId),
    ).rejects.toThrow('not found');

    await expect(sys.executeTool('worker_stop', { worker_id: '' }, dispatchId)).rejects.toThrow(
      ToolArgsError,
    );
    await expect(
      sys.executeTool('worker_stop', { worker_id: 'task-nonexistent' }, dispatchId),
    ).rejects.toThrow('not found');

    await expect(
      sys.executeTool('model_set', { provider: '', model: 'm' }, dispatchId),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      sys.executeTool('model_set', { provider: 'deepseek', model: 'deepseek-chat' }),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      sys.executeTool(
        'model_set',
        { provider: 'invalid', model: 'bad-model', worker_id: fallbackWorker.workerId },
        dispatchId,
      ),
    ).rejects.toThrow('Invalid model selection');

    // worker_end 时 archiveSession 抛错 -> 仍结束任务并返回 warning
    sys.workspaceRegistry.archiveSession.mockRejectedValueOnce(new Error('disk busy'));
    const endWithWarn = (await sys.executeTool(
      'worker_end',
      { worker_id: fallbackWorker.workerId, reason: 'cancelled' },
      dispatchId,
    )) as { workerId: string; archived: boolean; warning?: string };
    expect(endWithWarn.archived).toBe(false);
    expect(endWithWarn.warning).toContain('disk busy');

    // model_list 部分 provider / model 抛错时写入 skipped
    sys.llm.listModels.mockRejectedValueOnce(new Error('provider offline'));
    const partialCatalog = (await sys.executeTool('model_list', {}, dispatchId)) as {
      providers: unknown[];
      skipped: Array<{ provider: string; error: string }>;
    };
    expect(partialCatalog.skipped).toEqual([{ provider: 'anthropic', error: 'provider offline' }]);

    // 缺少 larkBridgeSessions 时，调度会话不存在且触发上报应返回 create_failed
    sys.writeBridgeStateFile({ sessionId: null, workspaceRoot: root });
    const w3 = createFakeSession('sess-w3', sys.projectWorkspacePath);
    sys.agentsMap.set('sess-w3', createFakeAgent(w3));
    await sys.service.createTask({
      title: 'No Bridge Sessions',
      sessionId: 'sess-w3',
      workspaceId: 'ws-app',
      cwd: sys.projectWorkspacePath,
      message: { text: 'start' },
    });
    const failedDelivery = (await sys.executeTool(
      SEND_REPORT_TOOL,
      { kind: 'progress', text: 'cannot create dispatch' },
      'sess-w3',
    )) as { delivered: boolean; reason?: string };
    expect(failedDelivery.delivered).toBe(false);
    expect(failedDelivery.reason).toContain('create_failed');

    // 2. 低层模块组合边界覆盖：ids / bridge / notes / git / task-log / archive-notices
    // ids.ts
    const fixedDate = new Date(2026, 11, 11, 8, 30, 45);
    expect(idTimestamp(fixedDate)).toBe('20261211083045');
    expect(() => idTimestamp(new Date(Number.NaN))).toThrow('valid date');
    let hexCalls = 0;
    const collidingTaskId = createTaskId(fixedDate, () => (hexCalls++ === 0 ? 'abcd' : 'abce'));
    expect(collidingTaskId).toBe('worker-20261211083045-abcd');
    const secondTaskId = createTaskId(fixedDate, () => (hexCalls++ < 3 ? 'abcd' : 'abcf'));
    expect(secondTaskId).toBe('worker-20261211083045-abcf');
    expect(() => createReportId(fixedDate, () => 'BAD')).toThrow('lowercase hexadecimal');

    // bridge.ts
    const missingHome = makeTempDir('e2e-missing-home-');
    expect(bridgeStatePath(missingHome)).toBe(join(missingHome, 'lark-bridge', 'state.json'));
    expect(await readBridgeState(missingHome)).toEqual({ sessionId: null, workspaceRoot: null });
    mkdirSync(join(missingHome, 'lark-bridge'), { recursive: true });
    writeFileSync(join(missingHome, 'lark-bridge', 'state.json'), '[]', 'utf8');
    expect(await readBridgeState(missingHome)).toEqual({ sessionId: null, workspaceRoot: null });

    // notes.ts & workspace removal & corrupt ledger recovery
    expect(() => isoTime(new Date(Number.NaN))).toThrow('valid date');
    expect(await sys.service.removeWorkspaceNote('ws-nonexistent')).toEqual({
      workspaceId: 'ws-nonexistent',
      removed: false,
    });
    expect(await sys.service.removeWorkspaceNote('ws-app')).toEqual({
      workspaceId: 'ws-app',
      removed: true,
    });
    const notesRoot = makeTempDir('e2e-notes-corrupt-');
    writeFileSync(join(notesRoot, TASKS_FILE), '{bad json', 'utf8');
    writeFileSync(join(notesRoot, WORKSPACES_FILE), '{bad json', 'utf8');
    expect((await readTaskState(notesRoot)).invalid).toBe(true);
    expect((await readWorkspaceState(notesRoot)).invalid).toBe(true);
    const store = new NotesStore(notesRoot);
    // 损坏的台账在 createTask 时可自愈覆盖
    const recovered = await store.createTask({
      title: 'Recovered Task',
      sessionId: 'sess-rec-1',
      workspaceId: null,
      cwd: notesRoot,
      message: { text: 'hello' },
    });
    expect(recovered.taskId).toMatch(/^worker-/);
    expect(await store.readArchivedTaskById('invalid-id')).toBeUndefined();

    // task-log.ts：超长截断 + 重复去重 + 结束后丢弃
    const longText = 'x'.repeat(TASK_LOG_TEXT_LIMIT + 50);
    expect(
      await appendTaskLogEntry(notesRoot, recovered.taskId, {
        sessionId: 'sess-rec-1',
        seq: 1,
        type: 'user_message',
        text: longText,
      }),
    ).toBe('written');
    expect(
      await appendTaskLogEntry(notesRoot, recovered.taskId, {
        sessionId: 'sess-rec-1',
        seq: 1,
        type: 'user_message',
        text: longText,
      }),
    ).toBe('duplicate');
    const logs = await readTaskLog(notesRoot, recovered.taskId);
    expect(logs[0]?.truncated).toBe(true);
    expect(logs[0]?.text.length).toBe(TASK_LOG_TEXT_LIMIT);
    await store.endTask(recovered.taskId, 'completed');
    expect(
      await appendTaskLogEntry(notesRoot, recovered.taskId, {
        sessionId: 'sess-rec-1',
        seq: 2,
        type: 'user_stop',
        text: '',
      }),
    ).toBe('dropped');

    // archive-notices.ts：重复 id 与清理
    const notice = {
      id: `${recovered.taskId}:2026-12-11T08:00:00+08:00`,
      taskId: recovered.taskId,
      sessionId: 'sess-rec-1',
      time: '2026-12-11T08:00:00+08:00',
    };
    expect(await appendArchiveNotice(notesRoot, notice)).toBe('written');
    expect(await appendArchiveNotice(notesRoot, notice)).toBe('duplicate');
    expect(await removeArchiveNotices(notesRoot, (n) => n.id === notice.id)).toBe(1);
    expect(await removeArchiveNotices(notesRoot, (n) => n.id === notice.id)).toBe(0);

    // git.ts：嵌套仓库独立初始化、越界路径与空路径错误
    const parentRepo = makeTempDir('e2e-git-parent-');
    await ensureGitRepository(parentRepo);
    const childRepo = join(parentRepo, 'nested-ws');
    await mkdir(childRepo, { recursive: true });
    await writeFile(join(childRepo, 'item.json'), '{}\n', 'utf8');
    await commitFiles(childRepo, ['item.json'], 'e2e: nested commit');
    const top = await runGit(['rev-parse', '--show-toplevel'], childRepo);
    expect(await realpath(top.stdout.trim())).toBe(await realpath(childRepo));
    await expect(commitFiles(childRepo, [], 'empty')).rejects.toThrow(
      'git commit needs at least one path',
    );
    await expect(commitFiles(childRepo, ['../escape.txt'], 'escape')).rejects.toThrow(
      'must name a file inside the workspace',
    );
    const gitErr = new GitCommandError(['status'], { stderr: 'fatal: not a repo' });
    expect(gitErrorMessage(gitErr)).toContain('fatal: not a repo');
    expect(gitErrorMessage('plain error')).toBe('plain error');
    expect(await readFile(join(childRepo, 'item.json'), 'utf8')).toBe('{}\n');
  });
});
