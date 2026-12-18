/**
 * SA-调度会话的 `worker_create`：创建并初始化一个执行工作面（Worker）会话，
 * 按已配置默认任务预设与模型（或显式覆盖模型）写入首条指令并建立任务台账，不自动置顶。
 */
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent';
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { defineTool, ToolArgsError, type ToolDefinition } from '@deepseek-ai/dsh-tools';

import type { LarkSuperAgentService } from '../lark-super-agent/api.ts';

/** 调度投递消息的来源标识，Worker 会话据此包装 `<dispatch_session_message>`。 */
export const MESSAGE_SOURCE = 'dsh-plugin-meta-tools';

/** 宿主会话控制服务的最小接口。 */
export interface SessionControllerLike {
  create(request: {
    readonly workspaceId?: string;
    readonly cwd?: string;
    readonly agentPreset?: string;
  }): Promise<{ readonly sessionId: string; readonly agentPreset?: string }>;
  rename(request: {
    readonly sessionId: string;
    readonly title: string;
  }): Promise<{ readonly title: string }>;
  cancel(request: { readonly sessionId: string }): Promise<unknown>;
  resolveAgent(sessionId: never): Promise<{ readonly agent: Agent } | { readonly error: unknown }>;
}

/** 宿主 LLM 服务的最小接口（路由校验 + 模型目录枚举）。 */
export interface LlmLike {
  resolveCallConfig(config: ModelSelection, signal?: AbortSignal): Promise<unknown>;
  listProviders?(): Iterable<{ readonly id: string }>;
  listModels?(providerId: string): Promise<readonly { readonly id: string }[]>;
  resolveModelInfo?(
    providerId: string,
    modelId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly reasoning?: { readonly efforts?: readonly { readonly id: string }[] } }>;
}

/** 宿主的可读服务集合；缺失时降级。 */
export interface DispatchServiceReads {
  readonly get: (name: string) => unknown;
}

/** 日志的最小接口。 */
export interface WarnLogger {
  warn(...args: unknown[]): void;
}

