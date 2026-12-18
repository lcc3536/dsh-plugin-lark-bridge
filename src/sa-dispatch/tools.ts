/**
 * SA-调度会话的控制面工具：worker_update / worker_end / worker_send / worker_stop / model_list / model_set。
 * 所有 Worker 工具统一以 worker_id（底层对应 taskId）为对外主键，屏蔽原始 session_* / workspace_* 细节。
 */
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent';
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { defineTool, ToolArgsError, type ToolDefinition } from '@deepseek-ai/dsh-tools';

import type {
  LarkSuperAgentService,
  Task,
  TaskStatus,
  WorkspaceRegistryLike,
} from '../lark-super-agent/api.ts';
import { type SteeringAgent, settleSteering } from '../steering.ts';
import type { Context } from '../types.ts';
import {
  type DispatchServiceReads,
  type LlmLike,
  MESSAGE_SOURCE,
  messageOf,
  type SessionControllerLike,
  type WarnLogger,
} from './session-create.ts';

export type DispatchContext = Context & { readonly larkSuperAgent: LarkSuperAgentService };

const STATUS_VALUES: readonly TaskStatus[] = ['in_progress', 'waiting_user', 'failed'];

function renderJson(value: unknown) {
  return [{ type: 'text' as const, text: JSON.stringify(value) ?? 'null' }];
}

function textOf(input: unknown): string {
  return typeof input === 'string' ? input.trim() : '';
}

/** 按 worker_id 查找活跃任务；不存在时返回 undefined。 */
async function findActiveWorker(
  service: LarkSuperAgentService,
  workerId: string,
): Promise<Task | undefined> {
  const { tasks } = await service.taskLogContext();
  return tasks.find((task) => task.id === workerId);
}

/** 按 worker_id 解析活跃任务；找不到时抛错。 */
async function requireActiveWorker(
  service: LarkSuperAgentService,
  workerId: string,
): Promise<Task> {
  const task = await findActiveWorker(service, workerId);
  if (task === undefined) {
    throw new Error(`worker ${workerId} not found`);
  }
  return task;
}

/** 解析目标会话的 Agent；失败抛出宿主错误。 */
async function resolveWorkerAgent(
  sessionController: SessionControllerLike,
  sessionId: string,
  signal: AbortSignal,
): Promise<Agent> {
  signal.throwIfAborted();
  const resolved = await sessionController.resolveAgent(sessionId as never);
  signal.throwIfAborted();
  if ('error' in resolved) throw resolved.error;
  return resolved.agent;
}

/** 构建 `worker_update` 工具。 */
export function buildWorkerUpdateTool(service: LarkSuperAgentService): ToolDefinition {
  return defineTool({
    name: 'worker_update',
    description:
      '更新活跃 Worker 的状态、标题或台账备注（含延迟指令）。只写台账，不向 Worker 发送消息；结束 Worker 请调用 worker_end。',
    parameters: {
      worker_id: { type: 'string', required: true, description: '活跃 Worker 的 id。' },
      status: {
        type: 'string',
        enum: [...STATUS_VALUES],
        description:
          'in_progress（收到进度上报）/ waiting_user（收到提问等待用户回复）/ failed（轮次执行失败）。',
      },
      title: { type: 'string', description: '新的任务标题。' },
      note: {
        type: 'string',
        description: '追加到台账的备注或延迟指令（不发给 Worker）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workerId: { type: 'string', required: true },
          status: { type: 'string', required: true, enum: [...STATUS_VALUES] },
        },
      },
      render: (_args, value) => renderJson(value),
    },
    execute: async (args) => {
      const workerId = textOf(args.worker_id);
      if (workerId === '') throw new ToolArgsError(['worker_id must not be empty']);
      const title = args.title === undefined ? undefined : textOf(args.title);
      if (args.title !== undefined && title === '') {
        throw new ToolArgsError(['title must not be empty']);
      }
      const note = args.note === undefined ? undefined : textOf(args.note);
      if (args.note !== undefined && note === '') {
        throw new ToolArgsError(['note must not be empty']);
      }
      if (args.status === undefined && title === undefined && note === undefined) {
        throw new ToolArgsError(['worker_update needs at least one of status, title, or note']);
      }
      const updated = await service.updateTask({
        taskId: workerId,
        ...(args.status === undefined ? {} : { status: args.status }),
        ...(title === undefined ? {} : { title }),
        ...(note === undefined ? {} : { addMessage: { text: note } }),
      });
      return { workerId: updated.taskId, status: updated.status };
    },
  });
}

