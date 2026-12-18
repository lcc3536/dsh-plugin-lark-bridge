// SA-调度会话 worker_create 单元测试：参数校验、默认预设与模型、显式模型覆盖、任务建立与错误处理。
import { ToolArgsError, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { describe, expect, it, vi } from 'vitest';

import type { LarkSuperAgentService } from '../../src/lark-super-agent/api.ts';
import { apply } from '../../src/sa-dispatch/index.ts';
import {
  buildWorkerCreateTool,
  type LlmLike,
  type SessionControllerLike,
} from '../../src/sa-dispatch/session-create.ts';
import type { Context } from '../../src/types.ts';

function signal(): AbortSignal {
  return new AbortController().signal;
}

function makeHarness(
  options: {
    taskModel?: { provider: string; model: string; reasoningEffort?: string };
    taskPreset?: string;
    availablePresets?: { id: string; broken?: string }[] | 'throw' | 'missing';
    llm?: LlmLike | 'missing';
    create?: SessionControllerLike['create'];
    rename?: SessionControllerLike['rename'];
    resolveAgent?: SessionControllerLike['resolveAgent'];
    assertDispatchable?: LarkSuperAgentService['assertDispatchable'];
    createTask?: LarkSuperAgentService['createTask'];
  } = {},
) {
  const select = vi.fn();
  const steer = vi.fn();
  const agent = {
    session: { id: 'sess-1', header: { cwd: '/workspace/general' } },
    model: { select, current: vi.fn() },
    steer,
  };
  const sessionController: SessionControllerLike = {
    create: vi.fn(
      options.create ?? (async () => ({ sessionId: 'sess-1', agentPreset: 'default' })),
    ),
    rename: vi.fn(options.rename ?? (async ({ title }) => ({ title }))),
    cancel: vi.fn(async () => undefined),
    resolveAgent: vi.fn(options.resolveAgent ?? (async () => ({ agent: agent as never }))),
  };
  const llm: LlmLike | undefined =
    options.llm === 'missing'
      ? undefined
      : (options.llm ?? { resolveCallConfig: vi.fn(async () => ({})) });
  const service = {
    taskModel: vi.fn(() => options.taskModel as never),
    taskPreset: vi.fn(() => options.taskPreset ?? ''),
    assertDispatchable: vi.fn(options.assertDispatchable ?? (async () => undefined)),
    createTask: vi.fn(options.createTask ?? (async () => ({ taskId: 'task-1' }))),
  } as unknown as LarkSuperAgentService;
  const presetsService =
    options.availablePresets === 'missing'
      ? undefined
      : {
          list: vi.fn(async () => {
            if (options.availablePresets === 'throw') throw new Error('preset registry down');
            return options.availablePresets ?? [];
          }),
        };
  const reads = {
    get: vi.fn((name: string) => (name === 'agentPresets' ? presetsService : undefined)),
  };
  const logger = { warn: vi.fn() };
  const tool = buildWorkerCreateTool({ sessionController, llm, reads, service, logger });
  const exec = {
    signal: signal(),
    agent: { session: { id: 'dispatch-1', header: { cwd: '/dispatch' } } },
  } as never;
  return { tool, exec, sessionController, llm, service, select, steer, logger, reads };
}

describe('worker_create 契约与主流程', () => {
  it('暴露精简的 7 个参数（无 cwd / task_type / agent_preset）且 title/prompt/workspace_id 必填', () => {
    const { tool } = makeHarness();
    expect(tool.name).toBe('worker_create');
    const params = tool.parameters as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(Object.keys(params.properties ?? {}).sort()).toEqual([
      'effort',
      'message_id',
      'model',
      'prompt',
      'provider',
      'title',
      'workspace_id',
    ]);
    expect(params.required?.slice().sort()).toEqual(['prompt', 'title', 'workspace_id']);
  });

  it('依次校验工作区、创建会话、重命名、建任务台账（含 rootMessageId）并投递首条提示', async () => {
    const { tool, exec, sessionController, service, steer } = makeHarness({
      rename: async ({ title }) => ({ title: `${title}（规范）` }),
    });
    const result = await tool.execute(
      {
        title: '排查日志',
        prompt: '检查最近错误',
        workspace_id: 'ws-general',
        message_id: 'om_root_1',
      },
      exec,
    );
    expect(service.assertDispatchable).toHaveBeenCalledWith('ws-general', 'om_root_1');
    expect(sessionController.create).toHaveBeenCalledWith({ workspaceId: 'ws-general' });
    expect(service.createTask).toHaveBeenCalledWith({
      title: '排查日志（规范）',
      sessionId: 'sess-1',
      workspaceId: 'ws-general',
      cwd: '/workspace/general',
      message: { text: '检查最近错误', messageId: 'om_root_1' },
      rootMessageId: 'om_root_1',
    });
    expect(steer).toHaveBeenCalledTimes(1);
    const delivered = steer.mock.calls[0]?.[0] as { source?: unknown; content?: unknown[] };
    expect(delivered.source).toEqual({ kind: 'dsh-plugin-meta-tools' });
    expect(result).toEqual({
      workerId: 'task-1',
      sessionId: 'sess-1',
      workspaceId: 'ws-general',
      agentPreset: 'default',
      title: '排查日志（规范）',
      prompted: true,
    });
    expect(tool.output.render({}, result)).toEqual([
      { type: 'text', text: 'created worker task-1 (session sess-1, prompted)' },
    ]);
  });

  it('缺少或空白必填参数时抛 ToolArgsError 且不创建会话', async () => {
    const { tool, exec, sessionController } = makeHarness();
    await expect(
      tool.execute({ title: '  ', prompt: 'hi', workspace_id: 'ws-1' }, exec),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      tool.execute({ title: 't', prompt: '   ', workspace_id: 'ws-1' }, exec),
    ).rejects.toThrow(ToolArgsError);
    await expect(
      tool.execute({ title: 't', prompt: 'hi', workspace_id: '  ' }, exec),
    ).rejects.toThrow(ToolArgsError);
    expect(sessionController.create).not.toHaveBeenCalled();
  });

  it('工作区不可派发时报错且不创建会话', async () => {
    const { tool, exec, sessionController } = makeHarness({
      assertDispatchable: async () => {
        throw new Error('workspace not registered');
      },
    });
    await expect(
      tool.execute({ title: 't', prompt: 'p', workspace_id: 'ws-bad' }, exec),
    ).rejects.toThrow('workspace not registered');
    expect(sessionController.create).not.toHaveBeenCalled();
  });

  it('创建、重命名、建任务与首条提示各阶段失败时抛出清晰错误', async () => {
    const createFail = makeHarness({
      create: async () => {
        throw new Error('boom-create');
      },
    });
    await expect(
      createFail.tool.execute({ title: 't', prompt: 'p', workspace_id: 'ws-1' }, createFail.exec),
    ).rejects.toThrow('Could not create worker session: boom-create');

    const renameFail = makeHarness({
      rename: async () => {
        throw new Error('boom-rename');
      },
    });
    await expect(
      renameFail.tool.execute({ title: 't', prompt: 'p', workspace_id: 'ws-1' }, renameFail.exec),
    ).rejects.toThrow("The session 'sess-1' was created, but its title failed: boom-rename");

    const taskFail = makeHarness({
      createTask: async () => {
        throw new Error('boom-task');
      },
    });
    await expect(
      taskFail.tool.execute({ title: 't', prompt: 'p', workspace_id: 'ws-1' }, taskFail.exec),
    ).rejects.toThrow("The session 'sess-1' was created, but its worker record failed: boom-task");

    const promptFail = makeHarness({
      resolveAgent: async () => ({ error: new Error('agent-dead') }),
    });
    await expect(
      promptFail.tool.execute({ title: 't', prompt: 'p', workspace_id: 'ws-1' }, promptFail.exec),
    ).rejects.toThrow(
      "The worker 'task-1' (session 'sess-1') was created, but its first prompt failed: agent-dead",
    );
  });
});

describe('worker_create 的默认预设与模型覆盖', () => {
  it('命中已配置且健康的任务预设时透传 agentPreset；预设损坏或不可用时回退并记警告', async () => {
    const ok = makeHarness({
      taskPreset: 'coder',
      availablePresets: [{ id: 'coder' }],
    });
    await ok.tool.execute({ title: 't', prompt: 'p', workspace_id: 'ws-1' }, ok.exec);
    expect(ok.sessionController.create).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      agentPreset: 'coder',
    });

    const broken = makeHarness({
      taskPreset: 'coder',
      availablePresets: [{ id: 'coder', broken: 'bad' }],
    });
    await broken.tool.execute({ title: 't', prompt: 'p', workspace_id: 'ws-1' }, broken.exec);
    expect(broken.sessionController.create).toHaveBeenCalledWith({ workspaceId: 'ws-1' });
    expect(broken.logger.warn).toHaveBeenCalled();

    const thrown = makeHarness({ taskPreset: 'coder', availablePresets: 'throw' });
    await thrown.tool.execute({ title: 't', prompt: 'p', workspace_id: 'ws-1' }, thrown.exec);
    expect(thrown.sessionController.create).toHaveBeenCalledWith({ workspaceId: 'ws-1' });

    const missing = makeHarness({ taskPreset: 'coder', availablePresets: 'missing' });
    await missing.tool.execute({ title: 't', prompt: 'p', workspace_id: 'ws-1' }, missing.exec);
    expect(missing.logger.warn).not.toHaveBeenCalled();
  });

  it('显式 provider/model/effort 优先于默认配置；不成对或校验失败直接报错', async () => {
    const h = makeHarness({ taskModel: { provider: 'default-p', model: 'default-m' } });
    await h.tool.execute(
      {
        title: 't',
        prompt: 'p',
        workspace_id: 'ws-1',
        provider: 'anthropic',
        model: 'claude',
        effort: 'high',
      },
      h.exec,
    );
    expect(h.select).toHaveBeenCalledWith({
      provider: 'anthropic',
      model: 'claude',
      reasoningEffort: 'high',
    });

    await expect(
      h.tool.execute(
        { title: 't', prompt: 'p', workspace_id: 'ws-1', provider: 'anthropic' },
        h.exec,
      ),
    ).rejects.toThrow(ToolArgsError);

    const invalidLlm = makeHarness({
      llm: {
        resolveCallConfig: vi.fn(async () => {
          throw new Error('unknown model');
        }),
      },
    });
    await expect(
      invalidLlm.tool.execute(
        { title: 't', prompt: 'p', workspace_id: 'ws-1', provider: 'p', model: 'm' },
        invalidLlm.exec,
      ),
    ).rejects.toThrow('Invalid model selection: unknown model');
  });

  it('默认配置模型校验失败或缺少 llm 服务时回退宿主默认并记警告；显式模型缺少 llm 报错', async () => {
    const badDefault = makeHarness({
      taskModel: { provider: 'p', model: 'm' },
      llm: {
        resolveCallConfig: vi.fn(async () => {
          throw new Error('expired key');
        }),
      },
    });
    await badDefault.tool.execute(
      { title: 't', prompt: 'p', workspace_id: 'ws-1' },
      badDefault.exec,
    );
    expect(badDefault.select).not.toHaveBeenCalled();
    expect(badDefault.logger.warn).toHaveBeenCalled();

    const noLlm = makeHarness({ taskModel: { provider: 'p', model: 'm' }, llm: 'missing' });
    await noLlm.tool.execute({ title: 't', prompt: 'p', workspace_id: 'ws-1' }, noLlm.exec);
    expect(noLlm.logger.warn).toHaveBeenCalled();

    await expect(
      noLlm.tool.execute(
        { title: 't', prompt: 'p', workspace_id: 'ws-1', provider: 'p', model: 'm' },
        noLlm.exec,
      ),
    ).rejects.toThrow('Model selection is unavailable');
  });

  it('模型写入失败时报告会话已创建且不建立任务', async () => {
    const h = makeHarness({
      taskModel: { provider: 'p', model: 'm' },
      resolveAgent: async () => ({
        agent: {
          session: { id: 'sess-1', header: { cwd: '/w' } },
          model: {
            select: () => {
              throw new Error('select-failed');
            },
          },
          steer: vi.fn(),
        } as never,
      }),
    });
    await expect(
      h.tool.execute({ title: 't', prompt: 'p', workspace_id: 'ws-1' }, h.exec),
    ).rejects.toThrow(
      "The session 'sess-1' was created, but its model selection failed: select-failed",
    );
    expect(h.service.createTask).not.toHaveBeenCalled();
  });
});