/** `worker_create` 工具依赖。 */
export interface WorkerCreateDeps {
  readonly sessionController: SessionControllerLike;
  readonly llm?: LlmLike | undefined;
  readonly reads: DispatchServiceReads;
  readonly service: LarkSuperAgentService;
  readonly logger: WarnLogger;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 解析可选模型参数；provider 与 model 成对出现，effort 依赖完整路由。 */
export function modelSelectionOf(
  providerInput: unknown,
  modelInput: unknown,
  effortInput: unknown,
): ModelSelection | undefined {
  const provider = typeof providerInput === 'string' ? providerInput.trim() : '';
  const model = typeof modelInput === 'string' ? modelInput.trim() : '';
  const effort = typeof effortInput === 'string' ? effortInput.trim() : '';
  if (provider === '' && model === '' && effort === '') return undefined;
  if (provider === '' || model === '') {
    throw new ToolArgsError([
      'provider and model must be provided together when provider, model, or effort is set',
    ]);
  }
  return {
    provider,
    model,
    ...(effort === '' ? {} : { reasoningEffort: ReasoningEffortId(effort) }),
  };
}

/** 在宿主可用预设中匹配配置的预设；不可用或读取失败时返回空。 */
async function availablePreset(reads: DispatchServiceReads, candidate: string): Promise<string> {
  if (candidate === '') return '';
  const presets = reads.get('agentPresets') as
    | { list(): Promise<readonly { readonly id: string; readonly broken?: string }[]> }
    | undefined;
  if (presets === undefined || typeof presets.list !== 'function') return '';
  try {
    const rows = await presets.list();
    return rows.some((row) => row.id === candidate && row.broken === undefined) ? candidate : '';
  } catch {
    return '';
  }
}

const OUTPUT = { type: 'json' as const };

/** 构建 `worker_create` 工具定义。 */
export function buildWorkerCreateTool(deps: WorkerCreateDeps): ToolDefinition {
  const { sessionController, llm, reads, service, logger } = deps;

  /** 经宿主校验显式或配置的模型；显式失败抛错，配置失败回退为空并记警告。 */
  async function validate(
    selection: ModelSelection,
    explicit: boolean,
    signal: AbortSignal,
  ): Promise<ModelSelection | undefined> {
    if (llm === undefined || typeof llm.resolveCallConfig !== 'function') {
      if (explicit) {
        throw new Error('Model selection is unavailable: the llm service is not mounted.');
      }
      logger.warn('lark-super-agent: llm service is unavailable; task model not applied');
      return undefined;
    }
    try {
      await llm.resolveCallConfig(selection, signal);
      return selection;
    } catch (error) {
      if (explicit) throw new Error(`Invalid model selection: ${messageOf(error)}`);
      logger.warn(
        `lark-super-agent: configured task model is unavailable; using the host default: ${messageOf(error)}`,
      );
      return undefined;
    }
  }

  /** 解析会话的 Agent；失败抛出宿主错误。 */
  async function agentOf(sessionId: string, signal: AbortSignal): Promise<Agent> {
    signal.throwIfAborted();
    const resolved = await sessionController.resolveAgent(sessionId as never);
    signal.throwIfAborted();
    if ('error' in resolved) throw resolved.error;
    return resolved.agent;
  }

  /** 读取新会话的工作目录；读取失败时返回 undefined。 */
  async function sessionCwd(sessionId: string): Promise<string | undefined> {
    try {
      const resolved = await sessionController.resolveAgent(sessionId as never);
      if ('error' in resolved) return undefined;
      const cwd = resolved.agent.session?.header?.cwd;
      return typeof cwd === 'string' && cwd !== '' ? cwd : undefined;
    } catch {
      return undefined;
    }
  }

  return defineTool({
    name: 'worker_create',
    description:
      '在指定已登记工作区中创建一个新的 Worker 会话，命名、写入首条任务指令并建立台账（绑定触发消息 Thread）。默认使用已配置的任务预设与模型，仅在用户显式指定时传 provider/model/effort。返回 workerId 与 sessionId。',
    parameters: {
      title: { type: 'string', required: true, description: '简洁的中文或英文任务标题。' },
      prompt: {
        type: 'string',
        required: true,
        description: '发给该 Worker 的首条任务指令，只包含本任务上下文。',
      },
      workspace_id: {
        type: 'string',
        required: true,
        description: '已在 workspaces.json 登记的目标工作区 id。',
      },
      message_id: {
        type: 'string',
        description:
          '触发该 Worker 的最新一条用户消息 message_id（同批多条取最后一条；仅当消息自带 thread_id、处于未绑定话题内时传 root_id），已占用的消息会被拒绝。省略时用派单回执建立独立话题。',
      },
      provider: {
        type: 'string',
        description: '可选：覆盖默认模型的 provider id（需与 model 成对提供）。',
      },
      model: {
        type: 'string',
        description: '可选：覆盖默认模型的 model id（需与 provider 成对提供）。',
      },
      effort: {
        type: 'string',
        description: '可选：推理等级 effort id（需同时提供 provider 与 model）。',
      },
    },
    output: {
      schema: OUTPUT,
      render: (_args, value) => {
        const view = value as { workerId: string; sessionId: string; prompted: boolean };
        return [
          {
            type: 'text' as const,
            text: `created worker ${view.workerId} (session ${view.sessionId}${view.prompted ? ', prompted' : ''})`,
          },
        ];
      },
    },
    async execute(args, exec) {
      const title = typeof args.title === 'string' ? args.title.trim() : '';
      if (title === '') throw new ToolArgsError(['title must not be empty']);
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (prompt === '') throw new ToolArgsError(['prompt must not be empty']);
      const workspaceId = typeof args.workspace_id === 'string' ? args.workspace_id.trim() : '';
      if (workspaceId === '') throw new ToolArgsError(['workspace_id must not be empty']);
      const explicit = modelSelectionOf(args.provider, args.model, args.effort);
      const messageId = typeof args.message_id === 'string' ? args.message_id.trim() : '';
      await service.assertDispatchable(workspaceId, messageId);

      const configuredPreset = service.taskPreset();
      const agentPreset = await availablePreset(reads, configuredPreset);
      if (
        configuredPreset !== '' &&
        agentPreset === '' &&
        reads.get('agentPresets') !== undefined
      ) {
        logger.warn(
          `lark-super-agent: task preset ${configuredPreset} is unavailable; using the host default`,
        );
      }

      let selection: ModelSelection | undefined;
      if (explicit !== undefined) {
        selection = await validate(explicit, true, exec.signal);
      } else {
        const configured = service.taskModel();
        if (configured !== undefined) selection = await validate(configured, false, exec.signal);
      }

      let created: Awaited<ReturnType<SessionControllerLike['create']>>;
      try {
        created = await sessionController.create({
          workspaceId,
          ...(agentPreset === '' ? {} : { agentPreset }),
        });
      } catch (error) {
        throw new Error(`Could not create worker session: ${messageOf(error)}`);
      }

      if (selection !== undefined) {
        try {
          (await agentOf(created.sessionId, exec.signal)).model.select(selection);
        } catch (error) {
          throw new Error(
            `The session '${created.sessionId}' was created, but its model selection failed: ${messageOf(error)}`,
          );
        }
      }

      let sessionTitle = title;
      try {
        const renamed = await sessionController.rename({
          sessionId: created.sessionId,
          title,
        });
        sessionTitle = renamed.title;
      } catch (error) {
        throw new Error(
          `The session '${created.sessionId}' was created, but its title failed: ${messageOf(error)}`,
        );
      }

      const fallbackCwd = exec.agent?.session.header.cwd;
      let workerId: string;
      try {
        const task = await service.createTask({
          title: sessionTitle,
          sessionId: created.sessionId,
          workspaceId,
          cwd: (await sessionCwd(created.sessionId)) ?? fallbackCwd ?? process.cwd(),
          message: {
            text: prompt,
            ...(messageId === '' ? {} : { messageId }),
          },
          ...(messageId === '' ? {} : { rootMessageId: messageId }),
        });
        workerId = task.taskId;
      } catch (error) {
        throw new Error(
          `The session '${created.sessionId}' was created, but its worker record failed: ${messageOf(error)}`,
        );
      }

      let prompted = false;
      try {
        (await agentOf(created.sessionId, exec.signal)).steer(
          createUserMessage({
            content: [{ type: 'text', text: prompt }],
            source: { kind: MESSAGE_SOURCE },
          }),
        );
        prompted = true;
      } catch (error) {
        throw new Error(
          `The worker '${workerId}' (session '${created.sessionId}') was created, but its first prompt failed: ${messageOf(error)}`,
        );
      }

      return {
        workerId,
        sessionId: created.sessionId,
        workspaceId,
        ...(selection === undefined ? {} : { model: selection.model }),
        ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }),
        title: sessionTitle,
        prompted,
      };
    },
  });
}
