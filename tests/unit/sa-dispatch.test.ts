// SA-调度会话子行全量单元测试：7 个控制面工具（worker_* / model_*）与全中文极简正交提示词。
import { ToolArgsError, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { describe, expect, it, vi } from 'vitest';

import type { LarkSuperAgentService, Task } from '../../src/lark-super-agent/api.ts';
import { apply, inject, name } from '../../src/sa-dispatch/index.ts';
import { SA_DISPATCH_PROMPT } from '../../src/sa-dispatch/prompt.ts';
import type { Context } from '../../src/types.ts';

function activeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    title: '重构调度',
    status: 'in_progress',
    sessionId: 'sess-worker-1',
    workspaceId: 'ws-general',
    cwd: '/workspace/general',
    reportIds: [],
    deliveredReportIds: [],
    messages: [],
    createdAt: '2026-12-10T00:00:00Z',
    updatedAt: '2026-12-10T00:00:00Z',
    ...overrides,
  };
}

function mount(
  options: {
    withSessionController?: boolean;
    tasks?: Task[];
    archiveSession?: ReturnType<typeof vi.fn>;
    cancel?: ReturnType<typeof vi.fn>;
    steer?: ReturnType<typeof vi.fn>;
    modelSelect?: ReturnType<typeof vi.fn>;
    modelCurrent?: () => unknown;
    llm?: unknown;
    resolveAgentError?: Error;
  } = {},
) {
  const sections: { name: string; order: number; text: string }[] = [];
  const tools: ToolDefinition[] = [];
  const steer = options.steer ?? vi.fn();
  const modelSelect = options.modelSelect ?? vi.fn();
  const modelCurrent = options.modelCurrent ?? (() => ({ provider: 'old-p', model: 'old-m' }));
  const cancel = options.cancel ?? vi.fn(async () => undefined);
  const archiveSession = options.archiveSession ?? vi.fn(async () => undefined);

  const service = {
    taskModel: vi.fn(() => undefined),
    taskPreset: vi.fn(() => ''),
    assertDispatchable: vi.fn(async () => undefined),
    createTask: vi.fn(async () => ({ taskId: 'task-new' })),
    updateTask: vi.fn(async (input: { taskId: string; status?: Task['status'] }) => ({
      taskId: input.taskId,
      status: input.status ?? 'in_progress',
    })),
    endTask: vi.fn(async (taskId: string) => ({ taskId })),
    taskLogContext: vi.fn(async () => ({
      root: '/dispatch',
      tasks: options.tasks ?? [activeTask()],
    })),
  } as unknown as LarkSuperAgentService;

  const sessionController = {
    create: vi.fn(async () => ({ sessionId: 'sess-new' })),
    rename: vi.fn(async ({ title }: { title: string }) => ({ title })),
    cancel,
    resolveAgent: vi.fn(async (sessionId: string) =>
      options.resolveAgentError !== undefined
        ? { error: options.resolveAgentError }
        : {
            agent: {
              session: { id: sessionId, header: { cwd: '/workspace/general' } },
              model: { select: modelSelect, current: modelCurrent },
              steer,
            },
          },
    ),
  };

  const defaultLlm = {
    listProviders: () => [{ id: 'anthropic' }, { id: 'deepseek' }],
    listModels: vi.fn(async (providerId: string) =>
      providerId === 'anthropic' ? [{ id: 'claude-4' }] : [{ id: 'deepseek-r1' }],
    ),
    resolveModelInfo: vi.fn(async (_p: string, m: string) => ({
      reasoning: { efforts: m === 'claude-4' ? [{ id: 'high' }, { id: 'low' }] : [] },
    })),
    resolveCallConfig: vi.fn(async () => ({})),
  };

  const services = new Map<string, unknown>([
    ['workspaceRegistry', { archiveSession }],
    ['llm', options.llm === undefined ? defaultLlm : options.llm],
  ]);
  if (options.withSessionController !== false) {
    services.set('sessionController', sessionController);
  }

  const ctx = {
    larkSuperAgent: service,
    systemPrompt: {
      section: vi.fn((s: { name: string; order: number; text: string }) => sections.push(s)),
    },
    tools: {
      register: vi.fn((t: ToolDefinition) => tools.push(t)),
    },
    logger: { warn: vi.fn() },
    get: (serviceName: string) => services.get(serviceName),
    inject: (deps: readonly string[], fn: (c: unknown) => void) => {
      if (deps.includes('sessionController') && !services.has('sessionController')) return;
      fn(ctx);
    },
  };

  apply(ctx as unknown as Context);
  const exec = {
    signal: new AbortController().signal,
    agent: { session: { id: 'sess-dispatch', header: { cwd: '/dispatch' } } },
  } as never;
  return {
    sections,
    tools,
    service,
    sessionController,
    steer,
    modelSelect,
    cancel,
    archiveSession,
    warn: ctx.logger.warn,
    exec,
  };
}

