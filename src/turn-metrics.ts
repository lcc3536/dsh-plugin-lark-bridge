/**
 * 确定性运行指标采集与渲染器：监听 DSH `session/event`，按与 `dsh-session-stats` 相同的口径
 * 实时折叠单轮及会话累计指标，生成飞书卡片/气泡底部的极简脚注、异常高亮与可折叠执行详情。
 */
import { basename } from 'node:path';
import { formatCny, type PricingCatalog, type TokenUsageLike } from './pricing.ts';

/** 单个工具调用统计。 */
export interface ToolStatEntry {
  readonly name: string;
  readonly count: number;
  readonly errors: number;
}

/** 单个工具错误汇总。 */
export interface ToolErrorEntry {
  readonly name: string;
  readonly count: number;
}

/** 单轮运行指标快照（Worker 或 Dispatch 通用）。 */
export interface TurnMetricsSnapshot {
  readonly sessionId: string;
  readonly role: 'worker' | 'dispatch';
  readonly turn: number;
  readonly model?: string;
  readonly reasoningEffort?: string;
  /** 本轮所有步累计总输入 Token（未命中 + 缓存读 + 缓存写）。 */
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  /** 缓存命中率（0~1），`inputTokens > 0` 时存在。 */
  readonly cacheHitRate?: number;
  /** 本轮人民币费用（¥），模型已定价时存在。 */
  readonly costCny?: number;
  /** 本轮是否存在未收录单价的模型步骤。 */
  readonly hasUnpricedStep?: boolean;
  /** 会话累计人民币费用（¥），至少有一步已定价时存在。 */
  readonly cumulativeCostCny?: number;
  /** 会话累计中是否存在未收录单价的模型步骤。 */
  readonly hasUnpricedCumulative?: boolean;
  readonly durationMs: number;
  readonly steps: number;
  readonly llmMs: number;
  /** 并发去重后的工具墙钟总耗时（毫秒）。 */
  readonly toolMs: number;
  readonly toolCallCount: number;
  readonly topTools: readonly ToolStatEntry[];
  readonly toolErrors: readonly ToolErrorEntry[];
  readonly llmRetries: number;
  readonly modifiedFiles: readonly string[];
  readonly subagentCount: number;
  /** 最新一步的总输入 Token（上下文占用分子）。 */
  readonly contextTokens?: number;
  /** 路由声明的上下文窗口上限（上下文占用分母）。 */
  readonly contextWindow?: number;
  /** 最新上下文占用百分比（0~100+）。 */
  readonly contextPercent?: number;
  readonly compactedThisTurn: boolean;
  readonly compactionCount: number;
  readonly longContextTriggered: boolean;
  readonly endReason?: string;
}

/** 会话级展示元信息（Dispatch 与 Worker 100% 同构，用于丰富第 2 行脚注与执行详情）。 */
export interface SessionMetricsMeta {
  /** 身份标识：Worker 填 workerId，Dispatch 填 'dispatch'（缺省按 role 推断）。 */
  readonly label?: string;
  /** 兼容旧字段名 workerId；label 未提供时回退使用。 */
  readonly workerId?: string;
  /** 可选状态标签（如 '执行中' / '待命' / '已归档'；Dispatch 可省略）。 */
  readonly statusLabel?: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly webGuiUrl?: string;
}

/** 兼容旧类型名 WorkerMetricsMeta。 */
export type WorkerMetricsMeta = SessionMetricsMeta;

/** 渲染到卡片/气泡底部的结构化指标块。 */
export interface NotifyMetricsBlock {
  /** 第 1 行极简主指标：`model(effort) · in/out · cache% · ¥cost · duration`。 */
  readonly primaryLine: string;
  /** 第 2 行会话与累计账单指标（Dispatch 与 Worker 同构）：`<id> · 第 N 轮 · X steps · ctx Y% · 累计 ¥Z[ · 状态]`。 */
  readonly workerLine?: string;
  /** 异常高亮提示列表（留作信号检测，卡片底部不再额外占位展示，细节归入执行详情）。 */
  readonly anomalies: readonly string[];
  /** 卡片底部默认收起的「执行详情」抽屉 Markdown（仅当有可展示细节时提供）。 */
  readonly detailsMarkdown?: string;
}

interface TimeSpan {
  readonly start: number;
  readonly end: number;
}

interface ActiveTurnState {
  turn: number;
  startTime: number;
  endTime?: number | undefined;
  model?: string | undefined;
  reasoningEffort?: string | undefined;
  stepStartTime?: number | undefined;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  costCny: number;
  hasPricedStep: boolean;
  hasUnpricedStep: boolean;
  steps: number;
  llmMs: number;
  openTools: Map<string, { name: string; startTime: number }>;
  toolSpans: TimeSpan[];
  toolCallCount: number;
  toolCounts: Map<string, number>;
  toolErrors: Map<string, number>;
  llmRetries: number;
  modifiedFiles: Set<string>;
  subagentCount: number;
  contextTokens?: number | undefined;
  compactedThisTurn: boolean;
  longContextTriggered: boolean;
  endReason?: string | undefined;
}

/** 从任务台账或 state.json 持久化并恢复的核心遥测基线。 */
export interface PersistedSessionMetrics {
  readonly turns?: number;
  readonly cumulativeCostCny?: number;
  readonly lastModel?: string;
  readonly lastReasoningEffort?: string;
}

/** 供历史回放器传入的单条会话事件最小结构。 */
export interface SessionEventLike {
  readonly type: string;
  readonly time?: number;
  readonly data?: unknown;
}

