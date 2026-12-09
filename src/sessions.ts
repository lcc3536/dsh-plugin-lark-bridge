/**
 * 桥接会话：工作区校验、创建或恢复、新建标题、挂载、置顶与状态持久化。
 * 导出 SessionManager。
 */
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentOptions, ModelSelection } from '@deepseek-ai/dsh-agent';
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm';
import { type Session, SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-session-title';
import type { Workspace, WorkspaceRegistry } from '@deepseek-ai/dsh-workspace';

import { modelSelectionOf, type PluginConfig, presetOf } from './config.ts';
import { MESSAGE_MERGE_WINDOW_MS, SESSION_TITLE } from './constants.ts';
import { BridgeError } from './errors.ts';
import { isLarkMessage, larkLastCreatedAtOf, larkMessageIdsOf, larkSource } from './message.ts';
import type { StateStore } from './state.ts';
import { type SteeringAgent, settleSteering } from './steering.ts';
import { describeError } from './utils.ts';
import {
  normalizeWorkspacePath,
  sameWorkspacePath,
  toHostWorkspacePath,
} from './workspace-path.ts';

/** 一次 ensure 的结果。 */
export interface EnsureResult {
  readonly sessionId: string;
  readonly agent: Agent;
  readonly created: boolean;
  readonly cwd: string;
}

/** 一次注入的结果。 */
export interface InjectionResult {
  readonly sessionId: string;
  readonly created: boolean;
}

/** 默认模型选择服务的最小接口。 */
interface DefaultModel {
  currentSelection(): {
    provider: string;
    model: string;
    reasoningEffort?: AgentOptions['reasoningEffort'];
  };
}

/** 模型校验服务的最小接口。 */
interface LlmLike {
  resolveCallConfig(config: ModelSelection): Promise<unknown>;
}

/** 预设名册服务的最小接口。 */
interface PresetRegistryLike {
  list(): Promise<readonly { readonly id: string; readonly broken?: string }[]>;
}

/** 会话控制服务的最小接口。 */
interface SessionController {
  resolveAgent(id: SessionId): Promise<{ readonly agent: Agent } | { readonly error: unknown }>;
  create?(request: {
    readonly workspaceId: string;
    readonly agentPreset?: string;
  }): Promise<{ readonly sessionId: string; readonly agentPreset?: string }>;
}

/** 日志接口。 */
export interface SessionLogger {
  info(message: string): void;
  warn(message: string): void;
}

/** 一次注入附带的飞书消息时间范围。 */
export interface InjectionTiming {
  readonly firstCreatedAt: number;
  readonly lastCreatedAt: number;
}

/** SessionManager 的依赖。 */
export interface SessionDeps {
  readonly ctx: Context;
  readonly store: StateStore;
  readonly getConfig: () => Readonly<PluginConfig>;
  readonly logger: SessionLogger;
  /** 按飞书 createdAt 相邻间隔合并同一 turn 的窗口毫秒数；默认 `MESSAGE_MERGE_WINDOW_MS`（3000ms）。 */
  readonly turnMergeWindowMs?: number;
}

/** 把路径解析为绝对路径。 */
function absolute(path: string): string {
  return resolve(path);
}

/** 校验工作区目录。 */
async function assertWorkspace(path: string): Promise<string> {
  const target = absolute(path);
  try {
    const info = await stat(target);
    if (!info.isDirectory())
      throw new BridgeError('workspace-invalid', `工作区不是目录：${target}`);
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('workspace-invalid', `工作区不存在或不可访问：${target}`);
  }
  return target;
}

/** 主题事件的载荷。 */
interface TitleData {
  readonly title: string;
  readonly messageSeqs: readonly number[];
  readonly source: { readonly kind: 'user' };
}

/** 追加标题事件；兼容单事件与批量两种 `Session.append` 调用形态。 */
function appendTitle(session: { append: (...args: never[]) => unknown }, title: string): void {
  const data: TitleData = { title, messageSeqs: [], source: { kind: 'user' } };
  const append = session.append as unknown as (type: string, value: TitleData) => unknown;
  append.call(session, 'session/title', data);
}

/** 桥接会话的创建、恢复与注入。 */
export class SessionManager {
  private readonly deps: SessionDeps;
  private readonly turnMergeWindowMs: number;
  private readonly ensuring = new Map<string, Promise<EnsureResult>>();
  private readonly activeTurnLastAt = new Map<string, number>();
  private failure: string | undefined;

  constructor(deps: SessionDeps) {
    this.deps = deps;
    this.turnMergeWindowMs = deps.turnMergeWindowMs ?? MESSAGE_MERGE_WINDOW_MS;
  }

  /** 在 agent/pre-step 消费飞书消息时更新当前运行 turn 的最新消息时间戳。 */
  recordTurnMessageAt(sessionId: string, createdAt: number): void {
    const prev = this.activeTurnLastAt.get(sessionId);
    if (prev === undefined || createdAt > prev) {
      this.activeTurnLastAt.set(sessionId, createdAt);
    }
  }

  /** 在 turn 结束时清除该会话的轮次时间锚点。 */
  clearTurnAnchor(sessionId: string): void {
    this.activeTurnLastAt.delete(sessionId);
  }

  private get ctx(): Context {
    return this.deps.ctx;
  }

  /** 最近一次注入失败的原因，供状态接口与配置页诊断。 */
  get lastError(): string | undefined {
    return this.failure;
  }

  /** 记录一次失败。 */
  private fail(error: unknown): never {
    this.failure = describeError(error);
    throw error;
  }

  /** 读取工作区注册表。 */
  private registry(): WorkspaceRegistry {
    const registry = this.ctx.get('workspaceRegistry') as WorkspaceRegistry | undefined;
    if (registry === undefined)
      throw new BridgeError('workspace-unavailable', '宿主未提供工作区服务');
    return registry;
  }

  /** 默认模型选择；宿主未提供时返回空对象。 */
  private agentOptions(): AgentOptions {
    const defaults = this.ctx.get('agentDefaultModel') as DefaultModel | undefined;
    if (defaults === undefined) return {};
    return {
      get provider() {
        return defaults.currentSelection().provider;
      },
      get model() {
        return defaults.currentSelection().model;
      },
      get reasoningEffort() {
        return defaults.currentSelection().reasoningEffort;
      },
    };
  }

  /** 把会话挂到已注册工作区。 */
  private async attach(sessionId: string, workspace: Workspace): Promise<void> {
    const id = SessionId(sessionId);
    if (!workspace.sessionIds.includes(id)) await workspace.attachSession(id);
  }

  /** 恢复一个可用会话；失败返回 undefined。 */
  private async resume(sessionId: string): Promise<Agent | undefined> {
    const id = SessionId(sessionId);
    if (this.registry().archivedSessionIds.includes(id)) return undefined;
    const live = this.ctx.agents.get(id);
    if (live !== undefined) return live;
    try {
      const controller = this.ctx.get('sessionController') as SessionController | undefined;
      if (controller !== undefined) {
        const found = await controller.resolveAgent(id);
        return 'error' in found ? undefined : found.agent;
      }
      const handle = await this.ctx.agents.resume({ resumeSessionId: id });
      return handle.agent;
    } catch (error) {
      this.deps.logger.warn(
        `lark-bridge: cannot resume session ${sessionId}: ${describeError(error)}`,
      );
      return undefined;
    }
  }

  /** 解析可用的预设；名册缺失、读取失败或候选不可用时返回空串。 */
  private async resolvePreset(): Promise<string> {
    const candidate = presetOf(this.deps.getConfig());
    if (candidate === '') return '';
    const presets = this.ctx.get('agentPresets') as PresetRegistryLike | undefined;
    if (presets === undefined) return '';
    try {
      const rows = await presets.list();
      if (rows.some((row) => row.id === candidate && row.broken === undefined)) return candidate;
      this.deps.logger.warn(
        `lark-bridge: configured preset "${candidate}" is unavailable; using the host default`,
      );
      return '';
    } catch (error) {
      this.deps.logger.warn(
        `lark-bridge: cannot read agent presets; using the host default: ${describeError(error)}`,
      );
      return '';
    }
  }

  /** 校验配置的模型选择；服务缺失或校验失败时返回 undefined。 */
  private async resolveSelection(): Promise<ModelSelection | undefined> {
    const selection = modelSelectionOf(this.deps.getConfig());
    if (selection === undefined) return undefined;
    const llm = this.ctx.get('llm') as LlmLike | undefined;
    if (llm === undefined) {
      this.deps.logger.warn(
        'lark-bridge: llm service is unavailable; using the host default model',
      );
      return undefined;
    }
    try {
      await llm.resolveCallConfig(selection);
      return selection;
    } catch (error) {
      this.deps.logger.warn(
        `lark-bridge: configured model is unavailable; using the host default: ${describeError(error)}`,
      );
      return undefined;
    }
  }

  /** 把模型选择写入新会话；失败只记录警告。 */
  private applySelection(agent: Agent, selection: ModelSelection): void {
    try {
      agent.model.select(selection);
    } catch (error) {
      this.deps.logger.warn(
        `lark-bridge: cannot apply the model selection: ${describeError(error)}`,
      );
    }
  }

  /** 新建会话，应用预设与模型，设置标题、挂到工作区并置顶。 */
  private async create(
    cwd: string,
    title: string,
    workspace: Workspace,
  ): Promise<{ sessionId: string; agent: Agent }> {
    const selection = await this.resolveSelection();
    const preset = await this.resolvePreset();
    const controller = this.ctx.get('sessionController') as SessionController | undefined;
    let sessionId: string;
    let agent: Agent;
    if (controller?.create !== undefined) {
      const created = await controller.create({
        workspaceId: String(workspace.id),
        ...(preset === '' ? {} : { agentPreset: preset }),
      });
      sessionId = created.sessionId;
      const resolved = await controller.resolveAgent(SessionId(sessionId));
      if ('error' in resolved) {
        const live = this.ctx.agents.get(SessionId(sessionId));
        if (live === undefined) throw resolved.error;
        this.deps.logger.warn(
          `lark-bridge: cannot resolve the new session; using the live agent: ${describeError(resolved.error)}`,
        );
        agent = live;
      } else {
        agent = resolved.agent;
      }
    } else {
      if (preset !== '') {
        this.deps.logger.warn(
          'lark-bridge: sessionController is unavailable; the preset was ignored',
        );
      }
      sessionId = randomUUID();
      const handle = await this.ctx.agents.create({
        sessionId: SessionId(sessionId),
        agentOptions: this.agentOptions(),
        meta: { cwd },
      });
      agent = handle.agent;
    }
    if (selection !== undefined) this.applySelection(agent, selection);
    appendTitle(agent.session, title);
    await this.attach(sessionId, workspace);
    await this.registry().pinSession(SessionId(sessionId));
    await this.deps.store.patch({
      sessionId,
      workspaceRoot: normalizeWorkspacePath(cwd),
      title,
    });
    this.deps.logger.info(`lark-bridge: created session ${sessionId} in ${cwd}`);
    return { sessionId, agent };
  }

  /** 置顶会话；失败只记日志。 */
  private async pin(sessionId: string): Promise<void> {
    try {
      await this.registry().pinSession(SessionId(sessionId));
    } catch (error) {
      this.deps.logger.warn(
        `lark-bridge: cannot pin session ${sessionId}: ${describeError(error)}`,
      );
    }
  }

  /**
   * 取得当前工作区对应的会话；没有记录、不可用或已归档时新建。
   * 同一工作区的并发调用共享同一次创建。
   * @param workspaceRoot - 配置的工作区路径。
   * @returns 会话标识、会话实例与是否新建。
   */
  async ensure(workspaceRoot: string): Promise<EnsureResult> {
    const cwd = toHostWorkspacePath(workspaceRoot);
    const pending = this.ensuring.get(cwd);
    if (pending !== undefined) return pending;
    const created = this.ensureOnce(workspaceRoot).finally(() => {
      if (this.ensuring.get(cwd) === created) this.ensuring.delete(cwd);
    });
    this.ensuring.set(cwd, created);
    return created;
  }

  /** 确保调度会话存在，供上报路径在会话缺失或归档时调用。 */
  async ensureDispatchSession(workspaceRoot: string): Promise<{ sessionId: string }> {
    const { sessionId } = await this.ensure(workspaceRoot);
    return { sessionId };
  }

  /** 实际执行一次 ensure。 */
  private async ensureOnce(workspaceRoot: string): Promise<EnsureResult> {
    const cwd = toHostWorkspacePath(workspaceRoot);
    await assertWorkspace(cwd);
    const workspace = await this.registry().resolveByPath(cwd);
    if (workspace === undefined) {
      throw new BridgeError(
        'workspace-unregistered',
        `工作区未注册：${normalizeWorkspacePath(cwd)}`,
      );
    }
    const state = await this.deps.store.load();
    if (
      state.sessionId !== null &&
      state.workspaceRoot !== null &&
      sameWorkspacePath(state.workspaceRoot, cwd)
    ) {
      const agent = await this.resume(state.sessionId);
      if (agent !== undefined) {
        await this.pin(state.sessionId);
        return { sessionId: state.sessionId, agent, created: false, cwd };
      }
    }
    const created = await this.create(cwd, SESSION_TITLE, workspace);
    return { ...created, created: true, cwd };
  }

  /** 把新批次叠加合并到 nextTurn 队尾的飞书消息中。 */
  private tryMergeNextTurnTail(
    agent: Agent,
    tail: UserMessage,
    block: string,
    messageIds: string | readonly string[] | undefined,
    lastCreatedAt: number,
  ): boolean {
    if (typeof agent.inbox.replace !== 'function') return false;
    const existingText = tail.content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map((part) => part.text)
      .join('\n');
    const mergedText = existingText === '' ? block : `${existingText}\n${block}`;
    const incomingIds =
      messageIds === undefined
        ? []
        : typeof messageIds === 'string'
          ? [messageIds]
          : [...messageIds];
    const mergedIds = [...larkMessageIdsOf(tail), ...incomingIds];
    const merged: UserMessage = {
      ...tail,
      content: [{ type: 'text', text: mergedText }],
      source: larkSource(mergedIds, lastCreatedAt),
    };
    try {
      return agent.inbox.replace(tail.id, merged);
    } catch (error) {
      this.deps.logger.warn(
        `lark-bridge: cannot merge into nextTurn tail: ${describeError(error)}`,
      );
      return false;
    }
  }

  /** 选择投递边界：空闲开新 turn；运行中按飞书 createdAt 3s 叠加判定延续当前 turn 或进入 nextTurn。 */
  private deliver(
    agent: Agent,
    message: UserMessage,
    sessionId: string,
    block: string,
    messageIds: string | readonly string[] | undefined,
    timing: InjectionTiming | undefined,
  ): 'followup' | 'steer' | 'prepend' | 'merged-next-turn' {
    if (agent.status !== 'running') {
      agent.followup(message);
      if (timing !== undefined) this.activeTurnLastAt.set(sessionId, timing.lastCreatedAt);
      return 'followup';
    }

    if (timing !== undefined) {
      const nextTurn = agent.inbox.nextTurn ?? [];
      if (nextTurn.length > 0) {
        const tail = nextTurn[nextTurn.length - 1];
        const tailAt = tail !== undefined ? larkLastCreatedAtOf(tail) : undefined;
        if (
          tail !== undefined &&
          tailAt !== undefined &&
          timing.firstCreatedAt - tailAt <= this.turnMergeWindowMs &&
          this.tryMergeNextTurnTail(
            agent,
            tail,
            block,
            messageIds,
            Math.max(tailAt, timing.lastCreatedAt),
          )
        ) {
          return 'merged-next-turn';
        }
        agent.followup(message);
        return 'followup';
      }

      const anchor = this.activeTurnLastAt.get(sessionId);
      if (anchor === undefined || timing.firstCreatedAt - anchor > this.turnMergeWindowMs) {
        agent.followup(message);
        return 'followup';
      }
      this.activeTurnLastAt.set(sessionId, Math.max(anchor, timing.lastCreatedAt));
    }

    const pending = agent.inbox.nextStep;
    if (pending.length > 0 && !pending.some(isLarkMessage)) {
      try {
        agent.inbox.prepend('next-step', message);
        return 'prepend';
      } catch (error) {
        this.deps.logger.warn(
          `lark-bridge: cannot prepend a steering message: ${describeError(error)}`,
        );
      }
    }
    try {
      agent.steer(message);
      return 'steer';
    } catch (error) {
      this.deps.logger.warn(
        `lark-bridge: steering is unavailable; falling back to followup: ${describeError(error)}`,
      );
      agent.followup(message);
      return 'followup';
    }
  }

  /**
   * 把一段飞书消息块注入桥接会话。
   * @param block - 已格式化的 `<lark-message>` 块。
   * @param messageIds - 本批包含的飞书 message_id（单条或数组）。
   * @param timing - 本批消息的飞书 createdAt 首尾时间范围。
   * @returns 注入目标与会话是否新建。
   */
  async inject(
    block: string,
    messageIds?: string | readonly string[],
    timing?: InjectionTiming,
  ): Promise<InjectionResult> {
    try {
      const config = this.deps.getConfig();
      if (config.workspaceRoot === '') {
        throw new BridgeError('workspace-missing', '尚未配置桥接工作区');
      }
      const { sessionId, agent, created, cwd } = await this.ensure(config.workspaceRoot);
      const workspace = await this.registry().resolveByPath(cwd);
      if (workspace === undefined) {
        throw new BridgeError(
          'workspace-unregistered',
          `工作区未注册：${normalizeWorkspacePath(cwd)}`,
        );
      }
      const message = createUserMessage({
        content: [{ type: 'text', text: block }],
        source: larkSource(messageIds, timing?.lastCreatedAt),
      });
      const route = this.deliver(agent, message, sessionId, block, messageIds, timing);
      if (route === 'steer' || route === 'prepend') {
        await settleSteering(agent as SteeringAgent, message, {
          warn: (text) => this.deps.logger.warn(`lark-bridge: ${text}`),
        });
      }
      this.failure = undefined;
      return { sessionId, created };
    } catch (error) {
      this.fail(error);
    }
  }

  /**
   * 把飞书 Thread 内消息直接注入指定任务会话（绕过 SA 调度会话）。
   * @param sessionId - 目标任务会话标识。
   * @param block - 要投递给任务会话的正文。
   * @param messageIds - 本批包含的飞书 message_id。
   * @param timing - 本批消息的飞书 createdAt 首尾时间范围。
   */
  async injectToSession(
    sessionId: string,
    block: string,
    messageIds?: string | readonly string[],
    timing?: InjectionTiming,
  ): Promise<InjectionResult> {
    const controller = this.deps.ctx.get('sessionController') as SessionController | undefined;
    if (controller === undefined) {
      throw new BridgeError('session-unavailable', 'sessionController 不可用，无法直达任务会话');
    }
    const resolved = await controller.resolveAgent(SessionId(sessionId));
    if ('error' in resolved) {
      throw new BridgeError(
        'session-unavailable',
        `无法加载任务会话 ${sessionId}：${describeError(resolved.error)}`,
      );
    }
    const message = createUserMessage({
      content: [{ type: 'text', text: block }],
      source: larkSource(messageIds, timing?.lastCreatedAt),
    });
    const route = this.deliver(resolved.agent, message, sessionId, block, messageIds, timing);
    if (route === 'steer' || route === 'prepend') {
      await settleSteering(resolved.agent as SteeringAgent, message, {
        warn: (text) => this.deps.logger.warn(`lark-bridge: ${text}`),
      });
    }
    return { sessionId, created: false };
  }

  /**
   * 判断会话是否是当前桥接会话。
   * @param session - 宿主的会话实例。
   * @returns 状态文件记录的就是该会话时为 true。
   */
  async isBridgeSession(session: Pick<Session, 'id'>): Promise<boolean> {
    const state = await this.deps.store.load();
    return state.sessionId !== null && state.sessionId === session.id;
  }
}