function tool(tools: ToolDefinition[], toolName: string): ToolDefinition {
  const found = tools.find((t) => t.name === toolName);
  if (found === undefined) throw new Error(`missing tool ${toolName}`);
  return found;
}

describe('sa-dispatch 子行注册', () => {
  it('无 sessionController 时注册提示词与 3 个基础工具', () => {
    expect(name).toBe('sa-dispatch');
    expect(inject).toEqual(['larkSuperAgent', 'systemPrompt', 'tools']);
    const host = mount({ withSessionController: false });
    expect(host.sections).toHaveLength(1);
    expect(host.sections[0]).toMatchObject({ name: 'sa-dispatch:instructions', order: 700 });
    expect(host.tools.map((t) => t.name).sort()).toEqual([
      'model_list',
      'worker_end',
      'worker_update',
    ]);
  });

  it('有 sessionController 时注册完整 7 个正交控制面工具', () => {
    const host = mount({ withSessionController: true });
    expect(host.tools.map((t) => t.name).sort()).toEqual([
      'model_list',
      'model_set',
      'worker_create',
      'worker_end',
      'worker_send',
      'worker_stop',
      'worker_update',
    ]);
  });
});

describe('worker_update', () => {
  it('支持更新 status、title 与扁平 note，并拒绝空参数', async () => {
    const host = mount();
    const def = tool(host.tools, 'worker_update');
    const res = await def.execute(
      { worker_id: 'task-1', status: 'waiting_user', title: '新标题', note: '等测试通过后发布' },
      host.exec,
    );
    expect(host.service.updateTask).toHaveBeenCalledWith({
      taskId: 'task-1',
      status: 'waiting_user',
      title: '新标题',
      addMessage: { text: '等测试通过后发布' },
    });
    expect(res).toEqual({ workerId: 'task-1', status: 'waiting_user' });
    expect(def.output.render({}, res)).toEqual([
      { type: 'text', text: '{"workerId":"task-1","status":"waiting_user"}' },
    ]);

    await expect(def.execute({ worker_id: '   ', status: 'failed' }, host.exec)).rejects.toThrow(
      ToolArgsError,
    );
    await expect(def.execute({ worker_id: 'task-1' }, host.exec)).rejects.toThrow(ToolArgsError);
    await expect(def.execute({ worker_id: 'task-1', title: '  ' }, host.exec)).rejects.toThrow(
      ToolArgsError,
    );
    await expect(def.execute({ worker_id: 'task-1', note: '  ' }, host.exec)).rejects.toThrow(
      ToolArgsError,
    );
  });
});

describe('worker_end', () => {
  it('结束任务并自动归档停止对应会话；归档异常时降级返回 warning', async () => {
    const host = mount();
    const def = tool(host.tools, 'worker_end');
    const res = await def.execute({ worker_id: 'task-1', reason: 'completed' }, host.exec);
    expect(host.service.endTask).toHaveBeenCalledWith('task-1', 'completed');
    expect(host.archiveSession).toHaveBeenCalledWith('sess-worker-1', { stopActivity: true });
    expect(res).toEqual({ workerId: 'task-1', sessionId: 'sess-worker-1', archived: true });

    const warnHost = mount({
      archiveSession: vi.fn(async () => {
        throw new Error('already archived');
      }),
    });
    const warnRes = await tool(warnHost.tools, 'worker_end').execute(
      { worker_id: 'task-1', reason: 'cancelled' },
      warnHost.exec,
    );
    expect(warnRes).toMatchObject({
      workerId: 'task-1',
      sessionId: 'sess-worker-1',
      archived: false,
      warning: expect.stringContaining('already archived'),
    });

    await expect(def.execute({ worker_id: '  ', reason: 'completed' }, host.exec)).rejects.toThrow(
      ToolArgsError,
    );
  });
});