/** 从历史 `session.v4.jsonl.zstd` 权威回放产出的会话基线数据。 */
export interface SessionBackfillData {
  readonly turns: number;
  readonly cumulativeCostCny?: number;
  readonly hasCumulativeCost: boolean;
  readonly hasUnpricedCumulative: boolean;
  readonly compactionCount: number;
  readonly contextWindow?: number;
  readonly lastModel?: string;
  readonly lastReasoningEffort?: string;
  readonly lastCompleted?: TurnMetricsSnapshot;
  /** 从历史 `subagent/catalog` 还原的子代理父子拓扑，供重启后继续实时滚存存量子代理费用。 */
  readonly subagentLinks?: readonly { readonly childId: string; readonly parentId: string }[];
}

interface SessionMetricsState {
  turns: number;
  cumulativeCostCny: number;
  hasCumulativeCost: boolean;
  hasUnpricedCumulative: boolean;
  /** 仅记录本进程内通过 live 事件新产生的累计费用，用于异步历史回填完成时精确叠加而不重复计数。 */
  liveCostCny: number;
  liveTurns: number;
  liveCompactions: number;
  /** 本进程首次观测到该会话实时计费/轮次事件的时间戳（epoch ms），供历史回填截断防双算。 */
  firstLiveEventTime?: number | undefined;
  hydrated?: boolean | undefined;
  backfilled?: boolean | undefined;
  /** 是否已从 DSH `turn/start` 观测到会话级权威 `data.turn` 编号。 */
  hasExplicitTurn?: boolean | undefined;
  compactionCount: number;
  contextWindow?: number | undefined;
  lastModel?: string | undefined;
  lastReasoningEffort?: string | undefined;
  active?: ActiveTurnState | undefined;
  lastCompleted?: TurnMetricsSnapshot | undefined;
}

const MAX_MODIFIED_FILES = 12;
const TOP_TOOLS_LIMIT = 3;
const INTERNAL_NOISE_TOOLS = new Set(['send_report']);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function positiveNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonNegNum(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** 合并重叠时间区间并计算并集总时长（毫秒），避免并发工具调用累加虚高。 */
export function mergeSpansMs(spans: readonly TimeSpan[]): number {
  if (spans.length === 0) return 0;
  const sorted = [...spans]
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (sorted.length === 0) return 0;
  let total = 0;
  let curStart = sorted[0]!.start;
  let curEnd = sorted[0]!.end;
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i]!;
    if (next.start <= curEnd) {
      if (next.end > curEnd) curEnd = next.end;
    } else {
      total += curEnd - curStart;
      curStart = next.start;
      curEnd = next.end;
    }
  }
  total += curEnd - curStart;
  return total;
}

