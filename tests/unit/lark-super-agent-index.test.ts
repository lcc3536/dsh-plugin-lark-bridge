// 全局行测试：共享服务归属当前 fiber，被管理会话能力随行注册与注销。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { apply, Config, inject } from '../../src/lark-super-agent/index.ts';
import { ASK_TOOL } from '../../src/lark-super-agent/managed/ask-guard.ts';
import { SEND_REPORT_DESCRIPTION } from '../../src/lark-super-agent/managed/report-tool.ts';
import {
  TASK_RULES_SOURCE_KIND,
  TASK_RULES_TEXT,
} from '../../src/lark-super-agent/managed/task-rules.ts';
import { SuperAgentService } from '../../src/lark-super-agent/service.ts';
import type { Context } from '../../src/types.ts';
import { makeCtx } from '../helpers/index.ts';

type RowCtx = ReturnType<typeof makeCtx>;

/** 一条生成的决策。 */
interface Decision {
  kind: string;
  messages?: unknown[];
}

// 行启用时会取一次节假日数据：隔离状态目录并让网络直接失败，避免写入真实目录。
beforeEach(() => {
  process.env['DSH_HOME'] = mkdtempSync(join(tmpdir(), 'rdt-053-dsh-'));
});

afterEach(() => {
  const home = process.env['DSH_HOME'];
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
  delete process.env['DSH_HOME'];
});

/** 写入桥接状态。 */
function writeBridgeState(state: {
  workspaceRoot?: string | null;
  sessionId?: string | null;
}): void {
  const home = process.env['DSH_HOME'] ?? '';
  mkdirSync(join(home, 'lark-bridge'), { recursive: true });
  writeFileSync(join(home, 'lark-bridge', 'state.json'), JSON.stringify(state), 'utf8');
}

/** 在任务台账中为一个会话写入被管理任务。 */
function writeManagedTask(workspaceRoot: string, sessionId: string, taskId: string): void {
  const at = '2026-01-01T00:00:00+08:00';
  writeFileSync(
    join(workspaceRoot, 'message-task-status.json'),
    JSON.stringify({
      version: 2,
      tasks: [
        {
          id: taskId,
          title: '被管理的会话',
          status: 'in_progress',
          sessionId,
          workspaceId: 'workspace-a',
          cwd: '/project',
          reportIds: [],
          messages: [{ text: 'start', time: at }],
          createdAt: at,
          updatedAt: at,
        },
      ],
    }),
    'utf8',
  );
}

/** 在公共 ctx 模拟上补充 provide 与 inject，并记录两者的调用。 */
function makeRowCtx(services: Record<string, unknown> = {}) {
  const base = makeCtx({ services });
  const provided: Array<[string, unknown]> = [];
  const injected: string[][] = [];
  const ctx = Object.assign(base, {
    provide(name: string, value: unknown) {
      provided.push([name, value]);
      return () => undefined;
    },
    inject(deps: string[], callback: (scoped: unknown) => void) {
      injected.push([...deps]);
      if (deps.every((dep) => base.get(dep) !== undefined)) callback(ctx);
      return () => true;
    },
  });
  return { ctx: ctx as unknown as Context, base, provided, injected };
}

/** 启动一行并返回它的服务实例。 */
function startRow(
  options: { services?: Record<string, unknown>; config?: unknown } = {},
): { base: RowCtx; service: SuperAgentService } & ReturnType<typeof makeRowCtx> {
  const row = makeRowCtx(options.services ?? {});
  apply(row.ctx, options.config);
  const service = row.provided[0]?.[1] as SuperAgentService;
  return { ...row, service };
}

/** 按注册顺序串起 agent/pre-step 监听，末端返回给定决策。 */
async function runPreStep(
  base: RowCtx,
  payload: unknown,
  decide: () => Promise<Decision>,
): Promise<Decision> {
  const listeners = base._onCallbacks.get('agent/pre-step') ?? [];
  let next: () => Promise<Decision> = decide;
  for (const listener of [...listeners].reverse()) {
    const after = next;
    next = async () => (await listener(payload, after)) as Decision;
  }
  return next();
}