describe('worker_send', () => {
  it('一步完成台账落库与投递，校验空参数、缺失 worker 与投递异常', async () => {
    const host = mount();
    const def = tool(host.tools, 'worker_send');
    const messageIdDesc = (
      def.parameters as {
        properties?: { message_id?: { description?: string } };
      }
    ).properties?.message_id?.description;
    expect(messageIdDesc).toContain('跨话题');
    expect(messageIdDesc).toContain('省略');
    const res = await def.execute(
      { worker_id: 'task-1', text: '继续补充单测', message_id: 'om_2' },
      host.exec,
    );
    expect(host.service.updateTask).toHaveBeenCalledWith({
      taskId: 'task-1',
      status: 'in_progress',
      addMessage: { text: '继续补充单测', messageId: 'om_2' },
    });
    expect(host.steer).toHaveBeenCalledTimes(1);
    expect(res).toEqual({
      workerId: 'task-1',
      sessionId: 'sess-worker-1',
      title: '重构调度',
      workspaceId: 'ws-general',
      delivered: true,
    });

    await expect(def.execute({ worker_id: '', text: 'hi' }, host.exec)).rejects.toThrow(
      ToolArgsError,
    );
    await expect(def.execute({ worker_id: 'task-1', text: '  ' }, host.exec)).rejects.toThrow(
      ToolArgsError,
    );
    await expect(def.execute({ worker_id: 'task-404', text: 'hi' }, host.exec)).rejects.toThrow(
      'worker task-404 not found',
    );

    const resolveFail = mount({ resolveAgentError: new Error('no-agent') });
    await expect(
      tool(resolveFail.tools, 'worker_send').execute(
        { worker_id: 'task-1', text: 'hi' },
        resolveFail.exec,
      ),
    ).rejects.toThrow('no-agent');

    const steerFail = mount({
      steer: vi.fn(() => {
        throw new Error('inbox-closed');
      }),
    });
    await expect(
      tool(steerFail.tools, 'worker_send').execute(
        { worker_id: 'task-1', text: 'hi' },
        steerFail.exec,
      ),
    ).rejects.toThrow('inbox-closed');
  });

  it('steer 后若 Worker 竞态切回 idle 且消息滞留 nextStep，通过 settleSteering 改投 followup 并记告警', async () => {
    const nextStep: { id: string }[] = [];
    const remove = vi.fn((id: string) => {
      const idx = nextStep.findIndex((item) => item.id === id);
      if (idx >= 0) nextStep.splice(idx, 1);
      return idx >= 0;
    });
    const followup = vi.fn();
    const steer = vi.fn((msg: { id: string }) => {
      nextStep.push(msg);
    });
    const agent = {
      status: 'idle',
      session: { id: 'sess-worker-1', header: { cwd: '/workspace/general' } },
      model: { select: vi.fn(), current: () => ({ provider: 'old-p', model: 'old-m' }) },
      inbox: { nextStep, remove },
      steer,
      followup,
    };
    const host = mount();
    host.sessionController.resolveAgent.mockResolvedValue({ agent });

    const res = await tool(host.tools, 'worker_send').execute(
      { worker_id: 'task-1', text: '补跑单测' },
      host.exec,
    );
    expect(res).toMatchObject({ workerId: 'task-1', delivered: true });
    expect(steer).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(followup).toHaveBeenCalledTimes(1);
    expect(host.warn).toHaveBeenCalledWith(expect.stringContaining('sa-dispatch:'));

    // Worker 保持 running 时不触发 remove / followup
    remove.mockClear();
    followup.mockClear();
    agent.status = 'running';
    await tool(host.tools, 'worker_send').execute(
      { worker_id: 'task-1', text: '继续执行' },
      host.exec,
    );
    expect(remove).not.toHaveBeenCalled();
    expect(followup).not.toHaveBeenCalled();
  });
});