/** 构建 `worker_end` 工具：结束任务并自动归档停止对应 Worker 会话。 */
export function buildWorkerEndTool(
  service: LarkSuperAgentService,
  reads: DispatchServiceReads,
): ToolDefinition {
  return defineTool({
    name: 'worker_end',
    description:
      '结束一个 Worker 并归档其台账与报告，同时自动停止并归档对应的 Worker 会话。仅在用户确认完成（completed）或明确取消（cancelled）时调用。',
    parameters: {
      worker_id: { type: 'string', required: true, description: '活跃 Worker 的 id。' },
      reason: {
        type: 'string',
        required: true,
        enum: ['completed', 'cancelled'],
        description: 'completed（用户确认完成）或 cancelled（用户要求结束/取消）。',
      },
    },
    output: {
      schema: { type: 'json' as const },
      render: (_args, value) => renderJson(value),
    },
    execute: async (args) => {
      const workerId = textOf(args.worker_id);
      if (workerId === '') throw new ToolArgsError(['worker_id must not be empty']);
      const existing = await findActiveWorker(service, workerId);
      const { taskId } = await service.endTask(workerId, args.reason);
      const sessionId = existing?.sessionId;
      let archived = false;
      let warning: string | undefined;
      if (sessionId !== undefined) {
        const registry = reads.get('workspaceRegistry') as WorkspaceRegistryLike | undefined;
        if (typeof registry?.archiveSession === 'function') {
          try {
            await registry.archiveSession(sessionId, { stopActivity: true });
            archived = true;
          } catch (error) {
            warning = `worker ${taskId} ended, but archiving session '${sessionId}' failed: ${messageOf(error)}`;
          }
        }
      }
      return {
        workerId: taskId,
        ...(sessionId === undefined ? {} : { sessionId }),
        archived,
        ...(warning === undefined ? {} : { warning }),
      };
    },
  });
}

/** 构建 `worker_send` 工具：一步完成台账落库与向 Worker 会话投递指令。 */
export function buildWorkerSendTool(deps: {
  readonly service: LarkSuperAgentService;
  readonly sessionController: SessionControllerLike;
  readonly logger?: WarnLogger;
}): ToolDefinition {
  const { service, sessionController, logger } = deps;
  return defineTool({
    name: 'worker_send',
    description:
      '一步将用户补充指令或回复写入台账并投递给指定 Worker 会话（若 Worker 已归档则自动恢复）。运行中的 Worker 会在最近一步接收，空闲 Worker 会立即启动新轮次。',
    parameters: {
      worker_id: {
        type: 'string',
        required: true,
        description: '目标 Worker 的 id（含已归档，将自动恢复）。',
      },
      text: { type: 'string', required: true, description: '发给该 Worker 的指令或回复正文。' },
      message_id: {
        type: 'string',
        description:
          '可选：同话题内来源飞书消息 message_id（仅用于台账关联）；跨话题联动派发给其他 Worker 时请省略 message_id，避免混入其他话题消息标识。',
      },
      thread_id: {
        type: 'string',
        description: '可选：飞书 P2P Thread 标识（omt_xxx），用于唤醒归档 Worker 时补写话题映射。',
      },
    },
    output: {
      schema: { type: 'json' as const },
      render: (_args, value) => renderJson(value),
    },
    execute: async (args, exec) => {
      const workerId = textOf(args.worker_id);
      if (workerId === '') throw new ToolArgsError(['worker_id must not be empty']);
      const text = textOf(args.text);
      if (text === '') throw new ToolArgsError(['text must not be empty']);
      const messageId = textOf(args.message_id);
      const threadId = textOf(args.thread_id);
      let task = await findActiveWorker(service, workerId);
      let restored = false;
      if (task === undefined) {
        if (typeof service.restoreArchivedTask !== 'function') {
          throw new Error(`worker ${workerId} not found`);
        }
        try {
          await service.restoreArchivedTask(workerId, threadId === '' ? undefined : { threadId });
          restored = true;
        } catch (error) {
          const detail = messageOf(error);
          if (detail.includes(`archived task not found: ${workerId}`)) {
            throw new Error(`worker ${workerId} not found`);
          }
          throw new Error(`Could not restore archived worker '${workerId}': ${detail}`);
        }
        task = await requireActiveWorker(service, workerId);
      }
      let agent: Agent;
      try {
        agent = await resolveWorkerAgent(sessionController, task.sessionId, exec.signal);
      } catch (error) {
        throw new Error(
          `Could not resolve session '${task.sessionId}' for worker '${workerId}': ${messageOf(error)}`,
        );
      }
      await service.updateTask({
        taskId: workerId,
        status: 'in_progress',
        ...(threadId !== '' && task.threadId !== threadId ? { threadId } : {}),
        addMessage: {
          text,
          ...(messageId === '' ? {} : { messageId }),
        },
      });
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: MESSAGE_SOURCE },
      });
      try {
        agent.steer(message);
      } catch (error) {
        throw new Error(
          `Could not deliver message to worker '${workerId}' (session '${task.sessionId}'): ${messageOf(error)}`,
        );
      }
      const candidate = agent as Partial<SteeringAgent>;
      if (
        typeof candidate.status === 'string' &&
        candidate.inbox !== undefined &&
        typeof candidate.followup === 'function'
      ) {
        await settleSteering(candidate as SteeringAgent, message, {
          warn: (warning) => logger?.warn(`sa-dispatch: ${warning}`),
        });
      }
      return {
        workerId,
        sessionId: task.sessionId,
        title: task.title,
        ...(task.workspaceId === undefined ? {} : { workspaceId: task.workspaceId }),
        delivered: true,
        ...(restored ? { restored: true } : {}),
      };
    },
  });
}

