// Branch closure tests for lark-super-agent (service, notes, managed/*) and sa-dispatch (tools, session-create).
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { ToolArgsError } from '@deepseek-ai/dsh-tools';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LarkSuperAgentService, Task } from '../../src/lark-super-agent/api.ts';
import { applyManagedSessions } from '../../src/lark-super-agent/managed/index.ts';
import {
  type SessionLike,
  TASK_LOG_SOURCE_KIND,
  TaskLogInjector,
} from '../../src/lark-super-agent/managed/task-log-injector.ts';
import { TaskLogObserver } from '../../src/lark-super-agent/managed/task-log-observer.ts';
import { taskRulesMessage } from '../../src/lark-super-agent/managed/task-rules.ts';
import {
  ARCHIVED_TASK_LOG,
  type ArchivedTask,
  isoTime,
  NotesStore,
  readTaskState,
  readWorkspaceState,
  TASK_LOG_DIR,
  TASKS_FILE,
  WORKSPACES_FILE,
} from '../../src/lark-super-agent/notes.ts';
import {
  type AgentLike,
  type ContextLike,
  SuperAgentService,
} from '../../src/lark-super-agent/service.ts';
import {
  buildWorkerCreateTool,
  type DispatchServiceReads,
  type LlmLike,
  messageOf,
  type SessionControllerLike,
} from '../../src/sa-dispatch/session-create.ts';
import {
  buildModelListTool,
  buildModelSetTool,
  buildWorkerEndTool,
  buildWorkerUpdateTool,
} from '../../src/sa-dispatch/tools.ts';
import type { Context } from '../../src/types.ts';
import { makeCtx } from '../helpers/index.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'branch-closure-sa-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeBridgeHome(
  workspaceRoot: string | null,
  sessionId: string | null = 'dispatch',
): Promise<string> {
  const home = await makeTempDir('branch-closure-home-');
  await mkdir(join(home, 'lark-bridge'), { recursive: true });
  await writeFile(
    join(home, 'lark-bridge', 'state.json'),
    JSON.stringify({ workspaceRoot, sessionId }),
    'utf8',
  );
  return home;
}

async function writeBridgeState(
  home: string,
  workspaceRoot: string | null,
  sessionId: string | null,
): Promise<void> {
  await writeFile(
    join(home, 'lark-bridge', 'state.json'),
    JSON.stringify({ workspaceRoot, sessionId }),
    'utf8',
  );
}

function makeContextLike(
  services: Record<string, unknown>,
  warnings: unknown[][] = [],
): ContextLike {
  return {
    get: ((name: string) => services[name]) as ContextLike['get'],
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
  };
}

function sessionNotFoundError(sessionId: string): Error {
  return Object.assign(new Error(`session "${sessionId}" not found`), {
    code: 'session/not-found',
  });
}

function makeAbortExec(agent?: unknown) {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    agent,
  } as never;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

// ============================================================================
// 1. src/sa-dispatch/session-create.ts
// ============================================================================
describe('sa-dispatch/session-create branch closure', () => {
  function makeStubService(overrides: Partial<LarkSuperAgentService> = {}): LarkSuperAgentService {
    return {
      taskModel: () => undefined,
      taskPreset: () => '',
      bridgeSessionId: async () => 'dispatch',
      managedTask: async () => undefined,
      assertDispatchable: async () => undefined,
      createTask: async () => ({ taskId: 'task-20260101000000-0001' }),
      updateTask: async () => ({ taskId: 'task-20260101000000-0001', status: 'in_progress' }),
      endTask: async (taskId) => ({ taskId }),
      manageSession: async (sessionId) => ({
        sessionId,
        taskId: 'task-20260101000000-0001',
        title: 't',
      }),
      restoreSession: async (sessionId) => ({
        sessionId,
        taskRestored: false,
        pinned: false,
      }),
      restoreArchivedTask: async (taskId) => ({ taskId, sessionId: 's1' }),
      setManagedSessionListener: () => undefined,
      setTakeoverReporter: () => undefined,
      sendReport: async () => ({
        reportId: 'r1',
        taskId: 'task-20260101000000-0001',
        reportPath: 'reports/r1.md',
        delivered: true,
      }),
      appendTaskLog: async () => 'written',
      taskLogContext: async () => ({ root: '/tmp', tasks: [] }),
      notifyFailure: async () => undefined,
      notifyArchived: async () => undefined,
      pruneTasks: async () => ({ ended: 0 }),
      registeredWorkspace: (id) => ({ id, path: '/ws' }),
      setWorkspaceNote: async ({ workspaceId }) => ({ workspaceId, created: true }),
      removeWorkspaceNote: async (workspaceId) => ({ workspaceId, removed: true }),
      ...overrides,
    };
  }

  it('covers messageOf non-Error, output.render prompted=false, non-string args, and empty sessionCwd fallback to process.cwd()', async () => {
    expect(messageOf('plain string error')).toBe('plain string error');
    expect(messageOf(42)).toBe('42');

    let capturedCwd = '';
    const steer = vi.fn();
    const sessionController: SessionControllerLike = {
      create: async () => ({ sessionId: 'sess-worker-1' }),
      rename: async ({ title }) => ({ title }),
      cancel: async () => undefined,
      resolveAgent: async () => ({
        agent: {
          session: { header: { cwd: '' } },
          model: { select: vi.fn(), current: () => undefined },
          steer,
        } as unknown as Agent,
      }),
    };
    const reads: DispatchServiceReads = { get: () => undefined };
    const service = makeStubService({
      createTask: async (input) => {
        capturedCwd = input.cwd;
        return { taskId: 'task-20260101000000-aaaa' };
      },
    });
    const tool = buildWorkerCreateTool({
      sessionController,
      reads,
      service,
      logger: { warn: vi.fn() },
    });

    // output.render with prompted: false
    const renderedFalse = tool.output.render(
      {},
      { workerId: 'w1', sessionId: 's1', prompted: false },
    );
    expect(renderedFalse).toEqual([{ type: 'text', text: 'created worker w1 (session s1)' }]);

    // non-string title / prompt / workspace_id
    await expect(
      tool.execute({ title: 123, prompt: 'p', workspace_id: 'ws' }, makeAbortExec()),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      tool.execute({ title: 't', prompt: null, workspace_id: 'ws' }, makeAbortExec()),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      tool.execute({ title: 't', prompt: 'p', workspace_id: undefined }, makeAbortExec()),
    ).rejects.toThrow(ToolArgsError);

    // sessionCwd returns undefined (header.cwd === '') AND exec.agent is undefined -> falls back to process.cwd()
    const res = await tool.execute(
      { title: 'My Task', prompt: 'Do work', workspace_id: 'ws-1' },
      makeAbortExec(undefined),
    );
    expect(res).toMatchObject({
      workerId: 'task-20260101000000-aaaa',
      sessionId: 'sess-worker-1',
      prompted: true,
    });
    expect(capturedCwd).toBe(process.cwd());
    expect(steer).toHaveBeenCalledTimes(1);
  });
});