/** 构造一条带来源的文本消息。 */
function sourcedMessage(kind: string, text = 'hello') {
  return {
    id: `msg-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind },
  };
}

const enterWith = (messages: unknown[]) => async () => ({ kind: 'enter', messages });

describe('lark-super-agent 全局行', () => {
  it('声明 tools 依赖，宿主据此允许读取工具注册表', () => {
    expect(inject).toContain('tools');
  });

  it('提供 larkSuperAgent 服务', () => {
    const { provided, service } = startRow();
    expect(provided).toHaveLength(1);
    expect(provided[0]?.[0]).toBe('larkSuperAgent');
    expect(service).toBeInstanceOf(SuperAgentService);
  });

  it('旧在场配置键与旧 taskPreset 键被忽略', () => {
    const { service } = startRow({
      config: {
        guiInputSetsLocal: false,
        larkInputSetsRemote: false,
        presenceAlarms: [{ id: 'a', time: '09:00', action: 'remote' }],
        taskPreset: 'legacy-preset',
        commonTaskProvider: 'deepseek',
        commonTaskModel: 'deepseek-chat',
      },
    });
    expect(service.taskModel('common')).toEqual({
      provider: 'deepseek',
      model: 'deepseek-chat',
    });
    expect(service.taskPreset()).toBe('');
    expect(service.taskPreset('common')).toBe('');
    expect(service.taskPreset('complex')).toBe('');
  });

  it('pre-step 把调度会话转来的消息包进 dispatch_session_message', async () => {
    const { base } = startRow();
    const dispatched = sourcedMessage('dsh-plugin-meta-tools', 'run the tests');
    const result = await runPreStep(
      base,
      { agent: { session: { id: 'worker' } } },
      enterWith([dispatched]),
    );
    const first = result.messages?.[0] as { content: { text: string }[] } | undefined;
    expect(first?.content.map((block) => block.text).join('')).toBe(
      '<dispatch_session_message>\nrun the tests\n</dispatch_session_message>',
    );
  });

  it('taskModel 与 taskPreset 读取行配置的实时值，支持按任务类型与默认任务类型读取', () => {
    const { service } = startRow({
      config: {
        commonTaskProvider: 'deepseek',
        commonTaskModel: 'deepseek-chat',
        commonTaskEffort: 'low',
        commonTaskPreset: 'common-session',
        complexTaskProvider: 'anthropic',
        complexTaskModel: 'claude-opus',
        complexTaskEffort: 'high',
        complexTaskPreset: 'complex-session',
        defaultTaskType: 'complex',
      },
    });
    expect(service.taskModel()).toEqual({
      provider: 'anthropic',
      model: 'claude-opus',
      reasoningEffort: 'high',
    });
    expect(service.taskModel('common')).toEqual({
      provider: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: 'low',
    });
    expect(service.taskModel('complex')).toEqual({
      provider: 'anthropic',
      model: 'claude-opus',
      reasoningEffort: 'high',
    });
    expect(service.taskPreset()).toBe('complex-session');
    expect(service.taskPreset('common')).toBe('common-session');
    expect(service.taskPreset('complex')).toBe('complex-session');
  });

  it('未配置模型与预设时 taskModel 为空、taskPreset 为空串', () => {
    const { service } = startRow();
    expect(service.taskModel()).toBeUndefined();
    expect(service.taskPreset()).toBe('');
    expect(service.taskPreset('common')).toBe('');
    expect(service.taskPreset('complex')).toBe('');
  });

  it('send_report 对除调度会话外的会话可见', async () => {
    writeBridgeState({ workspaceRoot: null, sessionId: 'dispatch' });
    const { base } = startRow();
    const visibleFor = (sessionId?: string) =>
      base._toolWhen(
        'send_report',
        sessionId === undefined ? {} : { agent: { session: { id: sessionId } } },
      );
    await expect(visibleFor('worker')).resolves.toBe(true);
    await expect(visibleFor('dispatch')).resolves.toBe(false);
    await expect(visibleFor('')).resolves.toBe(false);
    await expect(visibleFor()).resolves.toBe(false);
  });

  it('没有调度会话时 send_report 对所有会话可见', async () => {
    const { base } = startRow();
    await expect(
      base._toolWhen('send_report', { agent: { session: { id: 'dispatch' } } }),
    ).resolves.toBe(true);
  });

  it('send_report 描述规定上报送达后正文只作简短收尾', () => {
    expect(SEND_REPORT_DESCRIPTION).toContain('Call it only when you are asked to report');
    expect(SEND_REPORT_DESCRIPTION).toContain('relays it to the user');
    expect(SEND_REPORT_DESCRIPTION).toContain('a second copy of it');
    expect(SEND_REPORT_DESCRIPTION).toContain('at most one short closing line');
    expect(SEND_REPORT_DESCRIPTION).toContain('An empty body is fine');
    expect(SEND_REPORT_DESCRIPTION).toContain('belong in the report alone');
    expect(SEND_REPORT_DESCRIPTION).toContain('When a report was not delivered');
    expect(SEND_REPORT_DESCRIPTION).not.toContain('never in both');
    expect(SEND_REPORT_DESCRIPTION).not.toMatch(/card/i);
  });

  it('临时指令与 send_report 描述同口径要求正文收尾', () => {
    expect(TASK_RULES_TEXT).toContain('Put everything for the user in the report');
    expect(TASK_RULES_TEXT).toContain('at most one short closing line, or stays empty');
    expect(TASK_RULES_TEXT).not.toContain('Keep the response body minimal');
    expect(TASK_RULES_TEXT).not.toMatch(/card/i);
  });

  it('归档被管理会话时通知调度会话', () => {
    const { base, service } = startRow();
    const notify = vi.spyOn(service, 'notifyArchived').mockResolvedValue(undefined);
    base._emit('workspace/session-archived', { sessionId: 'worker' });
    expect(notify).toHaveBeenCalledExactlyOnceWith('worker');
    base._emit('workspace/session-archived', { sessionId: '' });
    base._emit('workspace/session-archived', {});
    expect(notify).toHaveBeenCalledOnce();
  });

  it('轮次以错误结束时通知被管理会话', () => {
    const { base, service } = startRow();
    const notify = vi.spyOn(service, 'notifyFailure').mockResolvedValue(undefined);
    const session = { id: 'worker' };
    base._emit('session/event', session, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'error', error: 'boom' } },
    });
    expect(notify).toHaveBeenCalledExactlyOnceWith('worker', 'boom');
    base._emit('session/event', session, {
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'completed' } },
    });
    expect(notify).toHaveBeenCalledOnce();
  });

  it('接管未管理会话时以最后轮次文本补发上报', async () => {
    const workspaceRoot = join(process.env['DSH_HOME'] ?? '', 'dispatch');
    mkdirSync(workspaceRoot, { recursive: true });
    writeBridgeState({ workspaceRoot, sessionId: 'dispatch' });
    process.env.GIT_CONFIG_COUNT = '2';
    process.env.GIT_CONFIG_KEY_0 = 'user.name';
    process.env.GIT_CONFIG_VALUE_0 = 'Lark Super Agent Test';
    process.env.GIT_CONFIG_KEY_1 = 'user.email';
    process.env.GIT_CONFIG_VALUE_1 = 'lark-super-agent@example.invalid';
    const { base, service } = startRow({
      services: {
        sessionController: {
          resolveAgent: async () => ({
            agent: { session: { id: 'worker', header: { cwd: '/project' } } },
          }),
        },
        sessionTitle: { get: () => ({ title: 'Worker' }) },
      },
    });
    const sendReport = vi.spyOn(service, 'sendReport').mockResolvedValue({ delivered: true });
    const session = { id: 'worker' };
    base._emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
    base._emit('session/event', session, {
      type: 'assistant/message',
      data: { turn: 1, message: { content: [{ type: 'text', text: 'finished' }] } },
    });
    base._emit('session/event', session, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    });

    await service.manageSession('worker');

    expect(sendReport).toHaveBeenCalledExactlyOnceWith(
      { kind: 'progress', text: 'finished' },
      'worker',
      'turn_end',
    );
  });

  /** 建立调度工作区与 worker 的被管理任务，并返回已启动的行。 */
  function startManagedRow() {
    const workspaceRoot = join(process.env['DSH_HOME'] ?? '', 'dispatch');
    mkdirSync(workspaceRoot, { recursive: true });
    writeBridgeState({ workspaceRoot, sessionId: 'dispatch' });
    writeManagedTask(workspaceRoot, 'worker', 'task-20260101000000-0001');
    return startRow();
  }

  /** 构造 worker 的一次提问调用。 */
  function askExec(questions: unknown, callId = 'call-1') {
    return {
      name: ASK_TOOL,
      callId,
      agent: { session: { id: 'worker' } },
      signal: new AbortController().signal,
      arguments: { questions },
    };
  }

  /** 发出一条 worker 的轮次事件。 */
  function emitTurn(base: RowCtx, type: string, reason = 'completed') {
    const data = type === 'turn/end' ? { turn: 1, reason: { kind: reason } } : { turn: 1 };
    base._emit('session/event', { id: 'worker' }, { type, data });
  }

  /** 取 pre-execute 监听。 */
  function preExecute(base: RowCtx) {
    const listener = base._onCallbacks.get('tools/pre-execute')?.[0];
    if (listener === undefined) throw new Error('missing tools/pre-execute');
    return (exec: unknown) => listener(exec, async () => ({ kind: 'allow' }));
  }

  /** 以 worker 身份调用 send_report。 */
  function callReport(base: RowCtx, args: unknown) {
    const tool = base._registeredTools.find((item) => item.name === 'send_report') as
      | { execute: (args: unknown, exec: unknown) => Promise<unknown> }
      | undefined;
    if (tool === undefined) throw new Error('missing send_report');
    return tool.execute(args, { agent: { session: { id: 'worker' } } });
  }

  /** 用宿主工具管线执行提问，复现成功结果用 schema 校验并重新渲染的流程。 */
  async function executeAsk(base: RowCtx, exec: ReturnType<typeof askExec>) {
    const body = vi.fn(async () => ({ answers: [] }));
    const render = vi.fn((_args, value) => [
      { type: 'text' as const, text: JSON.stringify(value) },
    ]);
    const ask = defineTool({
      name: ASK_TOOL,
      description: 'Ask the user',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            answers: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  selected: { type: 'array', required: true, items: { type: 'string' } },
                  custom: { type: 'string' },
                },
              },
            },
          },
        },
        render,
      },
      execute: body,
    });
    const ctx = {
      ...base,
      tools: { ...base.tools, checkGuards: () => undefined },
      events: { dispatch: () => [] },
      waterfall: (_scope: unknown, name: string, ...args: unknown[]) => {
        const next = args.pop() as () => unknown;
        const listener = base._onCallbacks.get(name)?.[0];
        return listener === undefined ? next() : listener(...args, next);
      },
    };
    const pipeline = new ToolExecutionPipeline(ctx as never, { get: () => ask });
    const prepared = await pipeline.prepare(exec as never);
    if (prepared.kind !== 'dispatch') throw new Error(`unexpected preparation: ${prepared.kind}`);
    const result = await pipeline.complete(prepared.exec, await pipeline.dispatch(prepared.exec));
    expect(body).not.toHaveBeenCalled();
    expect(render).toHaveBeenCalledOnce();
    return result;
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const questions = [{ id: 'q1', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }];

  it('被管理会话的提问只返回 S，不投递报告、不终止轮次', async () => {
    const { base, service } = startManagedRow();
    const sendReport = vi.spyOn(service, 'sendReport');
    const updateTask = vi.spyOn(service, 'updateTask');
    const result = await executeAsk(base, askExec(questions));
    expect(result).toEqual({
      isError: false,
      value: { answers: [] },
      content: [{ type: 'text', text: TASK_RULES_TEXT }],
    });
    expect(sendReport).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();

    const messages = [sourcedMessage('user')];
    const next = await runPreStep(
      base,
      { agent: { session: { id: 'worker' } } },
      enterWith(messages),
    );
    expect(next.messages).toEqual(messages);
  });

  it('插件结束的等待在下一步注入 S', async () => {
    const workspaceRoot = join(process.env['DSH_HOME'] ?? '', 'dispatch');
    mkdirSync(workspaceRoot, { recursive: true });
    writeBridgeState({ workspaceRoot, sessionId: 'dispatch' });
    writeManagedTask(workspaceRoot, 'worker', 'task-20260101000000-0001');
    const gateway = {
      pendingRemoteEvents: new Map([
        ['event-0', { frame: { event: 'user-questions/request', agentId: 'worker' } }],
      ]),
      cancelRemoteEvent: vi.fn(),
    };
    const { base } = startRow({ services: { typertGateway: gateway } });
    await vi.waitFor(() => expect(gateway.cancelRemoteEvent).toHaveBeenCalledOnce());

    const injected = await runPreStep(
      base,
      { agent: { session: { id: 'worker' } } },
      enterWith([sourcedMessage('user')]),
    );
    expect(injected.messages).toHaveLength(2);
    const rules = injected.messages?.[0] as
      | { source: { kind: string }; content: Array<{ text: string }> }
      | undefined;
    expect(rules?.source.kind).toBe(TASK_RULES_SOURCE_KIND);
    expect(rules?.content[0]?.text).toBe(TASK_RULES_TEXT);
  });

  it.each([true, false])(
    '模型的 question 上报沿用 send_report 链路（delivered=%s）',
    async (delivered) => {
      const { base, service } = startManagedRow();
      const sendReport = vi.spyOn(service, 'sendReport').mockResolvedValue({ delivered });
      const updateTask = vi.spyOn(service, 'updateTask');
      emitTurn(base, 'turn/start');
      await executeAsk(base, askExec(questions));
      base._emit(
        'session/event',
        { id: 'worker' },
        { type: 'tool/call', data: { turn: 1, name: 'send_report' } },
      );
      await callReport(base, { kind: 'question', text: '背景与提问' });
      emitTurn(base, 'turn/end');
      await settle();
      expect(sendReport).toHaveBeenCalledExactlyOnceWith(
        { kind: 'question', text: '背景与提问' },
        'worker',
        'send_report',
        { id: 'worker' },
      );
      expect(updateTask).not.toHaveBeenCalled();
    },
  );

  it.each(['completed', 'aborted'])(
    '未调用 send_report 时结束轮次（%s）不补投提问',
    async (reason) => {
      const { base, service } = startManagedRow();
      const sendReport = vi.spyOn(service, 'sendReport').mockResolvedValue({ delivered: true });
      const updateTask = vi.spyOn(service, 'updateTask');
      emitTurn(base, 'turn/start');
      await executeAsk(base, askExec(questions));
      emitTurn(base, 'turn/end', reason);
      await settle();
      expect(sendReport).not.toHaveBeenCalled();
      expect(updateTask).not.toHaveBeenCalled();
    },
  );

  it('未配置工作区时，提问保持原决策且不注入 S', async () => {
    const { base } = startRow();
    await expect(preExecute(base)(askExec(questions))).resolves.toEqual({ kind: 'allow' });
    const decision = await runPreStep(
      base,
      { agent: { session: { id: 'worker' } } },
      enterWith([sourcedMessage('user')]),
    );
    expect(decision.messages).toHaveLength(1);
  });
});