describe('worker_stop', () => {
  it('紧急取消活跃 Worker 当前轮次，并处理缺失 worker 与取消失败', async () => {
    const host = mount();
    const def = tool(host.tools, 'worker_stop');
    const res = await def.execute({ worker_id: 'task-1' }, host.exec);
    expect(host.cancel).toHaveBeenCalledWith({ sessionId: 'sess-worker-1' });
    expect(res).toEqual({ workerId: 'task-1', sessionId: 'sess-worker-1', accepted: true });

    await expect(def.execute({ worker_id: '  ' }, host.exec)).rejects.toThrow(ToolArgsError);
    await expect(def.execute({ worker_id: 'task-404' }, host.exec)).rejects.toThrow(
      'worker task-404 not found',
    );

    const failHost = mount({
      cancel: vi.fn(async () => {
        throw new Error('not running');
      }),
    });
    await expect(
      tool(failHost.tools, 'worker_stop').execute({ worker_id: 'task-1' }, failHost.exec),
    ).rejects.toThrow('not running');
  });
});

describe('model_list 与 model_set', () => {
  it('model_list 列出所有 provider、模型与推理等级，并将异常路由收集到 skipped', async () => {
    const host = mount();
    const def = tool(host.tools, 'model_list');
    const res = await def.execute({}, host.exec);
    expect(res).toEqual({
      providers: [
        { provider: 'anthropic', models: [{ model: 'claude-4', efforts: ['high', 'low'] }] },
        { provider: 'deepseek', models: [{ model: 'deepseek-r1', efforts: [] }] },
      ],
      skipped: [],
    });

    const partialHost = mount({
      llm: {
        listProviders: () => [{ id: 'broken-p' }, { id: 'ok-p' }],
        listModels: vi.fn(async (p: string) => {
          if (p === 'broken-p') throw new Error('auth failed');
          return [{ id: 'bad-m' }, { id: 'good-m' }];
        }),
        resolveModelInfo: vi.fn(async (_p: string, m: string) => {
          if (m === 'bad-m') throw new Error('unsupported');
          return { reasoning: { efforts: [{ id: 'medium' }] } };
        }),
      },
    });
    const partialRes = await tool(partialHost.tools, 'model_list').execute({}, partialHost.exec);
    expect(partialRes).toEqual({
      providers: [{ provider: 'ok-p', models: [{ model: 'good-m', efforts: ['medium'] }] }],
      skipped: [
        { provider: 'broken-p', error: 'auth failed' },
        { provider: 'ok-p', model: 'bad-m', error: 'unsupported' },
      ],
    });

    const noLlm = mount({ llm: null });
    await expect(tool(noLlm.tools, 'model_list').execute({}, noLlm.exec)).rejects.toThrow(
      'Model catalog is unavailable',
    );
  });

  it('model_set 支持切换指定 Worker 与 dispatch 自身模型，并校验参数与路由', async () => {
    const host = mount();
    const def = tool(host.tools, 'model_set');

    const selfRes = await def.execute(
      { provider: 'anthropic', model: 'claude-4', effort: 'high' },
      host.exec,
    );
    expect(selfRes).toEqual({
      sessionId: 'sess-dispatch',
      provider: 'anthropic',
      model: 'claude-4',
      effort: 'high',
      previous: { provider: 'old-p', model: 'old-m' },
    });
    expect(def.output.render({}, selfRes)).toEqual([
      { type: 'text', text: 'dispatch (sess-dispatch) now uses anthropic/claude-4 (high)' },
    ]);

    const workerRes = await def.execute(
      { provider: 'deepseek', model: 'deepseek-r1', worker_id: 'task-1' },
      host.exec,
    );
    expect(workerRes).toEqual({
      workerId: 'task-1',
      sessionId: 'sess-worker-1',
      provider: 'deepseek',
      model: 'deepseek-r1',
      previous: { provider: 'old-p', model: 'old-m' },
    });
    expect(def.output.render({}, workerRes)).toEqual([
      { type: 'text', text: 'worker task-1 now uses deepseek/deepseek-r1' },
    ]);

    await expect(def.execute({ provider: '', model: 'm' }, host.exec)).rejects.toThrow(
      ToolArgsError,
    );
    await expect(
      def.execute({ provider: 'p', model: 'm', worker_id: 'task-404' }, host.exec),
    ).rejects.toThrow('worker task-404 not found');

    const badRoute = mount({
      llm: {
        resolveCallConfig: vi.fn(async () => {
          throw new Error('no such route');
        }),
      },
    });
    await expect(
      tool(badRoute.tools, 'model_set').execute({ provider: 'p', model: 'm' }, badRoute.exec),
    ).rejects.toThrow('Invalid model selection: no such route');

    const noLlm = mount({ llm: null });
    await expect(
      tool(noLlm.tools, 'model_set').execute({ provider: 'p', model: 'm' }, noLlm.exec),
    ).rejects.toThrow('Model selection is unavailable');
  });

  it('省略 worker_id 且 exec.agent 自带 model 时直接操作 exec.agent，不重入 sessionController.resolveAgent', async () => {
    const resolveAgent = vi.fn(async () => {
      throw new Error('must not re-enter resolveAgent for self session');
    });
    const selfSelect = vi.fn();
    const selfCurrent = vi.fn(() => ({ provider: 'mock', model: 'mock-model' }));
    const host = mount();
    host.sessionController.resolveAgent = resolveAgent;
    const selfExec = {
      ...host.exec,
      agent: {
        session: { id: 'sess-dispatch' },
        model: { current: selfCurrent, select: selfSelect },
      },
    } as never;

    const res = await tool(host.tools, 'model_set').execute(
      { provider: 'mock', model: 'mock-model-alt' },
      selfExec,
    );
    expect(resolveAgent).not.toHaveBeenCalled();
    expect(selfSelect).toHaveBeenCalledWith({ provider: 'mock', model: 'mock-model-alt' });
    expect(res).toEqual({
      sessionId: 'sess-dispatch',
      provider: 'mock',
      model: 'mock-model-alt',
      previous: { provider: 'mock', model: 'mock-model' },
    });
  });
});