// ============================================================================
// 2. src/sa-dispatch/tools.ts
// ============================================================================
describe('sa-dispatch/tools branch closure', () => {
  function makeStubService(overrides: Partial<LarkSuperAgentService> = {}): LarkSuperAgentService {
    return {
      taskModel: () => undefined,
      taskPreset: () => '',
      bridgeSessionId: async () => 'dispatch',
      managedTask: async () => undefined,
      assertDispatchable: async () => undefined,
      createTask: async () => ({ taskId: 'task-20260101000000-0001' }),
      updateTask: async (input) => ({
        taskId: input.taskId,
        status: input.status ?? 'in_progress',
      }),
      endTask: async (taskId) => ({ taskId }),
      manageSession: async (sessionId) => ({
        sessionId,
        taskId: 'task-20260101000000-0001',
        title: 't',
      }),
      restoreSession: async (sessionId) => ({
        sessionId,
        taskRestored: false,
        pinned: false,
      }),
      restoreArchivedTask: async (taskId) => ({ taskId, sessionId: 's1' }),
      setManagedSessionListener: () => undefined,
      setTakeoverReporter: () => undefined,
      sendReport: async () => ({
        reportId: 'r1',
        taskId: 'task-20260101000000-0001',
        reportPath: 'reports/r1.md',
        delivered: true,
      }),
      appendTaskLog: async () => 'written',
      taskLogContext: async () => ({ root: '/tmp', tasks: [] }),
      notifyFailure: async () => undefined,
      notifyArchived: async () => undefined,
      pruneTasks: async () => ({ ended: 0 }),
      registeredWorkspace: (id) => ({ id, path: '/ws' }),
      setWorkspaceNote: async ({ workspaceId }) => ({ workspaceId, created: true }),
      removeWorkspaceNote: async (workspaceId) => ({ workspaceId, removed: true }),
      ...overrides,
    };
  }

  it('covers renderJson undefined fallback, worker_update without status, and worker_end missing registry/existing', async () => {
    const updateInputCalls: unknown[] = [];
    const activeTask: Task = {
      id: 'task-20260101000000-0001',
      title: 'T',
      status: 'in_progress',
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      cwd: '/ws',
      reportIds: [],
      deliveredReportIds: [],
      messages: [{ text: 'm', time: '2026-01-01T00:00:00+08:00' }],
      createdAt: '2026-01-01T00:00:00+08:00',
      updatedAt: '2026-01-01T00:00:00+08:00',
    };

    const service = makeStubService({
      updateTask: async (input) => {
        updateInputCalls.push(input);
        return { taskId: input.taskId, status: 'in_progress' };
      },
      taskLogContext: async () => ({ root: '/tmp', tasks: [activeTask] }),
    });

    const updateTool = buildWorkerUpdateTool(service);
    // renderJson(undefined) -> 'null'
    expect(updateTool.output.render({}, undefined)).toEqual([{ type: 'text', text: 'null' }]);

    // worker_update with title only (status === undefined)
    const updated = await updateTool.execute(
      { worker_id: activeTask.id, title: 'Renamed' },
      makeAbortExec(),
    );
    expect(updated).toEqual({ workerId: activeTask.id, status: 'in_progress' });
    expect(updateInputCalls[0]).toEqual({ taskId: activeTask.id, title: 'Renamed' });

    // worker_end with existing task, but workspaceRegistry has no archiveSession function
    const endToolNoArchive = buildWorkerEndTool(service, {
      get: (name) => (name === 'workspaceRegistry' ? {} : undefined),
    });
    const endedNoArchive = await endToolNoArchive.execute(
      { worker_id: activeTask.id, reason: 'completed' },
      makeAbortExec(),
    );
    expect(endedNoArchive).toEqual({
      workerId: activeTask.id,
      sessionId: 'sess-1',
      archived: false,
    });

    // worker_end when findActiveWorker returns undefined (sessionId === undefined)
    const serviceNoTask = makeStubService({
      taskLogContext: async () => ({ root: '/tmp', tasks: [] }),
    });
    const endToolMissing = buildWorkerEndTool(serviceNoTask, { get: () => undefined });
    const endedMissing = await endToolMissing.execute(
      { worker_id: 'task-20260101000000-9999', reason: 'cancelled' },
      makeAbortExec(),
    );
    expect(endedMissing).toEqual({
      workerId: 'task-20260101000000-9999',
      archived: false,
    });
  });

  it('covers model_list missing listModels/resolveModelInfo/efforts and model_set previous=undefined', async () => {
    // 1. llm without listModels
    const llmNoListModels: LlmLike = {
      resolveCallConfig: async () => ({}),
      listProviders: () => [{ id: 'p-nolist' }],
    };
    const modelList1 = buildModelListTool({ get: () => llmNoListModels });
    const res1 = await modelList1.execute({}, makeAbortExec());
    expect(res1).toEqual({
      providers: [],
      skipped: [{ provider: 'p-nolist', error: 'listModels is unavailable' }],
    });

    // 2. llm without resolveModelInfo
    const llmNoInfo: LlmLike = {
      resolveCallConfig: async () => ({}),
      listProviders: () => [{ id: 'p-noinfo' }],
      listModels: async () => [{ id: 'm1' }],
    };
    const modelList2 = buildModelListTool({ get: () => llmNoInfo });
    const res2 = await modelList2.execute({}, makeAbortExec());
    expect(res2).toEqual({
      providers: [{ provider: 'p-noinfo', models: [{ model: 'm1', efforts: [] }] }],
      skipped: [],
    });

    // 3. llm with resolveModelInfo returning no efforts
    const llmNoEfforts: LlmLike = {
      resolveCallConfig: async () => ({}),
      listProviders: () => [{ id: 'p-empty' }],
      listModels: async () => [{ id: 'm2' }],
      resolveModelInfo: async () => ({ reasoning: {} }),
    };
    const modelList3 = buildModelListTool({ get: () => llmNoEfforts });
    const res3 = await modelList3.execute({}, makeAbortExec());
    expect(res3).toEqual({
      providers: [{ provider: 'p-empty', models: [{ model: 'm2', efforts: [] }] }],
      skipped: [],
    });

    // 4. model_set when agent.model.current() returns undefined
    const selectMock = vi.fn();
    const sessionController: SessionControllerLike = {
      create: async () => ({ sessionId: 's1' }),
      rename: async ({ title }) => ({ title }),
      cancel: async () => undefined,
      resolveAgent: async () => ({
        agent: {
          model: {
            current: () => undefined as ModelSelection | undefined,
            select: selectMock,
          },
        } as unknown as Agent,
      }),
    };
    const modelSet = buildModelSetTool({
      service: makeStubService(),
      sessionController,
      reads: { get: () => llmNoEfforts },
    });
    const setRes = await modelSet.execute(
      { provider: 'p-empty', model: 'm2' },
      makeAbortExec({ session: { id: 'dispatch-1' } }),
    );
    expect(setRes).toEqual({
      sessionId: 'dispatch-1',
      provider: 'p-empty',
      model: 'm2',
    });
    expect(selectMock).toHaveBeenCalledWith({ provider: 'p-empty', model: 'm2' });
  });
});

