/**
 * 插件入口：导出宿主约定的 name、inject、apply 与 Config。
 * 装配鉴权、事件桥、会话、通知工具与浏览器路由。
 */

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
import { findTaskByThreadOrRoot, readActiveTasks, resolveTask } from './notify-tasks.ts';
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
import { SessionManager } from './sessions.ts';
import { StateStore } from './state.ts';
import { buildNotifyTool } from './tools.ts';
import { formatMetricsBlock, TurnMetricsCollector } from './turn-metrics.ts';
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
  const metrics = new TurnMetricsCollector({
    pricing,
    isDispatchSession: (sessionId) => store.current.sessionId === sessionId,
  });
  void store.load().then((state) => {
    if (state.sessionId !== null) observability.markDispatchSession(state.sessionId);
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
  const notifyTool = buildNotifyTool({
    getCli: () => cli,
    getOwner: () => auth.current.ownerOpenId,
    resolveTask: (taskId) => resolveTask(taskId),
    resolveMetrics: ({ dispatchSessionId, worker }) => {
      pricing.maybeRefresh();
      if (worker !== undefined) {
        metrics.hydrateSession(worker.sessionId, worker);
        syncLiveAgentModel(worker.sessionId);
        const snap = metrics.snapshot(worker.sessionId);
        if (snap === undefined) return undefined;
        const statusLabel =
          worker.archived === true
            ? '已归档'
            : snap.endReason === undefined
              ? '执行中'
              : snap.endReason === 'completed'
                ? '待命'
                : '异常';
        const webGuiUrl = webGuiSessionUrl(worker.sessionId);
        return formatMetricsBlock(snap, {
          workerId: worker.id,
          statusLabel,
          ...(worker.workspaceId === undefined ? {} : { workspaceId: worker.workspaceId }),
          sessionId: worker.sessionId,
          ...(webGuiUrl === undefined ? {} : { webGuiUrl }),
        });
      }
      if (dispatchSessionId !== undefined) {
        if (
          !metrics.isHydrated(dispatchSessionId) &&
          store.current.sessionId === dispatchSessionId &&
          store.current.dispatchMetrics !== undefined
        ) {
          metrics.hydrateSession(dispatchSessionId, store.current.dispatchMetrics);
        }
        syncLiveAgentModel(dispatchSessionId);
        const snap = metrics.snapshot(dispatchSessionId);
        if (snap === undefined) return undefined;
        const webGuiUrl = webGuiSessionUrl(dispatchSessionId);
        return formatMetricsBlock(snap, {
          label: 'dispatch',
          sessionId: dispatchSessionId,
          ...(webGuiUrl === undefined ? {} : { webGuiUrl }),
        });
      }
      return undefined;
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
        void sendDispatchReceipt(
          {
            getCli: () => cli,
            getOwner: () => auth.current.ownerOpenId,
            resolveTask: (id) => resolveTask(id),
            onCardSent: (messageId, meta) => cardIndex.record(messageId, meta),
          },
          receipt,
        ).catch((error) => {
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
        if (store.current.sessionId === null || sessionId === store.current.sessionId) {
          void store
            .load()
            .then((state) => {
              if (state.sessionId === sessionId) {
                if (state.dispatchMetrics !== undefined) {
                  metrics.hydrateSession(sessionId, state.dispatchMetrics);
                }
              } else {
                hydrateWorker();
              }
            })
            .catch(() => hydrateWorker());
        } else {
          hydrateWorker();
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
    syncLiveAgentModel(sessionId);
    const persistWorkerMetrics = (): void => {
      const service = ctx.get('larkSuperAgent') as Partial<LarkSuperAgentService> | undefined;
      if (typeof service?.managedTask === 'function' && typeof service?.updateTask === 'function') {
        const updateTask = service.updateTask.bind(service);
        void service
          .managedTask(sessionId)
          .then((task) => {
            if (task === undefined) return;
            // 先确保历史基线已回填（幂等），防止快轮次/报错轮次早于 turn/start 读盘完成而覆盖历史累计值。
            metrics.hydrateSession(sessionId, task);
            const persisted = metrics.persistedMetrics(sessionId);
            if (persisted === undefined) return;
            return updateTask({ taskId: task.id, ...persisted });
          })
          .catch(() => undefined);
      }
    };
    if (store.current.sessionId === null || sessionId === store.current.sessionId) {
      void store
        .load()
        .then((state) => {
          if (state.sessionId !== sessionId) {
            persistWorkerMetrics();
            return;
          }
          if (state.dispatchMetrics !== undefined) {
            metrics.hydrateSession(sessionId, state.dispatchMetrics);
          }
          const persisted = metrics.persistedMetrics(sessionId);
          if (persisted === undefined) return;
          return store.patch({ dispatchMetrics: persisted });
        })
        .catch(() => undefined);
    } else {
      persistWorkerMetrics();
    }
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