/** 构建 `worker_stop` 工具：紧急取消活跃 Worker 当前轮次。 */
export function buildWorkerStopTool(deps: {
  readonly service: LarkSuperAgentService;
  readonly sessionController: SessionControllerLike;
}): ToolDefinition {
  const { service, sessionController } = deps;
  return defineTool({
    name: 'worker_stop',
    description: '紧急取消指定活跃 Worker 当前正在执行的轮次，不归档任务也不丢弃待处理消息。',
    parameters: {
      worker_id: { type: 'string', required: true, description: '要紧急停止的活跃 Worker id。' },
    },
    output: {
      schema: { type: 'json' as const },
      render: (_args, value) => renderJson(value),
    },
    execute: async (args) => {
      const workerId = textOf(args.worker_id);
      if (workerId === '') throw new ToolArgsError(['worker_id must not be empty']);
      const task = await requireActiveWorker(service, workerId);
      try {
        await sessionController.cancel({ sessionId: task.sessionId });
      } catch (error) {
        throw new Error(
          `Could not stop worker '${workerId}' (session '${task.sessionId}'): ${messageOf(error)}`,
        );
      }
      return { workerId, sessionId: task.sessionId, accepted: true };
    },
  });
}

/** 构建 `model_list` 工具：列出宿主当前可用的全部 provider、模型与推理等级。 */
export function buildModelListTool(reads: DispatchServiceReads): ToolDefinition {
  return defineTool({
    name: 'model_list',
    description:
      '列出当前可用的全部模型 provider、model 及支持的推理等级（efforts），用于为 worker_create 或 model_set 选择准确路由。无参数。',
    parameters: {},
    output: {
      schema: { type: 'json' as const },
      render: (_args, value) => renderJson(value),
    },
    execute: async (_args, exec) => {
      const llm = reads.get('llm') as LlmLike | null | undefined;
      if (llm == null || typeof llm.listProviders !== 'function') {
        throw new Error('Model catalog is unavailable: the llm service is not mounted.');
      }
      const providers: Array<{
        provider: string;
        models: Array<{ model: string; efforts: string[] }>;
      }> = [];
      const skipped: Array<{ provider: string; model?: string; error: string }> = [];
      for (const provider of llm.listProviders()) {
        exec.signal.throwIfAborted();
        if (typeof llm.listModels !== 'function') {
          skipped.push({ provider: provider.id, error: 'listModels is unavailable' });
          continue;
        }
        let models: readonly { readonly id: string }[];
        try {
          models = await llm.listModels(provider.id);
        } catch (error) {
          skipped.push({ provider: provider.id, error: messageOf(error) });
          continue;
        }
        const entries: Array<{ model: string; efforts: string[] }> = [];
        for (const model of models) {
          exec.signal.throwIfAborted();
          if (typeof llm.resolveModelInfo !== 'function') {
            entries.push({ model: model.id, efforts: [] });
            continue;
          }
          try {
            const info = await llm.resolveModelInfo(provider.id, model.id, exec.signal);
            entries.push({
              model: model.id,
              efforts: (info.reasoning?.efforts ?? []).map((effort) => effort.id),
            });
          } catch (error) {
            skipped.push({ provider: provider.id, model: model.id, error: messageOf(error) });
          }
        }
        providers.push({ provider: provider.id, models: entries });
      }
      return { providers, skipped };
    },
  });
}