describe('SA_DISPATCH_PROMPT 全中文极简正交提示词', () => {
  it('统一采用 dispatch / worker 术语并完整声明 10 工具与 P2P 话题直通规则', () => {
    expect(SA_DISPATCH_PROMPT).toContain('dispatch（调度控制面）');
    expect(SA_DISPATCH_PROMPT).toContain('worker（执行工作面）');
    for (const toolName of [
      'lark_notify',
      'read',
      'read_image',
      'worker_create',
      'worker_send',
      'worker_update',
      'worker_stop',
      'worker_end',
      'model_list',
      'model_set',
    ]) {
      expect(SA_DISPATCH_PROMPT).toContain(toolName);
    }
    expect(SA_DISPATCH_PROMPT).toContain('1 Worker = 1 Thread');
    expect(SA_DISPATCH_PROMPT).toContain('全量消息经由你处理');
    expect(SA_DISPATCH_PROMPT).toContain('严禁 worker_create 开启新 Worker');
    expect(SA_DISPATCH_PROMPT).toContain('workspaces.json');
    expect(SA_DISPATCH_PROMPT).toContain('reply_in_thread: true');
    expect(SA_DISPATCH_PROMPT).toContain('只有用户决定 Worker 何时结束');
    // 确认已彻底清除废弃工具术语
    for (const removed of [
      'session_create',
      'session_pin',
      'session_archive',
      'session_manage',
      'session_unmanage',
      'session_restore',
      'workspace_note_set',
      'list_presets',
    ]) {
      expect(SA_DISPATCH_PROMPT).not.toMatch(new RegExp(`\\b${removed}\\b`));
    }
  });
});
