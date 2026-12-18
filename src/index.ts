/**
 * 插件入口：导出宿主约定的 name、inject、apply 与 Config。
 * 装配鉴权、事件桥、会话、通知工具与浏览器路由。
 */

import { basename } from 'node:path';
import { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-storage-domain';
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace';
import { AuthManager, type AuthSnapshot } from './auth.ts';
import { EventBridge } from './bridge.ts';
import { CardIndexStore } from './card-index.ts';
import { LarkCli, resolveNativeLarkCli } from './cli.ts';
import { cardIndexPath, type PluginConfig, readConfig, statePath } from './config.ts';
import { PLUGIN_LABEL } from './constants.ts';
import { extractDispatchReceipt, sendDispatchReceipt } from './dispatch-receipt.ts';
import type { LarkSuperAgentService, WorkspaceRegistryLike } from './lark-super-agent/api.ts';
import { AutoArchiveScheduler } from './lark-super-agent/auto-archive.ts';
import { larkLastCreatedAtOf, larkMessageIdsOf } from './message.ts';
import {
  findTaskByThreadOrRoot,
  type ResolvedTask,
  readActiveTasks,
  resolveTask,
} from './notify-tasks.ts';
import { LOG_RETENTION_DAYS, logDirForWorkspace, ObservabilityLogger } from './observability.ts';
import { createHybridReactionClient } from './openapi-reactions.ts';
import { PricingCatalog } from './pricing.ts';
import {
  createLarkReactionClient,
  MessageReactionTracker,
  type TurnEndOutcome,
} from './reactions.ts';
import { installReminderGuard } from './reminder.ts';
import { RestartRecoveryScheduler, type SessionPersistenceLike } from './restart-recovery.ts';
import { type ConnectionLike, registerRoutes, type WebServerLike } from './routes.ts';
import { backfillSessionFromDisk } from './session-log-backfill.ts';
import { SessionManager } from './sessions.ts';
import { StateStore } from './state.ts';
import { buildNotifyTool } from './tools.ts';
import {
  formatMetricsBlock,
  type NotifyMetricsBlock,
  TurnMetricsCollector,
} from './turn-metrics.ts';
import type { Agent, Context } from './types.ts';
import { describeError } from './utils.ts';
import { WorkspaceSelection } from './workspace.ts';

export { Config } from './config.ts';

/** 插件名，与 cordis.patch.yml 的 id 一致。 */
export const name = PLUGIN_LABEL;

/** 需要宿主注入的服务。 */
export const inject = ['tools', 'agents', 'webServer', 'workspaceRegistry'];

/**
 * 插件启用时调用：读取配置、装配服务、注册工具与路由、启动鉴权检查。
 * 配置字段均为热重载引用，保存后更新配置并重新检测。
 */
const BACKFILL_EMPTY_RETRY_MS = 3_000;
const FOOTER_BACKFILL_TIMEOUT_MS = 1_500;

/** 等待异步任务完成，超时后静默放行而不取消后台任务。 */
async function waitWithTimeout(task: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      task,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 从注入到 Dispatch 本轮的消息中提取 `<task_session_message>` 上报来源的 workerId。
 * 兼容真实 XML 属性 `taskid`（`blocks.ts` 权威格式）以及历史/别名 `task_id` / `worker_id`。
 */
export function extractReportWorkerIds(message: unknown): string[] {
  const ids: string[] = [];
  const scanText = (text: string): void => {
    for (const match of text.matchAll(
      /<task_session_message\b[^>]*(?:taskid|task_id|worker_id)=["']([^"']+)["'][^>]*>/gi,
    )) {
      const id = match[1]?.trim();
      if (id !== undefined && id !== '') ids.push(id);
    }
  };
  const record =
    typeof message === 'object' && message !== null
      ? (message as Record<string, unknown>)
      : undefined;
  const content = record?.['content'];
  if (typeof content === 'string') {
    scanText(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'object' && part !== null) {
        const text = (part as Record<string, unknown>)['text'];
        if (typeof text === 'string') scanText(text);
      }
    }
  }
  return ids;
}

export function apply(ctx: Context, config?: unknown): void {
  let current: Readonly<PluginConfig> = readConfig(config);
  ctx.logger.info(`[${PLUGIN_LABEL}] apply`);

  const store = new StateStore(statePath());
  const cardIndex = new CardIndexStore(cardIndexPath());
  const initialLogDir = logDirForWorkspace(current.workspaceRoot);
  const observability = new ObservabilityLogger({
    ...(initialLogDir === undefined ? {} : { logDir: initialLogDir }),
    isDispatchSession: (sessionId) => store.current.sessionId === sessionId,
  });
  const pricing = new PricingCatalog();
  pricing.maybeRefresh();
  const backfillPromises = new Map<string, Promise<void>>();
  const backfillRetryAfter = new Map<string, number>();
  const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const turnReportWorkers = new Map<string, Set<string>>();
  let scheduleIncrementalPersist: (sessionId: string) => void = () => undefined;

  const metrics = new TurnMetricsCollector({
    pricing,
    isDispatchSession: (sessionId) => store.current.sessionId === sessionId,
    onAssistantMessage: (sessionId) => scheduleIncrementalPersist(sessionId),
  });
  ctx.effect(
    () => () => {
      for (const timer of persistTimers.values()) clearTimeout(timer);
      persistTimers.clear();
      turnReportWorkers.clear();
      backfillRetryAfter.clear();
    },
    `${PLUGIN_LABEL}: metrics incremental persist`,
  );

  /**
   * 单飞异步从 `session.v4.jsonl.zstd` 回填权威历史累计花费、轮次与最近一轮完整快照（按 firstLiveEventTime 截断防双算）。
   * 若磁盘日志尚未 flush 或暂未找到，不永久锁死 `backfilled`，仅设置短冷却以便后续重试。
   */
  const ensureBackfilled = (sessionId: string, isDispatch: boolean): Promise<void> => {
    if (metrics.isBackfilled(sessionId)) return Promise.resolve();
    const existing = backfillPromises.get(sessionId);
    if (existing !== undefined) return existing;
    const retryAfter = backfillRetryAfter.get(sessionId);
    if (retryAfter !== undefined && Date.now() < retryAfter) return Promise.resolve();
    const cutoffTimeMs = metrics.firstLiveEventTime(sessionId);
    const task = backfillSessionFromDisk(sessionId, {
      pricing,
      isDispatch,
      ...(cutoffTimeMs === undefined ? {} : { cutoffTimeMs }),
    })
      .then((backfill) => {
        if (backfill !== undefined) {
          backfillRetryAfter.delete(sessionId);
          metrics.applyBackfill(sessionId, backfill);
          // 权威历史回填完成后异步触发一次防抖落盘，防止崩溃后旧台账落后于磁盘日志。
          scheduleIncrementalPersist(sessionId);
        } else {
          backfillRetryAfter.set(sessionId, Date.now() + BACKFILL_EMPTY_RETRY_MS);
        }
      })
      .catch(() => {
        backfillRetryAfter.set(sessionId, Date.now() + BACKFILL_EMPTY_RETRY_MS);
      })
      .finally(() => {
        backfillPromises.delete(sessionId);
      });
    backfillPromises.set(sessionId, task);
    return task;
  };

  void store.load().then((state) => {
    if (state.sessionId !== null) {
      observability.markDispatchSession(state.sessionId);
      if (state.dispatchMetrics !== undefined) {
        metrics.hydrateSession(state.sessionId, state.dispatchMetrics);
      }
      // 后台预热 Dispatch 历史日志回填，避免重启后首张飞书卡片同步阻塞等待解压。
      void ensureBackfilled(state.sessionId, true);
    }
  });
  ctx.effect(
    () => observability.attachCordisLogger(ctx.logger),
    `${PLUGIN_LABEL}: observability logger`,
  );
  ctx.effect(() => () => observability.dispose(), `${PLUGIN_LABEL}: observability`);
  if (observability.currentLogDir !== undefined) {
    observability.emit({
      level: 'info',
      source: 'system',
      event: 'system.boot',
      ok: true,
      data: {
        node: process.version,
        logDir: observability.currentLogDir,
        retentionDays: LOG_RETENTION_DAYS,
        workspaceRoot: current.workspaceRoot,
      },
    });
  }

  const cli = new LarkCli();
  const reactionTransport = createHybridReactionClient({
    fallback: createLarkReactionClient(() => cli),
    logger: ctx.logger,
  });
  ctx.logger.info(
    `[${PLUGIN_LABEL}] cli=${resolveNativeLarkCli() ?? cli.command.file} reactions=${reactionTransport.mode} (${reactionTransport.detail})`,
  );
  const reactions = new MessageReactionTracker({
    client: reactionTransport.client,
    logger: ctx.logger,
    onEvent: (event) => observability.recordReactionEvent(event),
  });
  ctx.effect(() => () => reactions.dispose(), `${PLUGIN_LABEL}: message reactions`);
  let lastStage = '';

  const sessions = new SessionManager({
    ctx,
    store,
    getConfig: () => current,
    logger: ctx.logger,
  });

  // 上报路径在调度会话缺失时复用桥接会话的创建流程。
  ctx.effect(
    () =>
      ctx.provide('larkBridgeSessions', {
        ensureDispatchSession: (workspaceRoot: string) =>
          sessions.ensureDispatchSession(workspaceRoot),
      }),
    `${PLUGIN_LABEL}: bridge sessions`,
  );

  const uninstallReminder = installReminderGuard({ ctx, sessions, logger: ctx.logger });
  ctx.effect(() => () => uninstallReminder(), `${PLUGIN_LABEL}: reminder guard`);

  const selection = new WorkspaceSelection({
    getWorkspaceRoot: () => current.workspaceRoot,
    getRegistry: () => ctx.get('workspaceRegistry') as WorkspaceRegistry | undefined,
  });

  let bridge!: EventBridge;
  let reconcile!: () => Promise<void>;
  const auth = new AuthManager({
    getCli: () => cli,
    logger: ctx.logger,
    onChange: (snapshot: AuthSnapshot) => {
      const state = snapshot.ready ? 'ready' : `${snapshot.cli}/${snapshot.bot}/${snapshot.user}`;
      if (state !== lastStage) {
        lastStage = state;
        ctx.logger.info(`[${PLUGIN_LABEL}] auth state: ${state}`);
        observability.emit({
          level: 'info',
          source: 'bridge',
          event: 'auth.state',
          data: { state, ready: snapshot.ready },
        });
      }
      if (!snapshot.ready) bridge.stop();
      void reconcile();
    },
  });

  bridge = new EventBridge({
    getCli: () => cli,
    getAuth: () => auth.current,
    getWorkspaceReady: () => selection.valid,
    store,
    sessions,
    logger: ctx.logger,
    reactions,
    onEvent: (event) => observability.recordBridgeEvent(event),
    lookupCard: (messageId) => cardIndex.lookup(messageId),
    resolveThreadWorker: async (query) => {
      const task = await findTaskByThreadOrRoot({
        ...(query.threadId === '' ? {} : { threadId: query.threadId }),
        ...(query.rootId === '' ? {} : { rootId: query.rootId }),
      });
      if (task === undefined) return undefined;
      if (task.archived !== true && query.threadId !== '' && task.threadId !== query.threadId) {
        const service = ctx.get('larkSuperAgent') as LarkSuperAgentService | undefined;
        if (service !== undefined) {
          try {
            await service.updateTask({ taskId: task.id, threadId: query.threadId });
          } catch (error) {
            ctx.logger.warn(
              `[${PLUGIN_LABEL}] failed to backfill threadId for task ${task.id}: ${describeError(error)}`,
            );
          }
        }
      }
      return {
        id: task.id,
        ...(task.title === undefined ? {} : { title: task.title }),
        ...(task.archived === true ? { archived: true } : {}),
      };
    },
  });

  const restartRecovery = new RestartRecoveryScheduler({
    getCli: () => cli,
    isReady: () => auth.current.ready,
    getDispatchSessionId: () => store.current.sessionId,
    getPersistence: () => ctx.get('sessionPersistence') as SessionPersistenceLike | undefined,
    isAgentRunning: (sessionId) => ctx.agents?.get(SessionId(sessionId))?.status === 'running',
    isSessionArchived: (sessionId) => {
      const registry = ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined;
      return registry?.archivedSessionIds?.includes(sessionId) === true;
    },
    readTasks: async () => {
      const service = ctx.get('larkSuperAgent') as LarkSuperAgentService | undefined;
      if (service === undefined) return [];
      const { tasks } = await service.taskLogContext();
      return tasks;
    },
    markTaskFailed: async (taskId) => {
      const service = ctx.get('larkSuperAgent') as LarkSuperAgentService | undefined;
      await service?.updateTask({ taskId, status: 'failed' });
    },
    logger: ctx.logger,
  });
  ctx.effect(() => () => restartRecovery.dispose(), `${PLUGIN_LABEL}: restart recovery`);

  const autoArchiver = new AutoArchiveScheduler({
    getIdleHours: () => current.autoArchiveIdleHours,
    getDispatchSessionId: () => store.current.sessionId,
    readTasks: async () => {
      const service = ctx.get('larkSuperAgent') as LarkSuperAgentService | undefined;
      if (service === undefined) return [];
      const { tasks } = await service.taskLogContext();
      return tasks;
    },
    isSessionBusy: (sessionId) => {
      if (ctx.agents?.get(SessionId(sessionId))?.status === 'running') return true;
      const service = ctx.get('larkSuperAgent') as LarkSuperAgentService | undefined;
      return service?.isSessionBusy?.(sessionId) === true;
    },
    archiveSilently: async (taskId, sessionId) => {
      const service = ctx.get('larkSuperAgent') as LarkSuperAgentService | undefined;
      if (typeof service?.archiveTaskSilently !== 'function') {
        throw new Error('larkSuperAgent.archiveTaskSilently is unavailable');
      }
      await service.archiveTaskSilently(taskId, sessionId);
    },
    logger: ctx.logger,
  });
  autoArchiver.start();
  ctx.effect(() => () => autoArchiver.stop(), `${PLUGIN_LABEL}: auto archive`);

  reconcile = async (): Promise<void> => {
    if (!auth.current.ready) bridge.stop();
    const result = await selection.resolve();
    if (result.current) {
      bridge.sync(auth.current);
      if (auth.current.ready) restartRecovery.schedule();
    }
  };

  const isBridgeAgent = async (agent: Agent): Promise<boolean> => {
    try {
      return await sessions.isBridgeSession(agent.session);
    } catch {
      return false;
    }
  };
  const webGuiSessionUrl = (sessionId: string): string | undefined => {
    const server = ctx.get('webServer') as { readonly url?: unknown } | undefined;
    const rawBase =
      typeof server?.url === 'string' && server.url.trim() !== ''
        ? server.url.trim()
        : typeof process.env['DSH_WEB_URL'] === 'string' && process.env['DSH_WEB_URL'].trim() !== ''
          ? process.env['DSH_WEB_URL'].trim()
          : undefined;
    if (rawBase === undefined) return undefined;
    return `${rawBase.replace(/\/+$/, '')}/?session=${encodeURIComponent(sessionId)}`;
  };
  /** 从活跃 Agent 实例同步模型与推理级别（兜底重启后尚未触发新 request/header 的会话）。 */
  const syncLiveAgentModel = (sessionId: string): void => {
    const agent = ctx.agents?.get(SessionId(sessionId)) as
      | { model?: { current?: () => { model?: string; reasoningEffort?: string } | undefined } }
      | undefined;
    const currentSelection =
      typeof agent?.model?.current === 'function' ? agent.model.current() : undefined;
    if (currentSelection !== undefined) {
      metrics.recordModelSelection(sessionId, currentSelection, false);
    }
  };

  /** 将指定会话的权威遥测基线持久化到 state.json（Dispatch）或台账（Worker）。 */
  const persistSessionMetricsNow = async (sessionId: string): Promise<void> => {
    syncLiveAgentModel(sessionId);
    const persistWorker = async (): Promise<boolean> => {
      const service = ctx.get('larkSuperAgent') as Partial<LarkSuperAgentService> | undefined;
      if (typeof service?.managedTask !== 'function' || typeof service?.updateTask !== 'function') {
        return false;
      }
      const task = await service.managedTask(sessionId);
      if (task === undefined) return false;
      metrics.hydrateSession(sessionId, task);
      const persisted = metrics.persistedMetrics(sessionId);
      if (persisted === undefined) return true;
      await service.updateTask({ taskId: task.id, ...persisted });
      return true;
    };
    if (store.current.sessionId !== null && sessionId !== store.current.sessionId) {
      await persistWorker().catch(() => undefined);
      return;
    }
    if (store.current.sessionId === null) {
      const handledByWorker = await persistWorker().catch(() => false);
      if (handledByWorker) return;
    }
    try {
      const state = await store.load();
      if (state.sessionId !== sessionId) {
        await persistWorker();
        return;
      }
      if (state.dispatchMetrics !== undefined) {
        metrics.hydrateSession(sessionId, state.dispatchMetrics);
      }
      const persisted = metrics.persistedMetrics(sessionId);
      if (persisted === undefined) return;
      await store.patch({ dispatchMetrics: persisted });
    } catch {
      await persistWorker().catch(() => undefined);
    }
  };

  /** 按 `assistant/message` 触发 2s 防抖增量落盘，防止崩溃/重启蒸发正在执行轮次的费用。 */
  scheduleIncrementalPersist = (sessionId: string): void => {
    const existing = persistTimers.get(sessionId);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      persistTimers.delete(sessionId);
      void persistSessionMetricsNow(sessionId).catch(() => undefined);
    }, 2_000);
    persistTimers.set(sessionId, timer);
  };

  /**
   * 卡片尾部遥测唯一渲染入口：4 种场景（Worker 上报转达、Topic 内 Dispatch 直回、
   * 外层 P2P Dispatch 回复、派单回执）100% 走同一段逻辑，产出完全一致的 2 行 + 可展开纯值详情。
   */
  const renderSessionFooter = async (
    sessionId: string | undefined,
    knownWorker?: ResolvedTask,
  ): Promise<NotifyMetricsBlock | undefined> => {
    if (sessionId === undefined || sessionId === '') return undefined;
    pricing.maybeRefresh();
    const isDispatch = store.current.sessionId === sessionId;
    let worker = knownWorker?.sessionId === sessionId ? knownWorker : undefined;
    if (isDispatch) {
      if (!metrics.isHydrated(sessionId) && store.current.dispatchMetrics !== undefined) {
        metrics.hydrateSession(sessionId, store.current.dispatchMetrics);
      }
    } else {
      if (worker === undefined) {
        const service = ctx.get('larkSuperAgent') as Partial<LarkSuperAgentService> | undefined;
        if (typeof service?.managedTask === 'function') {
          try {
            const found = await service.managedTask(sessionId);
            if (found !== undefined) {
              worker = {
                id: found.id,
                sessionId: found.sessionId,
                title: found.title ?? '',
                ...(found.workspaceId === undefined || found.workspaceId === null
                  ? {}
                  : { workspaceId: found.workspaceId }),
                ...(found.rootMessageId === undefined
                  ? {}
                  : { rootMessageId: found.rootMessageId }),
                ...(found.threadId === undefined ? {} : { threadId: found.threadId }),
                ...(found.turns === undefined ? {} : { turns: found.turns }),
                ...(found.cumulativeCostCny === undefined
                  ? {}
                  : { cumulativeCostCny: found.cumulativeCostCny }),
                ...(found.lastModel === undefined ? {} : { lastModel: found.lastModel }),
                ...(found.lastReasoningEffort === undefined
                  ? {}
                  : { lastReasoningEffort: found.lastReasoningEffort }),
              };
            }
          } catch {
            // 降级继续
          }
        }
      }
      if (worker !== undefined) {
        metrics.hydrateSession(sessionId, worker);
      }
    }
    await waitWithTimeout(ensureBackfilled(sessionId, isDispatch), FOOTER_BACKFILL_TIMEOUT_MS);
    syncLiveAgentModel(sessionId);
    const snap = metrics.snapshot(sessionId);
    if (snap === undefined) return undefined;

    const identity = isDispatch ? 'dispatch' : (worker?.id ?? sessionId);
    const workspaceId = isDispatch
      ? current.workspaceRoot
        ? basename(current.workspaceRoot)
        : undefined
      : worker?.workspaceId;
    const webGuiUrl = webGuiSessionUrl(sessionId);
    return formatMetricsBlock(snap, {
      label: identity,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      sessionId,
      ...(webGuiUrl === undefined ? {} : { webGuiUrl }),
    });
  };

  const notifyTool = buildNotifyTool({
    getCli: () => cli,
    getOwner: () => auth.current.ownerOpenId,
    resolveTask: (taskId) => resolveTask(taskId),
    resolveMetrics: ({ dispatchSessionId, worker, fromWorker }) => {
      // 归属解耦：仅当显式声明 from_worker=true，或本轮 Dispatch 确由该 Worker 的
      // <task_session_message> 触发且未显式关闭 from_worker 时，归属 Worker；其余一律归属 Dispatch。
      const isWorkerReport =
        worker !== undefined &&
        (fromWorker === true ||
          (fromWorker !== false &&
            dispatchSessionId !== undefined &&
            turnReportWorkers.get(dispatchSessionId)?.has(worker.id) === true));
      if (isWorkerReport && worker !== undefined) {
        return renderSessionFooter(worker.sessionId, worker);
      }
      return renderSessionFooter(dispatchSessionId);
    },
    isBridgeAgent,
    onCardSent: (messageId, meta) => cardIndex.record(messageId, meta),
    onDelivered: (sessionId) => reactions.onReplied(sessionId),
    onRootMessageGone: async (taskId, sessionId, reason) => {
      const service = ctx.get('larkSuperAgent') as LarkSuperAgentService | undefined;
      const registry = ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined;
      ctx.logger.warn(
        `[${PLUGIN_LABEL}] root message gone for task ${taskId} (session ${sessionId}): ${reason}; ending task and archiving session`,
      );
      if (service !== undefined) {
        try {
          await service.endTask(taskId, 'cancelled');
        } catch (error) {
          ctx.logger.warn(
            `[${PLUGIN_LABEL}] endTask(${taskId}) after root message gone failed: ${describeError(error)}`,
          );
        }
      }
      if (typeof registry?.archiveSession === 'function') {
        try {
          await registry.archiveSession(sessionId, { stopActivity: true });
        } catch (error) {
          ctx.logger.warn(
            `[${PLUGIN_LABEL}] archiveSession(${sessionId}) after root message gone failed: ${describeError(error)}`,
          );
        }
      }
    },
  });
  const unregisterTool = ctx.tools.register(notifyTool, {
    when: ({ agent }) => isBridgeAgent(agent),
  });
  ctx.effect(() => () => unregisterTool(), `${PLUGIN_LABEL}: notify tool`);

  const DISPATCH_TOOLS = new Set([
    'worker_create',
    'worker_send',
    'session_create',
    'session_send',
  ]);
  ctx.on('agent/pre-step', async (payload, next) => {
    const { agent } = payload;
    const preSessionId = agent.session?.id;
    const modelSelection = (
      payload as { modelSelection?: { model?: unknown; reasoningEffort?: unknown } }
    ).modelSelection;
    if (typeof preSessionId === 'string' && preSessionId !== '' && modelSelection !== undefined) {
      metrics.recordModelSelection(preSessionId, modelSelection);
    }
    const decision = await next();
    if (decision.kind === 'reject') return decision;
    const sessionId = agent.session?.id;
    if (typeof sessionId !== 'string' || sessionId === '') return decision;
    for (const message of decision.messages) {
      for (const messageId of larkMessageIdsOf(message)) {
        reactions.onProcessing(messageId, sessionId);
      }
      const lastCreatedAt = larkLastCreatedAtOf(message);
      if (lastCreatedAt !== undefined) {
        sessions.recordTurnMessageAt(sessionId, lastCreatedAt);
      }
      for (const reportWorkerId of extractReportWorkerIds(message)) {
        let bucket = turnReportWorkers.get(sessionId);
        if (bucket === undefined) {
          bucket = new Set<string>();
          turnReportWorkers.set(sessionId, bucket);
        }
        bucket.add(reportWorkerId);
      }
    }
    return decision;
  });

  ctx.on('tools/post-execute', (exec, result, next) => {
    if (!result.isError && DISPATCH_TOOLS.has(exec.name)) {
      const sessionId = exec.agent?.session?.id;
      if (typeof sessionId === 'string' && sessionId !== '') {
        reactions.onDispatched(sessionId);
      }
      const valueObj =
        typeof result.value === 'object' && result.value !== null && !Array.isArray(result.value)
          ? (result.value as Record<string, unknown>)
          : undefined;
      const workerSessionId =
        typeof valueObj?.['sessionId'] === 'string' ? valueObj['sessionId'] : undefined;
      if (workerSessionId !== undefined) {
        syncLiveAgentModel(workerSessionId);
      }
      const receipt = extractDispatchReceipt(
        exec.name,
        exec.arguments,
        result.value,
        workerSessionId === undefined ? 0 : metrics.turnCount(workerSessionId),
        workerSessionId === undefined ? undefined : metrics.lastModel(workerSessionId),
        workerSessionId === undefined ? false : metrics.isRunning(workerSessionId),
        workerSessionId === undefined ? undefined : metrics.lastReasoningEffort(workerSessionId),
      );
      if (receipt !== undefined) {
        const dispatchId =
          typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined;
        void renderSessionFooter(dispatchId)
          .then((footerMetrics) =>
            sendDispatchReceipt(
              {
                getCli: () => cli,
                getOwner: () => auth.current.ownerOpenId,
                resolveTask: (id) => resolveTask(id),
                bindRoot: async (taskId, rootMessageId) => {
                  const service = ctx.get('larkSuperAgent') as LarkSuperAgentService | undefined;
                  if (!service) throw new Error('larkSuperAgent unavailable');
                  await service.updateTask({ taskId, rootMessageId });
                },
                onCardSent: (messageId, meta) => cardIndex.record(messageId, meta),
              },
              receipt,
              footerMetrics,
            ),
          )
          .catch((error) => {
            ctx.logger.warn(
              `[${PLUGIN_LABEL}] failed to send dispatch receipt for ${receipt.workerId}: ${describeError(error)}`,
            );
          });
      }
    }
    return next();
  });

  ctx.on('session/event', (session, event) => {
    const sessionId = session.id;
    if (typeof sessionId !== 'string' || sessionId === '') return;
    observability.recordSessionEvent(sessionId, event);
    metrics.recordEvent(sessionId, event);
    const record = event as { readonly type?: unknown; readonly data?: unknown };
    const data =
      typeof record.data === 'object' && record.data !== null
        ? (record.data as Record<string, unknown>)
        : undefined;
    if (record.type === 'turn/start') {
      reactions.onTurnStart(sessionId);
      // 轮次开始时后台静默预热历史日志回填，避免发卡阶段才首次扫盘解压。
      void ensureBackfilled(sessionId, store.current.sessionId === sessionId);
      if (!metrics.isHydrated(sessionId)) {
        const hydrateWorker = (): void => {
          const service = ctx.get('larkSuperAgent') as Partial<LarkSuperAgentService> | undefined;
          if (typeof service?.managedTask === 'function') {
            void service
              .managedTask(sessionId)
              .then((task) => {
                if (task !== undefined) metrics.hydrateSession(sessionId, task);
              })
              .catch(() => undefined);
          }
        };
        if (store.current.sessionId !== null && sessionId === store.current.sessionId) {
          if (store.current.dispatchMetrics !== undefined) {
            metrics.hydrateSession(sessionId, store.current.dispatchMetrics);
          }
        } else {
          hydrateWorker();
          if (store.current.sessionId === null) {
            void store
              .load()
              .then((state) => {
                if (state.sessionId === sessionId && state.dispatchMetrics !== undefined) {
                  metrics.hydrateSession(sessionId, state.dispatchMetrics);
                }
              })
              .catch(() => undefined);
          }
        }
      }
      return;
    }
    if (record.type !== 'turn/end') return;
    const reason =
      typeof data?.reason === 'object' && data.reason !== null
        ? (data.reason as Record<string, unknown>)
        : undefined;
    const kind = typeof reason?.kind === 'string' ? reason.kind : '';
    const outcome: TurnEndOutcome =
      kind === 'completed' ? 'completed' : kind === 'error' ? 'error' : 'aborted';
    sessions.clearTurnAnchor(sessionId);
    reactions.onTurnEnd(sessionId, outcome);
    turnReportWorkers.delete(sessionId);
    const pendingTimer = persistTimers.get(sessionId);
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      persistTimers.delete(sessionId);
    }
    void persistSessionMetricsNow(sessionId).catch(() => undefined);
  });

  ctx.on('workspace/session-archived', (payload) => {
    const sessionId =
      typeof payload === 'object' && payload !== null
        ? (payload as { readonly sessionId?: unknown }).sessionId
        : undefined;
    if (typeof sessionId === 'string' && sessionId !== '') {
      observability.recordSessionArchived(sessionId);
      reactions.onSessionArchived(sessionId);
    }
  });

  let disposeRoutes: (() => void) | undefined;
  const webServer = ctx.get('webServer') as WebServerLike | undefined;
  if (webServer === undefined) {
    ctx.logger.warn(`[${PLUGIN_LABEL}] webServer is unavailable; the auth UI has no data source`);
  } else {
    const connection = ctx.get('connection') as ConnectionLike | undefined;
    disposeRoutes = registerRoutes({
      webServer,
      ...(connection === undefined ? {} : { connection }),
      auth,
      logger: ctx.logger,
      readActiveTasks: () => readActiveTasks(),
    });
  }
  ctx.effect(() => () => disposeRoutes?.(), `${PLUGIN_LABEL}: routes`);

  const runCheck = (): void => {
    void auth
      .check()
      .then((snapshot) => {
        if (!snapshot.ready && snapshot.detail !== undefined) {
          ctx.logger.warn(`[${PLUGIN_LABEL}] auth check: ${snapshot.detail}`);
        }
      })
      .catch((error: unknown) => {
        ctx.logger.warn(`[${PLUGIN_LABEL}] auth check failed: ${describeError(error)}`);
      });
  };

  runCheck();
  void store
    .load()
    .then((state) => {
      if (state.sessionId !== null && state.dispatchMetrics !== undefined) {
        metrics.hydrateSession(state.sessionId, state.dispatchMetrics);
      }
    })
    .catch(() => undefined);

  ctx.on('domain/changed', (change) => {
    if (!selection.invalidate(change)) return;
    void reconcile();
  });

  ctx.on('loader/volatile-update', () => {
    try {
      const next = readConfig(config);
      current = next;
      observability.setLogDir(logDirForWorkspace(next.workspaceRoot));
      selection.reset();
      void reconcile();
      ctx.logger.info(`[${PLUGIN_LABEL}] config updated`);
      runCheck();
    } catch (error) {
      ctx.logger.warn(`[${PLUGIN_LABEL}] config update ignored: ${String(error)}`);
    }
  });

  ctx.effect(() => () => bridge.stop(), `${PLUGIN_LABEL}: event bridge`);
}