// ============================================================================
// 3. src/lark-super-agent/managed/task-log-observer.ts
// ============================================================================
describe('managed/task-log-observer branch closure', () => {
  it('ignores non-record events, non-record data/source/reason, non-array content, non-text blocks, and unrelated event types', () => {
    const appendTaskLog = vi.fn(async () => 'written' as const);
    const service = { appendTaskLog } as unknown as LarkSuperAgentService;
    const observer = new TaskLogObserver({
      service,
      archivedSessionIds: () => [],
      logger: { warn: vi.fn() },
    });

    // !isRecord(event)
    observer.observe('s1', null);
    observer.observe('s1', 'string');
    observer.observe('s1', []);

    // data not a record
    observer.observe('s1', { seq: 1, type: 'user/message', data: null });
    observer.observe('s1', { seq: 2, type: 'user/message', data: 'bad' });

    // source not a record
    observer.observe('s1', { seq: 3, type: 'user/message', data: { source: 'user', content: [] } });

    // content not an array
    observer.observe('s1', {
      seq: 4,
      type: 'user/message',
      data: { source: { kind: 'user' }, content: 'not-array' },
    });

    // content with non-text blocks alongside text block
    observer.observe('s1', {
      seq: 5,
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [null, { type: 'image', url: 'x' }, { type: 'text', text: 'hello' }],
      },
    });
    expect(appendTaskLog).toHaveBeenCalledTimes(1);
    expect(appendTaskLog).toHaveBeenCalledWith('s1', {
      seq: 5,
      type: 'user_message',
      text: 'hello',
    });

    // unrelated event type (neither user/message nor turn/end)
    observer.observe('s1', { seq: 6, type: 'assistant/message', data: {} });

    // turn/end with non-record reason
    observer.observe('s1', { seq: 7, type: 'turn/end', data: { reason: 'aborted' } });

    expect(appendTaskLog).toHaveBeenCalledTimes(1);
  });
});

// ============================================================================
// 4. src/lark-super-agent/managed/index.ts
// ============================================================================
describe('managed/index branch closure', () => {
  it('covers eventData fallbacks, subagentChecker non-matching parent, empty sessionIds, reject decisions, hasTaskRules=true, and non-record archive payload', async () => {
    const notifyFailure = vi.fn(async () => undefined);
    const notifyArchived = vi.fn(async () => undefined);
    const appendTaskLog = vi.fn(async () => 'written' as const);
    let managedListener: ((sessionId: string) => void) | undefined;

    const service = {
      managedTask: async (sid: string) =>
        sid === 'managed-1'
          ? {
              id: 'task-20260101000000-0001',
              title: 'T',
              status: 'in_progress',
              sessionId: sid,
              workspaceId: 'ws',
              cwd: '/ws',
              reportIds: [],
              deliveredReportIds: [],
              messages: [{ text: 'go', time: '2026-01-01T00:00:00+08:00' }],
              createdAt: '2026-01-01T00:00:00+08:00',
              updatedAt: '2026-01-01T00:00:00+08:00',
            }
          : undefined,
      setManagedSessionListener: (fn: (sessionId: string) => void) => {
        managedListener = fn;
      },
      setTakeoverReporter: vi.fn(),
      notifyFailure,
      notifyArchived,
      appendTaskLog,
      sendReport: vi.fn(async () => ({
        reportId: 'r1',
        taskId: 'task-20260101000000-0001',
        reportPath: 'reports/r1.md',
        delivered: true,
      })),
      taskLogContext: async () => ({ root: '/tmp', tasks: [] }),
    } as unknown as LarkSuperAgentService;

    const gatewayCancel = vi.fn();
    const ctx = makeCtx({
      services: {
        agents: {
          list: () => [
            // subagent belonging to a DIFFERENT parent session (hits L52 if[1])
            {
              session: { id: 'sub-other', header: { origin: 'subagent', parentSession: 'other' } },
            },
          ],
        },
        typertGateway: {
          pendingRemoteEvents: new Map([
            ['req-1', { frame: { event: 'user-questions/request', agentId: 's-ask' } }],
          ]),
          cancelRemoteEvent: gatewayCancel,
        },
      },
    });

    applyManagedSessions(ctx as unknown as Context, service, async () => 'dispatch-1');

    const sessionEventHandlers = ctx._onCallbacks.get('session/event') ?? [];
    const preStepHandlers = ctx._onCallbacks.get('agent/pre-step') ?? [];
    const archiveHandlers = ctx._onCallbacks.get('workspace/session-archived') ?? [];

    expect(sessionEventHandlers.length).toBe(1);
    expect(preStepHandlers.length).toBe(2);
    expect(archiveHandlers.length).toBe(1);

    const onSessionEvent = sessionEventHandlers[0]!;
    const onPreStepWrap = preStepHandlers[0]!;
    const onPreStepLog = preStepHandlers[1]!;
    const onArchived = archiveHandlers[0]!;

    // 1. session/event with empty or undefined session.id (L117)
    onSessionEvent({ id: undefined }, { type: 'turn/end' });
    onSessionEvent({ id: '' }, { type: 'turn/end' });

    // 2. session/event with non-record event (L26)
    onSessionEvent({ id: 'managed-1' }, null);

    // 3. session/event without .data wrapper (L27) and reason not a record (L122)
    onSessionEvent({ id: 'managed-1' }, { type: 'turn/end', reason: 'not-a-record' });

    // 4. session/event with type only on data (L28) and reason.kind === 'error' without .error (L124)
    onSessionEvent({ id: 'managed-1' }, { data: { type: 'turn/end', reason: { kind: 'error' } } });
    await vi.waitFor(() => {
      expect(notifyFailure).toHaveBeenCalledWith('managed-1', 'turn failed');
    });

    // 5. trigger subagentChecker with non-matching parentSession via turn/end completed after assistant text (L52)
    onSessionEvent(
      { id: 'managed-1' },
      {
        seq: 1,
        type: 'assistant/message',
        data: { turn: 1, message: { content: [{ type: 'text', text: 'finished' }] } },
      },
    );
    onSessionEvent(
      { id: 'managed-1' },
      { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    );
    await vi.waitFor(() => {
      expect(service.sendReport).toHaveBeenCalledTimes(1);
    });

    // 6. pre-step handler 1 & 2 with reject decision (L132, L146)
    const rejected = { kind: 'reject' as const };
    expect(
      await onPreStepWrap(
        { agent: { session: { id: 'managed-1' } }, step: 1 },
        async () => rejected,
      ),
    ).toBe(rejected);
    expect(
      await onPreStepLog(
        { agent: { session: { id: 'dispatch-1' } }, step: 1 },
        async () => rejected,
      ),
    ).toBe(rejected);

    // 7. pre-step handler 1 & 2 with empty/undefined sessionId (L134, L149)
    const emptyDecision = {
      kind: 'continue' as const,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }] })],
    };
    expect(
      await onPreStepWrap({ agent: { session: { id: '' } }, step: 1 }, async () => emptyDecision),
    ).toBe(emptyDecision);
    expect(await onPreStepLog({ agent: { session: {} }, step: 1 }, async () => emptyDecision)).toBe(
      emptyDecision,
    );

    // 8. pre-step handler 1 with askGuard.takeRules(sessionId) === true AND hasTaskRules(wrapped) === true (L138)
    managedListener?.('s-ask');
    expect(gatewayCancel).toHaveBeenCalledTimes(1);

    const alreadyHasRules = {
      kind: 'continue' as const,
      messages: [taskRulesMessage()],
    };
    const resWithRules = (await onPreStepWrap(
      { agent: { session: { id: 's-ask' } }, step: 2 },
      async () => alreadyHasRules,
    )) as { kind: string; messages: unknown[] };
    expect(resWithRules.messages).toHaveLength(1);

    // 9. workspace/session-archived with non-record payload (L164)
    onArchived(null);
    onArchived('not-an-object');
    expect(notifyArchived).not.toHaveBeenCalled();
  });
});