/** 构建 `model_set` 工具：切换指定 Worker 或 dispatch 自身的模型路由。 */
export function buildModelSetTool(deps: {
  readonly service: LarkSuperAgentService;
  readonly sessionController: SessionControllerLike;
  readonly reads: DispatchServiceReads;
}): ToolDefinition {
  const { service, sessionController, reads } = deps;
  return defineTool({
    name: 'model_set',
    description:
      '切换指定活跃 Worker 或 dispatch 自身（省略 worker_id）的模型路由。新路由从下一步生效；除非用户已给出完整 provider/model，否则先调 model_list 校验。',
    parameters: {
      provider: { type: 'string', required: true, description: '来自 model_list 的 provider id。' },
      model: { type: 'string', required: true, description: '该 provider 下的 model id。' },
      effort: {
        type: 'string',
        description: '可选：该路由支持的推理等级 effort id；省略或空串使用默认等级。',
      },
      worker_id: {
        type: 'string',
        description: '要切换模型的活跃 Worker id；省略时切换 dispatch 自身模型。',
      },
    },
    output: {
      schema: { type: 'json' as const },
      render: (_args, value) => {
        const view = value as {
          workerId?: string;
          sessionId: string;
          provider: string;
          model: string;
          effort?: string;
        };
        const target =
          view.workerId === undefined ? `dispatch (${view.sessionId})` : `worker ${view.workerId}`;
        const route = `${view.provider}/${view.model}${view.effort === undefined ? '' : ` (${view.effort})`}`;
        return [{ type: 'text' as const, text: `${target} now uses ${route}` }];
      },
    },
    execute: async (args, exec) => {
      const provider = textOf(args.provider);
      const model = textOf(args.model);
      const effort = textOf(args.effort);
      if (provider === '' || model === '') {
        throw new ToolArgsError(['provider and model must both be non-empty']);
      }
      const workerId = textOf(args.worker_id);
      let sessionId: string;
      if (workerId !== '') {
        sessionId = (await requireActiveWorker(service, workerId)).sessionId;
      } else {
        sessionId = exec.agent?.session?.id ?? '';
        if (sessionId === '') {
          throw new ToolArgsError([
            'worker_id must name an active worker, or be omitted inside a live session',
          ]);
        }
      }
      const selection: ModelSelection = {
        provider,
        model,
        ...(effort === '' ? {} : { reasoningEffort: ReasoningEffortId(effort) }),
      };
      const llm = reads.get('llm') as LlmLike | null | undefined;
      if (llm == null || typeof llm.resolveCallConfig !== 'function') {
        throw new Error('Model selection is unavailable: the llm service is not mounted.');
      }
      try {
        await llm.resolveCallConfig(selection, exec.signal);
      } catch (error) {
        throw new Error(`Invalid model selection: ${messageOf(error)}`);
      }
      // 省略 worker_id 时直接操作当前执行上下文的 exec.agent，避免在工具执行期间重入 sessionController.resolveAgent(self) 造成死锁。
      const selfAgent =
        workerId === '' &&
        exec.agent !== undefined &&
        typeof (exec.agent as Partial<Agent>).model?.select === 'function'
          ? (exec.agent as Agent)
          : undefined;
      const agent =
        selfAgent ?? (await resolveWorkerAgent(sessionController, sessionId, exec.signal));
      const previous = agent.model.current();
      agent.model.select(selection);
      return {
        ...(workerId === '' ? {} : { workerId }),
        sessionId,
        provider,
        model,
        ...(effort === '' ? {} : { effort }),
        ...(previous === undefined ? {} : { previous: { ...previous } }),
      };
    },
  });
}

/** 注册无需 sessionController 的基础调度工具：`worker_update`、`worker_end`、`model_list`。 */
export function registerDispatchTools(ctx: DispatchContext): void {
  const service = ctx.larkSuperAgent;
  const reads: DispatchServiceReads = { get: (name: string) => ctx.get(name) };
  ctx.tools.register(buildWorkerUpdateTool(service));
  ctx.tools.register(buildWorkerEndTool(service, reads));
  ctx.tools.register(buildModelListTool(reads));
}