/** 格式化 Token 数量（如 `950`、`18.4k`、`1.2M`）。 */
export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count < 1_000) return String(Math.round(count));
  if (count < 1_000_000) {
    const k = count / 1_000;
    return k >= 100 ? `${Math.round(k)}k` : `${k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  const m = count / 1_000_000;
  return `${m.toFixed(2).replace(/\.?0+$/, '')}M`;
}

/** 格式化时长（如 `320ms`、`14.2s`、`2m 15s`）。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0.0s';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const remSec = Math.round(seconds % 60);
  return remSec === 0 ? `${mins}m` : `${mins}m${remSec}s`;
}

/** `TurnMetricsCollector` 配置选项。 */
export interface TurnMetricsCollectorOptions {
  readonly pricing: PricingCatalog;
  readonly isDispatchSession?: (sessionId: string) => boolean;
  readonly now?: () => number;
  /** 每次 `assistant/message`（含子代理费用归集）更新会话账单时触发，用于防抖增量落盘。 */
  readonly onAssistantMessage?: (sessionId: string) => void;
}

/**
 * 监听 DSH `session/event`，实时维护每个会话当前与最近一轮的确定性运行指标。
 */
export class TurnMetricsCollector {
  private readonly pricing: PricingCatalog;
  private readonly isDispatchSession: (sessionId: string) => boolean;
  private readonly now: () => number;
  private readonly onAssistantMessage: ((sessionId: string) => void) | undefined;
  private readonly sessions = new Map<string, SessionMetricsState>();
  /** 子代理会话 ID → 直接父会话 ID（由 `subagent/catalog` 维护，用于实时费用归集）。 */
  private readonly childToParent = new Map<string, string>();

  constructor(options: TurnMetricsCollectorOptions) {
    this.pricing = options.pricing;
    this.isDispatchSession = options.isDispatchSession ?? (() => false);
    this.now = options.now ?? (() => Date.now());
    this.onAssistantMessage = options.onAssistantMessage;
  }

  /** 判断会话是否已从持久化台账注入过基线遥测。 */
  isHydrated(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.hydrated === true;
  }

  /** 判断会话是否已完成历史日志文件权威回填。 */
  isBackfilled(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.backfilled === true;
  }

  /** 返回本进程首次观测到该会话实时计费/轮次事件的时间戳（epoch ms），供历史日志回填截断防双算。 */
  firstLiveEventTime(sessionId: string): number | undefined {
    return this.sessions.get(sessionId)?.firstLiveEventTime;
  }

  /** 标记该会话已完成回填尝试（如磁盘尚无日志时避免重复扫描）。 */
  markBackfilled(sessionId: string): void {
    this.ensureSession(sessionId).backfilled = true;
  }

  /**
   * 合并来自 `session.v4.jsonl.zstd` 的权威历史回填结果，同时保留本进程中已经发生的 live 增量，
   * 既彻底消除累计费用偏差与 `0ms` 占位行，又保证并发 live 事件零丢失、零重复叠加。
   */
  applyBackfill(sessionId: string, backfill: SessionBackfillData): void {
    const state = this.ensureSession(sessionId);
    if (state.backfilled === true) return;
    state.backfilled = true;
    state.hydrated = true;

    if (backfill.subagentLinks !== undefined) {
      for (const link of backfill.subagentLinks) {
        if (link.childId !== '' && link.parentId !== '' && link.childId !== link.parentId) {
          this.childToParent.set(link.childId, link.parentId);
        }
      }
    }

    const mergedTurns =
      state.hasExplicitTurn === true
        ? Math.max(state.turns, backfill.turns)
        : Math.max(state.turns, backfill.turns + state.liveTurns);
    state.turns = mergedTurns;

    if (backfill.hasCumulativeCost && backfill.cumulativeCostCny !== undefined) {
      state.cumulativeCostCny = backfill.cumulativeCostCny + state.liveCostCny;
      state.hasCumulativeCost = true;
    }
    if (backfill.hasUnpricedCumulative) {
      state.hasUnpricedCumulative = true;
    }
    state.compactionCount = Math.max(
      state.compactionCount,
      backfill.compactionCount + state.liveCompactions,
    );
    if (state.contextWindow === undefined && backfill.contextWindow !== undefined) {
      state.contextWindow = backfill.contextWindow;
    }
    if (state.lastModel === undefined && backfill.lastModel !== undefined) {
      state.lastModel = backfill.lastModel;
    }
    if (state.lastReasoningEffort === undefined && backfill.lastReasoningEffort !== undefined) {
      state.lastReasoningEffort = backfill.lastReasoningEffort;
    }
    if (state.active !== undefined) {
      state.active.turn = Math.max(state.active.turn, state.turns);
      if (state.active.model === undefined && state.lastModel !== undefined) {
        state.active.model = state.lastModel;
      }
      if (state.active.reasoningEffort === undefined && state.lastReasoningEffort !== undefined) {
        state.active.reasoningEffort = state.lastReasoningEffort;
      }
    }
    if (state.lastCompleted === undefined && backfill.lastCompleted !== undefined) {
      state.lastCompleted = {
        ...backfill.lastCompleted,
        role: this.isDispatchSession(sessionId) ? 'dispatch' : 'worker',
        turn: Math.max(backfill.lastCompleted.turn, state.turns),
        ...(state.hasCumulativeCost ? { cumulativeCostCny: state.cumulativeCostCny } : {}),
        ...(state.hasUnpricedCumulative ? { hasUnpricedCumulative: true } : {}),
      };
    } else if (state.lastCompleted !== undefined) {
      state.lastCompleted = {
        ...state.lastCompleted,
        turn: Math.max(state.lastCompleted.turn, state.turns),
        ...(state.hasCumulativeCost ? { cumulativeCostCny: state.cumulativeCostCny } : {}),
        ...(state.hasUnpricedCumulative ? { hasUnpricedCumulative: true } : {}),
        ...(state.lastCompleted.model === undefined && state.lastModel !== undefined
          ? { model: state.lastModel }
          : {}),
        ...(state.lastCompleted.reasoningEffort === undefined &&
        state.lastReasoningEffort !== undefined
          ? { reasoningEffort: state.lastReasoningEffort }
          : {}),
      };
    }
  }

  /**
   * 用持久化台账中的历史累计值回填会话基线（跨重启/唤醒保留轮次、累计花费与最近模型）。
   * 同一会话仅叠加一次，避免重复回填导致数值翻倍。
   */
  hydrateSession(sessionId: string, persisted: PersistedSessionMetrics): void {
    const state = this.ensureSession(sessionId);
    if (state.hydrated === true) return;
    state.hydrated = true;
    if (
      typeof persisted.turns === 'number' &&
      Number.isInteger(persisted.turns) &&
      persisted.turns > 0
    ) {
      // 若已观测到 DSH 会话级权威 data.turn，则取 max 避免叠加虚高；仅内存从 0 自增时按基线叠加。
      state.turns =
        state.hasExplicitTurn === true
          ? Math.max(state.turns, persisted.turns)
          : state.turns + persisted.turns;
      if (state.active !== undefined) {
        state.active.turn = Math.max(state.active.turn, state.turns);
      }
      if (state.lastCompleted !== undefined) {
        state.lastCompleted = {
          ...state.lastCompleted,
          turn: Math.max(state.lastCompleted.turn, state.turns),
        };
      }
    }
    if (
      typeof persisted.cumulativeCostCny === 'number' &&
      Number.isFinite(persisted.cumulativeCostCny) &&
      persisted.cumulativeCostCny >= 0
    ) {
      state.cumulativeCostCny += persisted.cumulativeCostCny;
      state.hasCumulativeCost = true;
      if (state.lastCompleted !== undefined) {
        state.lastCompleted = {
          ...state.lastCompleted,
          cumulativeCostCny: state.cumulativeCostCny,
        };
      }
    }
    if (typeof persisted.lastModel === 'string' && persisted.lastModel.trim() !== '') {
      if (state.lastModel === undefined) state.lastModel = persisted.lastModel.trim();
      if (state.active !== undefined && state.active.model === undefined) {
        state.active.model = state.lastModel;
      }
      if (state.lastCompleted !== undefined && state.lastCompleted.model === undefined) {
        state.lastCompleted = { ...state.lastCompleted, model: state.lastModel };
      }
    }
    if (
      typeof persisted.lastReasoningEffort === 'string' &&
      persisted.lastReasoningEffort.trim() !== ''
    ) {
      if (state.lastReasoningEffort === undefined) {
        state.lastReasoningEffort = persisted.lastReasoningEffort.trim();
      }
      if (state.active !== undefined && state.active.reasoningEffort === undefined) {
        state.active.reasoningEffort = state.lastReasoningEffort;
      }
      if (state.lastCompleted !== undefined && state.lastCompleted.reasoningEffort === undefined) {
        state.lastCompleted = {
          ...state.lastCompleted,
          reasoningEffort: state.lastReasoningEffort,
        };
      }
    }
  }

  /** 导出当前会话可用于持久化的核心遥测字段。 */
  persistedMetrics(sessionId: string): PersistedSessionMetrics | undefined {
    const state = this.sessions.get(sessionId);
    if (state === undefined) return undefined;
    const out: {
      turns?: number;
      cumulativeCostCny?: number;
      lastModel?: string;
      lastReasoningEffort?: string;
    } = {};
    if (state.turns > 0) out.turns = state.turns;
    if (state.hasCumulativeCost) out.cumulativeCostCny = Number(state.cumulativeCostCny.toFixed(6));
    if (state.lastModel !== undefined) out.lastModel = state.lastModel;
    if (state.lastReasoningEffort !== undefined)
      out.lastReasoningEffort = state.lastReasoningEffort;
    return Object.keys(out).length === 0 ? undefined : out;
  }

  /**
   * 主动同步会话的模型与推理级别（来自 `agent/pre-step.modelSelection`、`agent.model.current()` 等运行时快照）。
   * 仅在未观测到更新值时补全，或用显式新选择覆盖旧值。
   */
  recordModelSelection(
    sessionId: string,
    selection: { readonly model?: unknown; readonly reasoningEffort?: unknown } | undefined,
    overwrite = true,
  ): void {
    if (selection === undefined) return;
    const model = nonEmptyStr(selection.model);
    const effort = nonEmptyStr(selection.reasoningEffort);
    if (model === undefined && effort === undefined) return;
    const state = this.ensureSession(sessionId);
    if (model !== undefined && (overwrite || state.lastModel === undefined)) {
      state.lastModel = model;
      if (state.active !== undefined && (overwrite || state.active.model === undefined)) {
        state.active.model = model;
      }
      if (state.lastCompleted !== undefined && state.lastCompleted.model === undefined) {
        state.lastCompleted = { ...state.lastCompleted, model };
      }
    }
    if (effort !== undefined && (overwrite || state.lastReasoningEffort === undefined)) {
      state.lastReasoningEffort = effort;
      if (state.active !== undefined && (overwrite || state.active.reasoningEffort === undefined)) {
        state.active.reasoningEffort = effort;
      }
      if (state.lastCompleted !== undefined && state.lastCompleted.reasoningEffort === undefined) {
        state.lastCompleted = { ...state.lastCompleted, reasoningEffort: effort };
      }
    }
  }

  /** 消费一条 DSH `session/event`。 */
  recordEvent(sessionId: string, rawEvent: unknown): void {
    const event = asRecord(rawEvent);
    if (event === undefined) return;
    const type = nonEmptyStr(event['type']);
    if (type === undefined) return;
    const time = positiveNum(event['time']) ?? this.now();
    const data = asRecord(event['data']);
    const state = this.ensureSession(sessionId);
    if (
      state.firstLiveEventTime === undefined &&
      (type === 'turn/start' ||
        type === 'step/start' ||
        type === 'assistant/message' ||
        type === 'turn/end' ||
        type === 'compaction/end')
    ) {
      state.firstLiveEventTime = time;
    }

    switch (type) {
      case 'request/context': {
        const capacity = asRecord(data?.['capacity']);
        const cw =
          positiveNum(data?.['contextWindow']) ??
          positiveNum(capacity?.['contextWindow']) ??
          positiveNum(data?.['maxContextTokens']);
        if (cw !== undefined) state.contextWindow = cw;
        return;
      }
      case 'model/selection': {
        this.recordModelSelection(sessionId, {
          model: data?.['model'],
          reasoningEffort: data?.['reasoningEffort'],
        });
        return;
      }
      case 'request/header': {
        const header = asRecord(data?.['header']);
        const config = asRecord(header?.['config']);
        const model = nonEmptyStr(config?.['model']);
        const effort = nonEmptyStr(config?.['reasoningEffort']);
        if (model !== undefined) {
          state.lastModel = model;
          if (state.active !== undefined && state.active.model === undefined) {
            state.active.model = model;
          }
        }
        if (effort !== undefined) {
          state.lastReasoningEffort = effort;
          if (state.active !== undefined) state.active.reasoningEffort = effort;
        }
        return;
      }
      case 'subagent/catalog': {
        const registerChild = (raw: unknown): void => {
          const cid = nonEmptyStr(raw);
          if (cid !== undefined && cid !== sessionId && !this.isAncestorOf(cid, sessionId)) {
            this.childToParent.set(cid, sessionId);
          }
        };
        registerChild(data?.['childId']);
        registerChild(data?.['childSessionId']);
        if (Array.isArray(data?.['agents'])) {
          for (const item of data['agents']) {
            const rec = asRecord(item);
            if (rec !== undefined) {
              registerChild(rec['sessionId'] ?? rec['childId']);
            }
          }
        }
        return;
      }
      case 'turn/start': {
        const explicitTurn = positiveNum(data?.['turn']);
        if (explicitTurn !== undefined) state.hasExplicitTurn = true;
        const turnNum = explicitTurn ?? state.turns + 1;
        state.turns = Math.max(state.turns, Math.floor(turnNum));
        state.liveTurns += 1;
        state.active = this.createActiveTurn(state, time);
        return;
      }
      case 'step/start': {
        const active = this.ensureActiveTurn(state, time);
        active.stepStartTime = time;
        return;
      }
      case 'assistant/attempt': {
        const attempt = positiveNum(data?.['attempt']);
        if (attempt !== undefined && attempt > 1) {
          this.ensureActiveTurn(state, time).llmRetries += 1;
        }
        return;
      }
      case 'assistant/error': {
        this.ensureActiveTurn(state, time).llmRetries += 1;
        return;
      }
      case 'assistant/message': {
        const active = this.ensureActiveTurn(state, time);
        active.steps += 1;
        if (active.stepStartTime !== undefined && time >= active.stepStartTime) {
          active.llmMs += time - active.stepStartTime;
          active.stepStartTime = undefined;
        }
        const message = asRecord(data?.['message']);
        const source = asRecord(message?.['source']);
        const model = nonEmptyStr(source?.['model']) ?? active.model ?? state.lastModel;
        if (model !== undefined) {
          active.model = model;
          state.lastModel = model;
        }
        const usage = asRecord(data?.['usage']);
        if (usage !== undefined) {
          const uncached = nonNegNum(usage['inputTokens']);
          const cacheRead = nonNegNum(usage['cacheReadTokens']);
          const cacheWrite = nonNegNum(usage['cacheWriteTokens']);
          const output = nonNegNum(usage['outputTokens']);
          active.uncachedInputTokens += uncached;
          active.cacheReadTokens += cacheRead;
          active.cacheWriteTokens += cacheWrite;
          active.outputTokens += output;
          const stepPrompt = uncached + cacheRead + cacheWrite;
          if (stepPrompt > 0) active.contextTokens = stepPrompt;

          if (model !== undefined) {
            const stepUsage: TokenUsageLike = {
              inputTokens: uncached,
              cacheReadTokens: cacheRead,
              cacheWriteTokens: cacheWrite,
              outputTokens: output,
            };
            const cost = this.pricing.computeStepCost(model, stepUsage);
            if (cost !== undefined) {
              active.costCny += cost.costCny;
              active.hasPricedStep = true;
              state.cumulativeCostCny += cost.costCny;
              state.liveCostCny += cost.costCny;
              state.hasCumulativeCost = true;
              if (cost.longContext) active.longContextTriggered = true;
              this.rollupSubagentCost(sessionId, cost.costCny, false);
            } else {
              active.hasUnpricedStep = true;
              state.hasUnpricedCumulative = true;
              this.rollupSubagentCost(sessionId, 0, true);
            }
          }
        }
        this.onAssistantMessage?.(sessionId);
        return;
      }
      case 'tool/call': {
        const active = this.ensureActiveTurn(state, time);
        const callId = nonEmptyStr(data?.['callId']);
        const name = nonEmptyStr(data?.['name']);
        if (name === undefined) return;
        if (callId !== undefined) active.openTools.set(callId, { name, startTime: time });
        if (!INTERNAL_NOISE_TOOLS.has(name)) {
          active.toolCallCount += 1;
          active.toolCounts.set(name, (active.toolCounts.get(name) ?? 0) + 1);
        }
        if (name === 'subagent' || name === 'subagent_fork') {
          active.subagentCount += 1;
        }
        if (
          (name === 'edit' || name === 'write') &&
          active.modifiedFiles.size < MAX_MODIFIED_FILES
        ) {
          const args = asRecord(data?.['arguments']);
          const filePath = nonEmptyStr(args?.['file_path']);
          if (filePath !== undefined) active.modifiedFiles.add(filePath);
        }
        return;
      }
      case 'tool/result': {
        const active = this.ensureActiveTurn(state, time);
        const callId = nonEmptyStr(data?.['callId']);
        const open = callId === undefined ? undefined : active.openTools.get(callId);
        if (callId !== undefined) active.openTools.delete(callId);
        if (open !== undefined && time >= open.startTime) {
          active.toolSpans.push({ start: open.startTime, end: time });
        }
        const isError = data?.['isError'] === true || data?.['error'] !== undefined;
        if (isError) {
          const toolName = open?.name ?? nonEmptyStr(data?.['name']) ?? 'tool';
          active.toolErrors.set(toolName, (active.toolErrors.get(toolName) ?? 0) + 1);
        }
        return;
      }
      case 'compaction/end': {
        state.compactionCount += 1;
        state.liveCompactions += 1;
        if (state.active !== undefined) state.active.compactedThisTurn = true;
        return;
      }
      case 'turn/end': {
        if (state.active === undefined) return;
        state.active.endTime = time;
        const reason = asRecord(data?.['reason']);
        const kind = nonEmptyStr(reason?.['kind']);
        if (kind !== undefined) state.active.endReason = kind;
        for (const open of state.active.openTools.values()) {
          if (time >= open.startTime) {
            state.active.toolSpans.push({ start: open.startTime, end: time });
          }
        }
        state.active.openTools.clear();
        state.lastCompleted = this.materialize(sessionId, state, state.active);
        state.active = undefined;
        return;
      }
    }
  }

  /** 读取指定会话的当前轮次（若进行中）或最近已完成轮次快照。 */
  snapshot(sessionId: string): TurnMetricsSnapshot | undefined {
    const state = this.sessions.get(sessionId);
    if (state === undefined) return undefined;
    if (state.active !== undefined) {
      return this.materialize(sessionId, state, state.active);
    }
    if (state.lastCompleted !== undefined) {
      return state.lastCompleted;
    }
    if (
      state.turns > 0 ||
      state.hasCumulativeCost ||
      state.lastModel !== undefined ||
      state.lastReasoningEffort !== undefined
    ) {
      return {
        sessionId,
        role: this.isDispatchSession(sessionId) ? 'dispatch' : 'worker',
        turn: state.turns,
        ...(state.lastModel === undefined ? {} : { model: state.lastModel }),
        ...(state.lastReasoningEffort === undefined
          ? {}
          : { reasoningEffort: state.lastReasoningEffort }),
        inputTokens: 0,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        ...(state.hasCumulativeCost ? { cumulativeCostCny: state.cumulativeCostCny } : {}),
        ...(state.hasUnpricedCumulative ? { hasUnpricedCumulative: true } : {}),
        durationMs: 0,
        steps: 0,
        llmMs: 0,
        toolMs: 0,
        toolCallCount: 0,
        topTools: [],
        toolErrors: [],
        llmRetries: 0,
        modifiedFiles: [],
        subagentCount: 0,
        compactedThisTurn: false,
        compactionCount: state.compactionCount,
        longContextTriggered: false,
        endReason: 'completed',
      };
    }
    return undefined;
  }

  /** 读取指定会话已观测到的轮次数（1-based；无记录返回 0）。 */
  turnCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.turns ?? 0;
  }

  /** 判断指定会话当前是否有正在进行中的轮次。 */
  isRunning(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.active !== undefined;
  }

  /** 读取指定会话最新已观测模型名。 */
  lastModel(sessionId: string): string | undefined {
    const state = this.sessions.get(sessionId);
    return state?.active?.model ?? state?.lastModel;
  }

  /** 读取指定会话最新已观测推理级别（reasoningEffort）。 */
  lastReasoningEffort(sessionId: string): string | undefined {
    const state = this.sessions.get(sessionId);
    return state?.active?.reasoningEffort ?? state?.lastReasoningEffort;
  }

  /** 判断 `candidateAncestor` 是否已在 `node` 的父链中，避免写入反向环边。 */
  private isAncestorOf(candidateAncestor: string, node: string): boolean {
    let cursor = this.childToParent.get(node);
    const seen = new Set<string>([node]);
    while (cursor !== undefined) {
      if (cursor === candidateAncestor) return true;
      if (seen.has(cursor)) return false;
      seen.add(cursor);
      cursor = this.childToParent.get(cursor);
    }
    return false;
  }

  /** 沿 `subagent/catalog` 链向上查找顶层父会话（带环路保护）。 */
  private rootParentOf(sessionId: string): string | undefined {
    let cursor = this.childToParent.get(sessionId);
    if (cursor === undefined) return undefined;
    const seen = new Set<string>([sessionId]);
    while (cursor !== undefined) {
      if (seen.has(cursor)) return undefined;
      seen.add(cursor);
      const next = this.childToParent.get(cursor);
      if (next === undefined) return cursor;
      cursor = next;
    }
    return undefined;
  }

  /** 将子代理会话的单步费用实时归集到顶层父会话的当前轮次与累计费用。 */
  private rollupSubagentCost(childSessionId: string, costCny: number, unpriced: boolean): void {
    const parentId = this.rootParentOf(childSessionId);
    if (parentId === undefined) return;
    const parent = this.ensureSession(parentId);
    if (unpriced) {
      parent.hasUnpricedCumulative = true;
      if (parent.active !== undefined) parent.active.hasUnpricedStep = true;
      if (parent.lastCompleted !== undefined && parent.active === undefined) {
        parent.lastCompleted = { ...parent.lastCompleted, hasUnpricedCumulative: true };
      }
      this.onAssistantMessage?.(parentId);
      return;
    }
    parent.cumulativeCostCny += costCny;
    parent.liveCostCny += costCny;
    parent.hasCumulativeCost = true;
    if (parent.active !== undefined) {
      parent.active.costCny += costCny;
      parent.active.hasPricedStep = true;
    } else if (parent.lastCompleted !== undefined) {
      parent.lastCompleted = {
        ...parent.lastCompleted,
        cumulativeCostCny: parent.cumulativeCostCny,
      };
    }
    this.onAssistantMessage?.(parentId);
  }

  private ensureSession(sessionId: string): SessionMetricsState {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = {
        turns: 0,
        cumulativeCostCny: 0,
        hasCumulativeCost: false,
        hasUnpricedCumulative: false,
        liveCostCny: 0,
        liveTurns: 0,
        liveCompactions: 0,
        compactionCount: 0,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private createActiveTurn(state: SessionMetricsState, startTime: number): ActiveTurnState {
    return {
      turn: Math.max(1, state.turns),
      startTime,
      ...(state.lastModel === undefined ? {} : { model: state.lastModel }),
      ...(state.lastReasoningEffort === undefined
        ? {}
        : { reasoningEffort: state.lastReasoningEffort }),
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      costCny: 0,
      hasPricedStep: false,
      hasUnpricedStep: false,
      steps: 0,
      llmMs: 0,
      openTools: new Map(),
      toolSpans: [],
      toolCallCount: 0,
      toolCounts: new Map(),
      toolErrors: new Map(),
      llmRetries: 0,
      modifiedFiles: new Set(),
      subagentCount: 0,
      compactedThisTurn: false,
      longContextTriggered: false,
    };
  }

  private ensureActiveTurn(state: SessionMetricsState, time: number): ActiveTurnState {
    if (state.active === undefined) {
      state.turns += 1;
      state.liveTurns += 1;
      state.active = this.createActiveTurn(state, time);
    }
    return state.active;
  }

  private materialize(
    sessionId: string,
    state: SessionMetricsState,
    turn: ActiveTurnState,
  ): TurnMetricsSnapshot {
    const now = turn.endTime ?? this.now();
    const durationMs = Math.max(0, now - turn.startTime);
    const inputTokens = turn.uncachedInputTokens + turn.cacheReadTokens + turn.cacheWriteTokens;
    const cacheHitRate = inputTokens > 0 ? turn.cacheReadTokens / inputTokens : undefined;
    const spans: TimeSpan[] = [...turn.toolSpans];
    for (const open of turn.openTools.values()) {
      if (now > open.startTime) spans.push({ start: open.startTime, end: now });
    }
    const toolMs = mergeSpansMs(spans);

    const topTools: ToolStatEntry[] = [...turn.toolCounts.entries()]
      .map(([name, count]) => ({ name, count, errors: turn.toolErrors.get(name) ?? 0 }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, TOP_TOOLS_LIMIT);

    const toolErrors: ToolErrorEntry[] = [...turn.toolErrors.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    const contextWindow = state.contextWindow;
    const contextTokens = turn.contextTokens;
    const contextPercent =
      contextTokens !== undefined && contextWindow !== undefined && contextWindow > 0
        ? Math.round((contextTokens / contextWindow) * 100)
        : undefined;

    return {
      sessionId,
      role: this.isDispatchSession(sessionId) ? 'dispatch' : 'worker',
      turn: turn.turn,
      ...(turn.model === undefined ? {} : { model: turn.model }),
      ...(turn.reasoningEffort === undefined ? {} : { reasoningEffort: turn.reasoningEffort }),
      inputTokens,
      uncachedInputTokens: turn.uncachedInputTokens,
      cacheReadTokens: turn.cacheReadTokens,
      cacheWriteTokens: turn.cacheWriteTokens,
      outputTokens: turn.outputTokens,
      ...(cacheHitRate === undefined ? {} : { cacheHitRate }),
      ...(turn.hasPricedStep ? { costCny: turn.costCny } : {}),
      ...(turn.hasUnpricedStep ? { hasUnpricedStep: true } : {}),
      ...(state.hasCumulativeCost ? { cumulativeCostCny: state.cumulativeCostCny } : {}),
      ...(state.hasUnpricedCumulative ? { hasUnpricedCumulative: true } : {}),
      durationMs,
      steps: turn.steps,
      llmMs: turn.llmMs,
      toolMs,
      toolCallCount: turn.toolCallCount,
      topTools,
      toolErrors,
      llmRetries: turn.llmRetries,
      modifiedFiles: [...turn.modifiedFiles],
      subagentCount: turn.subagentCount,
      ...(contextTokens === undefined ? {} : { contextTokens }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(contextPercent === undefined ? {} : { contextPercent }),
      compactedThisTurn: turn.compactedThisTurn,
      compactionCount: state.compactionCount,
      longContextTriggered: turn.longContextTriggered,
      ...(turn.endReason === undefined ? {} : { endReason: turn.endReason }),
    };
  }
}

/** 检测需自动高亮的运行异常/阈值信号（无异常时返回空数组，保证零噪音）。 */
export function detectAnomalies(snapshot: TurnMetricsSnapshot): string[] {
  const alerts: string[] = [];
  if (snapshot.compactedThisTurn) {
    alerts.push('⚡ 本轮已触发上下文压缩');
  }
  if (snapshot.contextPercent !== undefined && snapshot.contextPercent >= 80) {
    alerts.push(`⚠ 上下文占用 ${snapshot.contextPercent}%`);
  }
  if (snapshot.longContextTriggered) {
    alerts.push('💰 已触发长上下文阶梯价');
  }
  if (snapshot.toolErrors.length > 0) {
    const summary = snapshot.toolErrors.map((e) => `${e.name}×${e.count}`).join(', ');
    alerts.push(`⚠ 工具异常：${summary}`);
  }
  if (snapshot.llmRetries > 0) {
    alerts.push(`⚠ LLM 重试×${snapshot.llmRetries}`);
  }
  if (
    snapshot.turn >= 2 &&
    snapshot.cacheHitRate !== undefined &&
    snapshot.cacheHitRate < 0.3 &&
    snapshot.inputTokens >= 4_000
  ) {
    alerts.push(`⚠ 缓存命中率偏低 (${Math.round(snapshot.cacheHitRate * 100)}%)`);
  }
  if (snapshot.endReason !== undefined && snapshot.endReason !== 'completed') {
    alerts.push(`⚠ 非正常结束 (${snapshot.endReason})`);
  }
  return alerts;
}

/** 构造卡片底部默认折叠的极简高密度执行详情（无新手说明标签，仅展示纯值，Dispatch 与 Worker 同构）。 */
export function buildExecutionDetailsMarkdown(
  snapshot: TurnMetricsSnapshot,
  meta?: SessionMetricsMeta,
): string | undefined {
  const lines: string[] = [];

  if (snapshot.steps > 0) {
    const parts: string[] = [`LLM ${formatDuration(snapshot.llmMs)}`];
    if (snapshot.toolMs > 0 || snapshot.toolCallCount > 0) {
      parts.push(`Tool ${formatDuration(snapshot.toolMs)}`);
    }
    if (snapshot.toolCallCount > 0) parts.push(`${snapshot.toolCallCount} tools`);
    if (snapshot.subagentCount > 0) parts.push(`${snapshot.subagentCount} subagents`);
    lines.push(parts.join(' · '));
  }

  if (snapshot.topTools.length > 0) {
    lines.push(
      snapshot.topTools
        .map((t) =>
          t.errors > 0 ? `${t.name}×${t.count} (${t.errors} err)` : `${t.name}×${t.count}`,
        )
        .join(' · '),
    );
  }

  if (snapshot.modifiedFiles.length > 0) {
    const shown = snapshot.modifiedFiles.slice(0, 8).map((p) => `\`${basename(p)}\``);
    const suffix =
      snapshot.modifiedFiles.length > 8 ? ` +${snapshot.modifiedFiles.length - 8}` : '';
    lines.push(`${shown.join(' · ')}${suffix}`);
  }

  if (snapshot.contextTokens !== undefined && snapshot.contextWindow !== undefined) {
    const compact =
      snapshot.compactionCount > 0
        ? ` · compact ×${snapshot.compactionCount}${snapshot.compactedThisTurn ? ' (this turn)' : ''}`
        : '';
    lines.push(
      `ctx ${formatTokenCount(snapshot.contextTokens)}/${formatTokenCount(snapshot.contextWindow)} (${snapshot.contextPercent ?? 0}%)${compact}`,
    );
  } else if (snapshot.compactionCount > 0) {
    lines.push(
      `compact ×${snapshot.compactionCount}${snapshot.compactedThisTurn ? ' (this turn)' : ''}`,
    );
  }

  if (snapshot.longContextTriggered) {
    lines.push('long-ctx');
  }

  const envParts: string[] = [];
  if (meta?.workspaceId !== undefined && meta.workspaceId !== '') {
    envParts.push(`\`${meta.workspaceId}\``);
  }
  if (meta?.webGuiUrl !== undefined && meta.webGuiUrl !== '') {
    envParts.push(`[Web GUI](${meta.webGuiUrl})`);
  }
  if (envParts.length > 0) {
    lines.push(envParts.join(' · '));
  }

  return lines.length === 0 ? undefined : lines.join('\n');
}