// ============================================================================
// 5. src/lark-super-agent/managed/task-log-injector.ts
// ============================================================================
describe('managed/task-log-injector branch closure', () => {
  it('covers truncated entry, missing/invalid reportTime, malformed scan events, null workspaceId, and timestamp tie-breaking sort in snapshot & incremental modes', async () => {
    const root = await makeTempDir('branch-closure-tli-');
    const taskId1 = 'task-20260101000000-0001';
    const taskId2 = 'task-20260101000000-0002';

    // Report 1: no time front matter (L80)
    await mkdir(join(root, 'reports', taskId1), { recursive: true });
    await writeFile(
      join(root, 'reports', taskId1, 'rep-no-time.md'),
      '---\nkind: progress\n---\nbody\n',
      'utf8',
    );

    // Report 2: invalid time string (L82)
    await mkdir(join(root, 'reports', taskId2), { recursive: true });
    await writeFile(
      join(root, 'reports', taskId2, 'rep-bad-time.md'),
      '---\ntime: "not-a-valid-date"\n---\nbody\n',
      'utf8',
    );

    // Task log entries with same timestamp (for tie-breaker sort L188) and truncated: true (L66)
    await mkdir(join(root, TASK_LOG_DIR), { recursive: true });
    const sameTime = '2026-01-01T01:00:00+08:00';
    await writeFile(
      join(root, TASK_LOG_DIR, `${taskId1}.jsonl`),
      [
        JSON.stringify({
          id: 's1:2',
          taskId: taskId1,
          sessionId: 's1',
          time: sameTime,
          type: 'user_message',
          text: 'second',
          truncated: true,
        }),
        JSON.stringify({
          id: 's1:1',
          taskId: taskId1,
          sessionId: 's1',
          time: sameTime,
          type: 'user_message',
          text: 'first',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const tasks: Task[] = [
      {
        id: taskId1,
        title: 'Task 1',
        status: 'in_progress',
        sessionId: 's1',
        workspaceId: null, // covers L165 task.workspaceId ?? ''
        cwd: '/ws',
        reportIds: ['rep-no-time'],
        deliveredReportIds: ['rep-no-time'],
        messages: [{ text: 'go', time: sameTime }],
        createdAt: sameTime,
        updatedAt: sameTime,
      },
      {
        id: taskId2,
        title: 'Task 2',
        status: 'in_progress',
        sessionId: 's2',
        workspaceId: 'ws-2',
        cwd: '/ws2',
        reportIds: ['rep-bad-time'],
        deliveredReportIds: ['rep-bad-time'],
        messages: [{ text: 'go', time: sameTime }],
        createdAt: sameTime,
        updatedAt: sameTime,
      },
    ];

    const service = {
      taskLogContext: async () => ({ root, tasks }),
    } as unknown as LarkSuperAgentService;

    const injector = new TaskLogInjector(service);

    // 1. Fresh session with malformed events before any TASK_LOG_SOURCE_KIND -> triggers snapshot + scan branches
    const events: unknown[] = [
      null, // !isRecord(event) (L111)
      { type: 'assistant/message', data: {} }, // event.type !== 'user/message' (L111)
      { type: 'user/message', data: null }, // !isRecord(event.data) (L112)
      { type: 'user/message', data: { source: 'plain' } }, // !isRecord(message.source) (L113)
      { type: 'user/message', data: { source: { kind: 'user' }, content: [] } }, // source.kind !== TASK_LOG_SOURCE_KIND (L114)
    ];
    const session1: SessionLike = {
      get seq() {
        return events.length;
      },
      eventAt: (seq: never) => events[seq as number],
    };

    const snapMsg = await injector.build('dispatch-1', session1);
    expect(snapMsg).toBeDefined();
    const snapText = (snapMsg!.content[0] as { text: string }).text;
    expect(snapText).toContain('workspace=""');
    expect(snapText).toContain('truncated="true"');
    // s1:1 sorted before s1:2 by id tie-breaker
    expect(snapText.indexOf('id="s1:1"')).toBeLessThan(snapText.indexOf('id="s1:2"'));

    // 2. Incremental mode: add malformed TASK_LOG_SOURCE_KIND events (non-array content L116, non-text block L118)
    //    and a valid marker so state.marked = true, plus new unseen entries with both different & equal timestamps (L220)
    events.push(
      {
        type: 'user/message',
        data: { source: { kind: TASK_LOG_SOURCE_KIND }, content: 'not-array' },
      },
      {
        type: 'user/message',
        data: {
          source: { kind: TASK_LOG_SOURCE_KIND },
          content: [
            null,
            { type: 'image' },
            { type: 'text', text: 123 },
            { type: 'text', text: '<task_snapshot covers_entries="s1:1,s1:2"></task_snapshot>' },
          ],
        },
      },
    );

    const laterTime = '2026-01-01T02:00:00+08:00';
    await writeFile(
      join(root, TASK_LOG_DIR, `${taskId1}.jsonl`),
      [
        JSON.stringify({
          id: 's1:1',
          taskId: taskId1,
          sessionId: 's1',
          time: sameTime,
          type: 'user_message',
          text: 'first',
        }),
        JSON.stringify({
          id: 's1:2',
          taskId: taskId1,
          sessionId: 's1',
          time: sameTime,
          type: 'user_message',
          text: 'second',
        }),
        JSON.stringify({
          id: 's1:4',
          taskId: taskId1,
          sessionId: 's1',
          time: laterTime,
          type: 'user_message',
          text: 'later-b',
        }),
        JSON.stringify({
          id: 's1:3',
          taskId: taskId1,
          sessionId: 's1',
          time: laterTime,
          type: 'user_message',
          text: 'later-a',
        }),
        JSON.stringify({
          id: 's1:5',
          taskId: taskId1,
          sessionId: 's1',
          time: '2026-01-01T01:30:00+08:00',
          type: 'user_message',
          text: 'mid',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const incMsg = await injector.build('dispatch-1', session1);
    expect(incMsg).toBeDefined();
    const incText = (incMsg!.content[0] as { text: string }).text;
    // Order should be s1:5 (01:30), then s1:3 (02:00), then s1:4 (02:00)
    expect(incText.indexOf('id="s1:5"')).toBeLessThan(incText.indexOf('id="s1:3"'));
    expect(incText.indexOf('id="s1:3"')).toBeLessThan(incText.indexOf('id="s1:4"'));
  });
});

// ============================================================================
// 6. src/lark-super-agent/notes.ts
// ============================================================================
describe('lark-super-agent/notes branch closure', () => {
  it('covers isoTime negative offset, duplicate workspaceId, readText non-ENOENT, validateLine, invalid taskId, threadId on createTask, and markReportsDelivered missing task', async () => {
    // isoTime with negative offset (L234)
    const date = new Date('2026-01-01T12:00:00Z');
    vi.spyOn(date, 'getTimezoneOffset').mockReturnValue(300); // UTC-05:00
    expect(isoTime(date)).toMatch(/-05:00$/);

    const root = await makeTempDir('branch-closure-notes-');

    // duplicate workspaceId in workspaces.json (L223)
    const at = '2026-01-01T00:00:00+08:00';
    await writeFile(
      join(root, WORKSPACES_FILE),
      JSON.stringify({
        version: 1,
        workspaces: [
          { workspaceId: 'ws-dup', summary: 'A', keywords: ['a'], notes: '', updatedAt: at },
          { workspaceId: 'ws-dup', summary: 'B', keywords: ['b'], notes: '', updatedAt: at },
        ],
      }),
      'utf8',
    );
    expect(await readWorkspaceState(root)).toEqual({ version: 1, workspaces: [], invalid: true });

    // readText non-ENOENT (directory where file expected -> EISDIR) (L148)
    const badRoot = await makeTempDir('branch-closure-notes-eisdir-');
    await mkdir(join(badRoot, TASKS_FILE), { recursive: true });
    await expect(readTaskState(badRoot)).rejects.toThrow();

    // NotesStore invalid taskId (L312)
    const badIdStore = new NotesStore(root, { taskId: () => 'not-a-valid-task-id' });
    await expect(
      badIdStore.createTask({
        title: 'T',
        sessionId: 's1',
        workspaceId: 'ws-1',
        cwd: '/ws',
        message: { text: 'hi' },
      }),
    ).rejects.toThrow('invalid task id');

    // validateLine rejects multiline title (L254)
    const store = new NotesStore(root, { now: () => new Date('2026-01-01T00:00:00Z') });
    await expect(
      store.createTask({
        title: 'line1\nline2',
        sessionId: 's1',
        workspaceId: 'ws-1',
        cwd: '/ws',
        message: { text: 'hi' },
      }),
    ).rejects.toThrow('single-line');

    // createTask with threadId (L319, L320, L334)
    const { taskId } = await store.createTask({
      title: 'Thread Task',
      sessionId: 's-thread',
      workspaceId: 'ws-1',
      cwd: '/ws',
      threadId: 'omt_123',
      message: { text: 'hello' },
    });
    const tasks = await store.listTasks();
    expect(tasks.find((t) => t.id === taskId)?.threadId).toBe('omt_123');

    // markReportsDelivered with non-existent taskId (L389)
    const delivered = await store.markReportsDelivered([
      { taskId: 'task-20260101000000-ffff', reportIds: ['r1'] },
    ]);
    expect(delivered).toEqual({ changed: false });
  });

  it('covers readArchivedTaskById invalid/schema-fail, latestArchivedTask non-ENOENT/invalid/older-second, and restoreTask duplicate id / existing log conflict', async () => {
    const root = await makeTempDir('branch-closure-notes-arch-');
    const store = new NotesStore(root, { now: () => new Date('2026-01-01T00:00:00Z') });

    // latestArchivedTask when archive is a regular file (ENOTDIR -> non-ENOENT L464)
    const fileArchiveRoot = await makeTempDir('branch-closure-notes-enotdir-');
    await writeFile(join(fileArchiveRoot, 'archive'), 'not-a-dir', 'utf8');
    const fileArchiveStore = new NotesStore(fileArchiveRoot);
    await expect(fileArchiveStore.latestArchivedTask('s1')).rejects.toThrow();

    // readArchivedTaskById missing / invalid JSON (L451) and schema fail (L453)
    const idMissing = 'task-20260101000000-aaaa';
    expect(await store.readArchivedTaskById(idMissing)).toBeUndefined();

    const idBadJson = 'task-20260101000000-bbbb';
    await mkdir(join(root, 'archive', idBadJson), { recursive: true });
    await writeFile(join(root, 'archive', idBadJson, 'task.json'), '{bad json', 'utf8');
    expect(await store.readArchivedTaskById(idBadJson)).toBeUndefined();

    const idBadSchema = 'task-20260101000000-cccc';
    await mkdir(join(root, 'archive', idBadSchema), { recursive: true });
    await writeFile(join(root, 'archive', idBadSchema, 'task.json'), '{"version":1}', 'utf8');
    expect(await store.readArchivedTaskById(idBadSchema)).toBeUndefined();

    // Two valid archived tasks for same session where one is older than the other (L470, L472, L475)
    const baseTask = (id: string, archivedAt: string): ArchivedTask => ({
      id,
      title: 'Archived',
      status: 'in_progress',
      sessionId: 's-arch',
      workspaceId: 'ws-1',
      cwd: '/ws',
      reportIds: [],
      deliveredReportIds: [],
      messages: [{ text: 'm', time: '2026-01-01T00:00:00+08:00' }],
      createdAt: '2026-01-01T00:00:00+08:00',
      updatedAt: '2026-01-01T00:00:00+08:00',
      archivedAt,
      endReason: 'session_archived',
    });
    // Name 1 has LATER archivedAt, Name 2 has EARLIER archivedAt -> covers both branches of L475
    const idNewer = 'task-20260101000001-0001';
    const idOlder = 'task-20260101000002-0002';
    await mkdir(join(root, 'archive', idNewer), { recursive: true });
    await writeFile(
      join(root, 'archive', idNewer, 'task.json'),
      JSON.stringify(baseTask(idNewer, '2026-01-02T00:00:00+08:00')),
      'utf8',
    );
    await mkdir(join(root, 'archive', idOlder), { recursive: true });
    await writeFile(
      join(root, 'archive', idOlder, 'task.json'),
      JSON.stringify(baseTask(idOlder, '2026-01-01T00:00:00+08:00')),
      'utf8',
    );
    const latest = await store.latestArchivedTask('s-arch');
    expect(latest?.id).toBe(idNewer);

    // restoreTask duplicate task id with different sessionId (L490)
    const dupId = 'task-20260101000003-0003';
    const dupStore = new NotesStore(root, { taskId: () => dupId });
    await dupStore.createTask({
      title: 'Existing',
      sessionId: 's-existing',
      workspaceId: 'ws-1',
      cwd: '/ws',
      message: { text: 'go' },
    });
    const archivedSameId: ArchivedTask = {
      ...baseTask(dupId, '2026-01-02T00:00:00+08:00'),
      sessionId: 's-different',
    };
    await expect(store.restoreTask(archivedSameId)).rejects.toThrow(`task ${dupId} already exists`);

    // restoreTask with existing task-log conflict (L503)
    const idLogConflict = 'task-20260101000004-0004';
    await mkdir(join(root, 'archive', idLogConflict), { recursive: true });
    await writeFile(join(root, 'archive', idLogConflict, ARCHIVED_TASK_LOG), '{}\n', 'utf8');
    await mkdir(join(root, TASK_LOG_DIR), { recursive: true });
    await writeFile(join(root, TASK_LOG_DIR, `${idLogConflict}.jsonl`), '{}\n', 'utf8');
    const archivedWithLog: ArchivedTask = {
      ...baseTask(idLogConflict, '2026-01-02T00:00:00+08:00'),
      sessionId: 's-log-conflict',
    };
    await expect(store.restoreTask(archivedWithLog)).rejects.toThrow(
      `${idLogConflict} already has a task log; refusing to overwrite it`,
    );
  });
});

// ============================================================================
// 7. src/lark-super-agent/service.ts
// ============================================================================
describe('lark-super-agent/service branch closure', () => {
  it('covers default taskModel/taskPreset, options.now/taskId, appendTaskLog with now, errorMessage non-Error/non-string, and registeredWorkspace variants', async () => {
    const root = await makeTempDir('branch-closure-svc-1-');
    const home = await makeBridgeHome(root, 'dispatch');
    const warnings: unknown[][] = [];

    // 1. default taskModel & taskPreset (L249, L250) + options.now & options.taskId (L273, L274, L820)
    const fixedDate = new Date('2026-01-01T00:00:00Z');
    const svc = new SuperAgentService(makeContextLike({}, warnings), {
      home,
      now: () => fixedDate,
      taskId: () => 'task-20260101000000-abcd',
    });
    expect(svc.taskModel()).toBeUndefined();
    expect(svc.taskPreset()).toBe('');

    const { taskId } = await svc.createTask({
      title: 'T1',
      sessionId: 's1',
      workspaceId: 'ws-1',
      cwd: '/ws',
      message: { text: 'go' },
    });
    expect(taskId).toBe('task-20260101000000-abcd');
    expect(await svc.appendTaskLog('s1', { seq: 1, type: 'user_message', text: 'hello' })).toBe(
      'written',
    );

    // 2. errorMessage branches via notifyFailure (L139 if[1], L141 if[1])
    const steered: string[] = [];
    const svcNotify = new SuperAgentService(
      makeContextLike({
        sessionController: {
          resolveAgent: async () => ({
            steer: (msg: { content: { text: string }[] }) => steered.push(msg.content[0]!.text),
          }),
        },
      }),
      { home },
    );
    await svcNotify.notifyFailure('s1', 'plain string error');
    await svcNotify.notifyFailure('s1', { message: 12345 });
    expect(steered[0]).toContain('plain string error');
    expect(steered[1]).toContain('[object Object]');

    // 3. registeredWorkspace variants (L519, L520 workspaces & entries, L521, L524)
    expect(() => svc.registeredWorkspace('ws-1')).toThrow('workspaceRegistry is unavailable');

    const svcNoList = new SuperAgentService(makeContextLike({ workspaceRegistry: {} }), { home });
    expect(() => svcNoList.registeredWorkspace('ws-1')).toThrow(
      'workspaceRegistry cannot list workspaces',
    );

    const svcWorkspaces = new SuperAgentService(
      makeContextLike({
        workspaceRegistry: { workspaces: () => [{ id: 'ws-w', path: '/w' }] },
      }),
      { home },
    );
    expect(svcWorkspaces.registeredWorkspace('ws-w')).toEqual({ id: 'ws-w', path: '/w' });

    const svcEntries = new SuperAgentService(
      makeContextLike({
        workspaceRegistry: { entries: () => [{ id: 'ws-e', path: '   ' }] },
      }),
      { home },
    );
    expect(() => svcEntries.registeredWorkspace('ws-e')).toThrow(
      'registered workspace ws-e has no valid path',
    );
  });

  it('covers manageSession edge cases: missing controller, missing session, workspaceOf non-string path & mismatch, and firstUserText edge cases', async () => {
    const root = await makeTempDir('branch-closure-svc-manage-');
    const home = await makeBridgeHome(root, 'dispatch');

    // Missing sessionController (L319)
    const svcNoCtrl = new SuperAgentService(makeContextLike({}), { home });
    await expect(svcNoCtrl.manageSession('s1')).rejects.toThrow('sessionController is unavailable');

    // Agent with undefined session (L345), workspaceRegistry with non-string path (L357) and non-string id (L359)
    const svcNoSession = new SuperAgentService(
      makeContextLike({
        sessionController: { resolveAgent: async () => ({ agent: {} }) },
        workspaceRegistry: {
          list: () => [
            { id: 'bad-path', path: 123 },
            { id: 999, path: process.cwd() },
          ],
        },
      }),
      { home },
    );
    const m0 = await svcNoSession.manageSession('s-nosession');
    expect(m0.title).toBe('s-nosession');

    // firstUserText: non-user/message event (L158) + non-array content (L160)
    const svcNonArray = new SuperAgentService(
      makeContextLike({
        sessionController: {
          resolveAgent: async () => ({
            agent: {
              session: {
                id: 's-nonarray',
                header: { cwd: '/p' },
                surface: { nodes: [0, 1] },
                eventAt: (seq: number) =>
                  seq === 0
                    ? { type: 'session/start' }
                    : { type: 'user/message', data: { content: 'not-an-array' } },
              },
            },
          }),
        },
      }),
      { home },
    );
    await svcNonArray.manageSession('s-nonarray');
    const tNonArray = await svcNonArray.managedTask('s-nonarray');
    expect(tNonArray?.messages[0]?.text).toBe('s-nonarray');

    // firstUserText: non-text block (L165) + whitespace-only text -> undefined (L169)
    const svcBlankText = new SuperAgentService(
      makeContextLike({
        sessionController: {
          resolveAgent: async () => ({
            agent: {
              session: {
                id: 's-blank',
                header: { cwd: '/p' },
                surface: { nodes: [0] },
                eventAt: () => ({
                  type: 'user/message',
                  data: { content: [{ type: 'image' }, { type: 'text', text: '   ' }] },
                }),
              },
            },
          }),
        },
      }),
      { home },
    );
    await svcBlankText.manageSession('s-blank');
    const tBlank = await svcBlankText.managedTask('s-blank');
    expect(tBlank?.messages[0]?.text).toBe('s-blank');
  });

  it('covers pruneTasks edge cases: empty tasks, missing registry/query, non-record/dead/flat/non-string-id session records', async () => {
    const root = await makeTempDir('branch-closure-svc-prune-');
    const home = await makeBridgeHome(root, 'dispatch');

    // 1. tasks.length === 0 (L401)
    const svcEmpty = new SuperAgentService(makeContextLike({}), { home });
    expect(await svcEmpty.pruneTasks()).toEqual({ ended: 0 });

    // Seed two tasks
    await svcEmpty.createTask({
      title: 'Keep',
      sessionId: 's-keep',
      workspaceId: 'ws-1',
      cwd: '/ws',
      message: { text: 'go' },
    });
    await svcEmpty.createTask({
      title: 'Dead',
      sessionId: 's-dead',
      workspaceId: 'ws-1',
      cwd: '/ws',
      message: { text: 'go' },
    });

    // 2. sessionQuery missing (L403, L405)
    expect(await svcEmpty.pruneTasks()).toEqual({ ended: 0 });

    // 3. sessionQuery with non-record (L410), live=false & persisted=false (L411), flat record without header (L412), non-string header.id (L413)
    const svcQuery = new SuperAgentService(
      makeContextLike({
        sessionQuery: {
          listSessions: async () => [
            null,
            { live: false, persisted: false, id: 's-dead' },
            { live: true, persisted: false, id: 's-keep' },
            { header: { id: 12345 } },
          ],
        },
      }),
      { home },
    );
    expect(await svcQuery.pruneTasks()).toEqual({ ended: 1 });
    expect(await svcQuery.managedTask('s-keep')).toBeDefined();
    expect(await svcQuery.managedTask('s-dead')).toBeUndefined();
  });

  it('covers restoreSession & restoreArchivedTask error and warning branches', async () => {
    const root = await makeTempDir('branch-closure-svc-restore-');
    const home = await makeBridgeHome(root, 'dispatch');

    // restoreSession: missing unarchiveSession (L430)
    const svcNoUnarchive = new SuperAgentService(makeContextLike({ workspaceRegistry: {} }), {
      home,
    });
    await expect(svcNoUnarchive.restoreSession('s1', { pin: false })).rejects.toThrow(
      'workspaceRegistry cannot unarchive sessions',
    );

    // restoreSession: archivedSessionIds undefined (L433)
    const svcNoArchivedList = new SuperAgentService(
      makeContextLike({
        workspaceRegistry: { unarchiveSession: vi.fn(async () => undefined) },
      }),
      { home },
    );
    await expect(svcNoArchivedList.restoreSession('s1', { pin: false })).rejects.toThrow(
      'session s1 is not archived',
    );

    // restoreSession: session has an archived task (session_archived) AND already has an unfinished task (L447) + pinSession missing (L471)
    const svcBase = new SuperAgentService(makeContextLike({}), { home });
    const { taskId: archivedId } = await svcBase.createTask({
      title: 'Old',
      sessionId: 's-both',
      workspaceId: 'ws-1',
      cwd: '/ws',
      message: { text: 'old' },
    });
    await svcBase.endTask(archivedId, 'session_archived');
    await svcBase.createTask({
      title: 'New',
      sessionId: 's-both',
      workspaceId: 'ws-1',
      cwd: '/ws',
      message: { text: 'new' },
    });

    const svcRestoreBoth = new SuperAgentService(
      makeContextLike({
        workspaceRegistry: {
          archivedSessionIds: ['s-both'],
          unarchiveSession: vi.fn(async () => undefined),
          // pinSession intentionally omitted -> L471
        },
      }),
      { home },
    );
    const restoreRes = await svcRestoreBoth.restoreSession('s-both', { pin: true });
    expect(restoreRes.taskRestored).toBe(false);
    expect(restoreRes.pinned).toBe(false);
    expect(restoreRes.warning).toContain('already has an unfinished task');
    expect(restoreRes.warning).toContain('workspaceRegistry cannot pin sessions');

    // restoreArchivedTask: empty id (L492)
    await expect(svcBase.restoreArchivedTask('   ')).rejects.toThrow(
      'restoreArchivedTask needs a task id',
    );

    // restoreArchivedTask: archived session without unarchiveSession function (L502)
    const { taskId: t2 } = await svcBase.createTask({
      title: 'T2',
      sessionId: 's-arch-2',
      workspaceId: 'ws-1',
      cwd: '/ws',
      message: { text: 'go' },
    });
    await svcBase.endTask(t2, 'completed');

    const svcNoUnarchive2 = new SuperAgentService(
      makeContextLike({
        workspaceRegistry: { archivedSessionIds: ['s-arch-2'] },
      }),
      { home },
    );
    await expect(svcNoUnarchive2.restoreArchivedTask(t2)).rejects.toThrow(
      'workspaceRegistry cannot unarchive sessions',
    );

    // restoreArchivedTask: workspaceRegistry undefined (L500) -> succeeds directly
    const restored = await svcBase.restoreArchivedTask(t2);
    expect(restored).toEqual({ taskId: t2, sessionId: 's-arch-2' });
  });

  it('covers resolveDispatchAgent branches via notifyFailure', async () => {
    const root = await makeTempDir('branch-closure-svc-notify-');
    const home = await makeBridgeHome(root, null); // sessionId === null (L548)
    const warnings: unknown[][] = [];

    const seedSvc = new SuperAgentService(makeContextLike({}), { home });
    await seedSvc.createTask({
      title: 'T',
      sessionId: 's1',
      workspaceId: 'ws-1',
      cwd: '/ws',
      message: { text: 'go' },
    });

    // 1. state.sessionId === null (L548)
    const svcNullSession = new SuperAgentService(makeContextLike({}, warnings), { home });
    await svcNullSession.notifyFailure('s1', new Error('boom'));
    expect(String(warnings.at(-1)?.[0])).toContain('has no dispatch sessionId');

    await writeBridgeState(home, root, 'dispatch');

    // 2. resolveAgent returns null (L554)
    const svcNullResolved = new SuperAgentService(
      makeContextLike({ sessionController: { resolveAgent: async () => null } }, warnings),
      { home },
    );
    await svcNullResolved.notifyFailure('s1', new Error('boom'));
    expect(String(warnings.at(-1)?.[0])).toContain('dispatch session is unavailable');

    // 3. resolveAgent returns { error: Error } (L557)
    const svcErrResolved = new SuperAgentService(
      makeContextLike(
        { sessionController: { resolveAgent: async () => ({ error: new Error('bad-agent') }) } },
        warnings,
      ),
      { home },
    );
    await svcErrResolved.notifyFailure('s1', new Error('boom'));
    expect(String(warnings.at(-1)?.[0])).toContain('bad-agent');

    // 4. resolveAgent returns bare agent without steer (L558, L559)
    const svcNoSteer = new SuperAgentService(
      makeContextLike({ sessionController: { resolveAgent: async () => ({}) } }, warnings),
      { home },
    );
    await svcNoSteer.notifyFailure('s1', new Error('boom'));
    expect(String(warnings.at(-1)?.[0])).toContain('cannot accept messages');
  });

  it('covers resolveSession, dispatchTarget, createDispatchTarget, and deliverReport edge cases via sendReport', async () => {
    const root = await makeTempDir('branch-closure-svc-report-');
    const home = await makeBridgeHome(root, 'dispatch');

    const seedSvc = new SuperAgentService(makeContextLike({}), { home });
    await seedSvc.createTask({
      title: 'Worker',
      sessionId: 'w1',
      workspaceId: 'ws-1',
      cwd: root,
      message: { text: 'go' },
    });

    const reportInput = { kind: 'progress' as const, text: 'update' };

    // 1. sessionController missing (L592) + options.now (L776)
    const svcNoCtrl = new SuperAgentService(makeContextLike({}), {
      home,
      now: () => new Date('2026-01-01T00:00:00Z'),
    });
    const r1 = await svcNoCtrl.sendReport(reportInput, 'w1');
    expect(r1.delivered).toBe(false);
    expect(r1.reason).toContain('sessionController is unavailable');

    // 2. resolveAgent returns null (L597) and ensureDispatchSession is undefined (L644)
    const svcNullRes = new SuperAgentService(
      makeContextLike({ sessionController: { resolveAgent: async () => null } }),
      { home },
    );
    const r2 = await svcNullRes.sendReport(reportInput, 'w1');
    expect(r2.delivered).toBe(false);
    expect(r2.reason).toContain('no way to create one');

    // 3. resolveAgent returns { agent: undefined } (L604) + ensureDispatchSession returns blank id (L654, L655)
    await writeBridgeState(home, root, null);
    const svcBlankCreate = new SuperAgentService(
      makeContextLike({
        sessionController: {
          resolveAgent: async () => ({ agent: undefined as unknown as AgentLike }),
        },
      }),
      {
        home,
        ensureDispatchSession: async () => ({ sessionId: '   ' }),
      },
    );
    const r3 = await svcBlankCreate.sendReport(reportInput, 'w1');
    expect(r3.delivered).toBe(false);
    expect(r3.reason).toContain('returned no session id');

    // 4. ensureDispatchSession returns id, state.sessionId is null (L654 fallback to createdId), but resolveSession returns missing (L659)
    const svcMissingAfterCreate = new SuperAgentService(
      makeContextLike({
        sessionController: {
          resolveAgent: async () => ({ agent: undefined as unknown as AgentLike }),
        },
      }),
      {
        home,
        ensureDispatchSession: async () => ({ sessionId: 'new-disp' }),
      },
    );
    const r4 = await svcMissingAfterCreate.sendReport(reportInput, 'w1');
    expect(r4.delivered).toBe(false);
    expect(r4.reason).toContain('is unavailable after creation');

    await writeBridgeState(home, root, 'dispatch');

    // 5. resolveAgent throws sessionNotFound (L607 cond[0]) -> falls through to createDispatchTarget
    const svcThrowNotFound = new SuperAgentService(
      makeContextLike({
        sessionController: {
          resolveAgent: async () => {
            throw sessionNotFoundError('dispatch');
          },
        },
      }),
      { home },
    );
    const r5 = await svcThrowNotFound.sendReport(reportInput, 'w1');
    expect(r5.delivered).toBe(false);
    expect(r5.reason).toContain('create_failed');

    // 6. resolveAgent throws non-object error (L202 + L607 cond[1])
    const svcThrowPlain = new SuperAgentService(
      makeContextLike({
        sessionController: {
          resolveAgent: async () => {
            throw 'plain-throw';
          },
        },
      }),
      { home },
    );
    const r6 = await svcThrowPlain.sendReport(reportInput, 'w1');
    expect(r6.delivered).toBe(false);
    expect(r6.reason).toContain('plain-throw');

    // 7. resolveAgent returns bare agent without steer (L603 + L621)
    const svcNoSteer = new SuperAgentService(
      makeContextLike({
        sessionController: {
          resolveAgent: async () => ({}),
        },
      }),
      { home },
    );
    const r7 = await svcNoSteer.sendReport(reportInput, 'w1');
    expect(r7.delivered).toBe(false);
    expect(r7.reason).toContain('cannot accept messages');

    // 8. deliverReport sees workspaceRoot === null on retry (L717)
    let steerCount = 0;
    const svcDropWorkspace = new SuperAgentService(
      makeContextLike({
        sessionController: {
          resolveAgent: async () => ({
            steer: async () => {
              steerCount += 1;
              await writeBridgeState(home, null, 'dispatch');
              throw new Error('transient');
            },
          }),
        },
      }),
      { home },
    );
    const r8 = await svcDropWorkspace.sendReport(reportInput, 'w1');
    expect(steerCount).toBe(1);
    expect(r8).toMatchObject({ delivered: false, reason: 'no_workspace' });

    await writeBridgeState(home, root, 'dispatch');

    // 9. Concurrent reports: hold first resolveAgent until second report is archived, so first delivery marks both read and second sees !current (L724)
    const initialReportCount = (await seedSvc.managedTask('w1'))?.reportIds.length ?? 0;
    let deliveredBlocks = 0;
    let firstResolveCall = true;
    const svcConcurrent = new SuperAgentService(
      makeContextLike({
        sessionController: {
          resolveAgent: async () => {
            if (firstResolveCall) {
              firstResolveCall = false;
              const deadline = Date.now() + 5000;
              while (Date.now() < deadline) {
                const currentTask = await seedSvc.managedTask('w1');
                if (
                  currentTask !== undefined &&
                  currentTask.reportIds.length >= initialReportCount + 2
                ) {
                  break;
                }
                await new Promise((r) => setTimeout(r, 20));
              }
            }
            return {
              steer: async () => {
                deliveredBlocks += 1;
              },
            };
          },
        },
      }),
      { home },
    );
    const [rc1, rc2] = await Promise.all([
      svcConcurrent.sendReport({ kind: 'progress', text: 'first' }, 'w1'),
      svcConcurrent.sendReport({ kind: 'progress', text: 'second' }, 'w1'),
    ]);
    expect(rc1.delivered).toBe(true);
    expect(rc2.delivered).toBe(true);
    expect(deliveredBlocks).toBe(1);

    // 10. markReportsDelivered fails after steer -> returns delivered: true with warning (L744, L805)
    const savedLedger = await readFile(join(root, TASKS_FILE), 'utf8');
    const svcWarn = new SuperAgentService(
      makeContextLike({
        sessionController: {
          resolveAgent: async () => ({
            steer: async () => {
              // Corrupt ledger right before markReportsDelivered runs
              await writeFile(join(root, TASKS_FILE), '{corrupt', 'utf8');
            },
          }),
        },
      }),
      { home },
    );
    const rWarn = await svcWarn.sendReport({ kind: 'progress', text: 'warn-me' }, 'w1');
    expect(rWarn.delivered).toBe(true);
    expect(rWarn.warning).toContain('marking them read failed');
    // Restore ledger for cleanliness
    await writeFile(join(root, TASKS_FILE), savedLedger, 'utf8');
  });
});