describe('sa-dispatch 子行注册会话控制工具', () => {
  it('存在 sessionController 时注册 4 个会话控制工具，重复注册失败记警告不影响其余工具', () => {
    const registered: ToolDefinition[] = [];
    const warn = vi.fn();
    let failFirst = true;
    const services = new Map<string, unknown>([
      [
        'sessionController',
        { create: vi.fn(), rename: vi.fn(), cancel: vi.fn(), resolveAgent: vi.fn() },
      ],
    ]);
    const ctx = {
      larkSuperAgent: {} as LarkSuperAgentService,
      systemPrompt: { section: vi.fn() },
      tools: {
        register: vi.fn((def: ToolDefinition) => {
          if (def.name === 'worker_create' && failFirst) {
            failFirst = false;
            throw new Error('duplicate');
          }
          registered.push(def);
        }),
      },
      logger: { warn },
      get: (name: string) => services.get(name),
      inject: (_deps: string[], fn: (c: unknown) => void) => fn(ctx),
    };
    apply(ctx as unknown as Context);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('worker_create'), expect.any(Error));
    expect(registered.map((t) => t.name).sort()).toEqual([
      'model_list',
      'model_set',
      'worker_end',
      'worker_send',
      'worker_stop',
      'worker_update',
    ]);
  });
});