/**
 * 将单轮快照与会话元信息渲染为飞书卡片底部的 `NotifyMetricsBlock`（Dispatch 与 Worker 100% 同构）：
 * - 第 1 行：`model(effort) · in/out · cache% · ¥本轮 · duration`；
 * - 第 2 行：`<label/workerId> · 第 N 轮 · X steps · ctx Y% · 累计 ¥总计[ · 状态]`；
 * - 展开「执行详情」：模型/推理、耗时、工具、改动、上下文与压缩、费用、工作区与 Web GUI 链接。
 */
export function formatMetricsBlock(
  snapshot: TurnMetricsSnapshot,
  meta?: SessionMetricsMeta,
): NotifyMetricsBlock {
  const primaryParts: string[] = [];
  if (snapshot.model !== undefined) {
    primaryParts.push(
      snapshot.reasoningEffort !== undefined
        ? `${snapshot.model}(${snapshot.reasoningEffort})`
        : snapshot.model,
    );
  }
  if (snapshot.inputTokens > 0 || snapshot.outputTokens > 0) {
    primaryParts.push(
      `${formatTokenCount(snapshot.inputTokens)}/${formatTokenCount(snapshot.outputTokens)}`,
    );
  }
  if (snapshot.cacheHitRate !== undefined) {
    primaryParts.push(`${Math.round(snapshot.cacheHitRate * 100)}% cache`);
  }
  if (snapshot.costCny !== undefined) {
    primaryParts.push(
      snapshot.hasUnpricedStep === true
        ? `${formatCny(snapshot.costCny)}+未定价`
        : formatCny(snapshot.costCny),
    );
  } else if (snapshot.hasUnpricedStep === true) {
    primaryParts.push('未定价');
  }
  if (snapshot.steps > 0 || snapshot.durationMs > 0) {
    primaryParts.push(formatDuration(snapshot.durationMs));
  }
  const primaryLine = primaryParts.join(' · ');

  const identityLabel =
    meta?.label ??
    meta?.workerId ??
    (snapshot.role === 'dispatch' ? 'dispatch' : snapshot.sessionId);
  const secondParts: string[] = [identityLabel, `第 ${snapshot.turn} 轮`];
  if (snapshot.steps > 0) {
    secondParts.push(`${snapshot.steps} ${snapshot.steps === 1 ? 'step' : 'steps'}`);
  }
  if (snapshot.contextPercent !== undefined) {
    secondParts.push(`ctx ${snapshot.contextPercent}%`);
  }
  if (snapshot.cumulativeCostCny !== undefined) {
    secondParts.push(
      snapshot.hasUnpricedCumulative === true
        ? `累计 ${formatCny(snapshot.cumulativeCostCny)}+未定价`
        : `累计 ${formatCny(snapshot.cumulativeCostCny)}`,
    );
  } else if (snapshot.hasUnpricedCumulative === true) {
    secondParts.push('累计 未定价');
  }
  const workerLine = secondParts.join(' · ');

  const anomalies = detectAnomalies(snapshot);
  const detailsMarkdown = buildExecutionDetailsMarkdown(snapshot, meta);

  return {
    primaryLine,
    workerLine,
    anomalies,
    ...(detailsMarkdown === undefined ? {} : { detailsMarkdown }),
  };
}
