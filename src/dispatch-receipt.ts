/**
 * 派单/转交确定性回执：在 `worker_create` / `worker_send` 成功后，由插件逻辑直接向飞书渲染并发送
 * 完整下发给 Worker 的 `prompt` 与逻辑元数据（worker-id、轮次、工作区、模型/预设），替代低信息量的手写废话气泡。
 */
import { randomUUID } from 'node:crypto';
import type { LarkCli } from './cli.ts';
import { buildCards } from './notify-card.ts';
import type { ResolvedTask } from './notify-tasks.ts';
import type { NotifyMetricsBlock } from './turn-metrics.ts';

/** 从 `worker_create` / `worker_send` 工具执行结果中提取的派单回执数据。 */
export interface DispatchReceipt {
  readonly kind: 'create' | 'send';
  readonly workerId: string;
  readonly sessionId: string;
  readonly title?: string;
  readonly prompt: string;
  readonly workspaceId?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly agentPreset?: string;
  readonly turn: number;
  readonly restored?: boolean;
  readonly replyTo?: string;
}

/** 发送派单回执所需最小依赖。 */
export interface DispatchReceiptDeps {
  readonly getCli: () => LarkCli;
  readonly getOwner: () => string | undefined;
  readonly resolveTask?: (workerId: string) => Promise<ResolvedTask>;
  readonly bindRoot?: (taskId: string, messageId: string) => Promise<void>;
  readonly onCardSent?: (
    messageId: string,
    meta: { readonly summary: string; readonly taskId?: string; readonly taskTitle?: string },
  ) => void | Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** 从 `tools/post-execute` 的参数与返回值提取结构化派单回执；非派单工具或字段不全时返回 undefined。 */
export function extractDispatchReceipt(
  toolName: string,
  rawArgs: unknown,
  rawValue: unknown,
  existingTurns = 0,
  observedModel?: string,
  workerRunning = false,
  observedEffort?: string,
): DispatchReceipt | undefined {
  if (toolName !== 'worker_create' && toolName !== 'worker_send') return undefined;
  const args = asRecord(rawArgs);
  const value = asRecord(rawValue);
  if (args === undefined || value === undefined) return undefined;

  const workerId = nonEmptyStr(value['workerId']) ?? nonEmptyStr(args['worker_id']);
  const sessionId = nonEmptyStr(value['sessionId']);
  const prompt =
    toolName === 'worker_create' ? nonEmptyStr(args['prompt']) : nonEmptyStr(args['text']);
  if (workerId === undefined || sessionId === undefined || prompt === undefined) return undefined;

  const title = nonEmptyStr(value['title']) ?? nonEmptyStr(args['title']);
  const workspaceId = nonEmptyStr(value['workspaceId']) ?? nonEmptyStr(args['workspace_id']);
  const model = nonEmptyStr(value['model']) ?? nonEmptyStr(args['model']) ?? observedModel;
  const reasoningEffort =
    nonEmptyStr(value['reasoningEffort']) ??
    nonEmptyStr(value['reasoning_effort']) ??
    nonEmptyStr(args['effort']) ??
    nonEmptyStr(args['reasoningEffort']) ??
    nonEmptyStr(args['reasoning_effort']) ??
    observedEffort;
  const agentPreset = nonEmptyStr(value['agentPreset']);
  // `worker_send` 的自动派单回执必须严格投递到目标 worker 自身绑定的 Thread（1 Worker = 1 Thread），
  // 绝不能沿用调用方传入的 `message_id`（跨话题联动派发时该 message_id 属于来源话题）。
  const replyTo = toolName === 'worker_create' ? nonEmptyStr(args['message_id']) : undefined;
  const restored = value['restored'] === true;

  return {
    kind: toolName === 'worker_create' ? 'create' : 'send',
    workerId,
    sessionId,
    ...(title === undefined ? {} : { title }),
    prompt,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(agentPreset === undefined ? {} : { agentPreset }),
    turn:
      toolName === 'worker_create'
        ? 1
        : workerRunning
          ? Math.max(1, existingTurns)
          : Math.max(1, existingTurns + 1),
    ...(restored ? { restored: true } : {}),
    ...(replyTo === undefined ? {} : { replyTo }),
  };
}

/** 生成派单回执卡片标题条文案（默认收起态下展示紧凑摘要与轮次）。 */
export function receiptSummaryOf(receipt: DispatchReceipt): string {
  const prefix =
    receipt.kind === 'create' ? '已派发' : receipt.restored === true ? '已恢复并转交' : '已转交';
  const base = receipt.title !== undefined ? `${prefix} · ${receipt.title}` : prefix;
  return `${base}（第 ${receipt.turn} 轮）`;
}

/** 构造派单回执 Card 2.0 数组（中性灰底标题条默认收起，底部复用与所有通知完全一致的统一遥测块）。 */
export function buildDispatchReceiptCards(
  receipt: DispatchReceipt,
  metrics?: NotifyMetricsBlock,
): Record<string, unknown>[] {
  return buildCards({
    title: receiptSummaryOf(receipt),
    text: receipt.prompt,
    defaultExpanded: false,
    ...(receipt.title === undefined ? {} : { workerTitle: receipt.title }),
    ...(metrics === undefined ? {} : { metrics }),
  });
}

/** 将派单回执卡片确定性发送至飞书（优先进入该 Worker 的 P2P Thread）。 */
export async function sendDispatchReceipt(
  deps: DispatchReceiptDeps,
  receipt: DispatchReceipt,
  metrics?: NotifyMetricsBlock,
): Promise<boolean> {
  const owner = deps.getOwner();
  if (owner === undefined || owner === '') return false;

  let resolved: ResolvedTask | undefined;
  if (deps.resolveTask !== undefined) {
    try {
      resolved = await deps.resolveTask(receipt.workerId);
    } catch {
      resolved = undefined;
    }
  }

  const enriched: DispatchReceipt = {
    ...receipt,
    ...(receipt.title === undefined && resolved?.title !== undefined
      ? { title: resolved.title }
      : {}),
    ...(receipt.workspaceId === undefined && resolved?.workspaceId !== undefined
      ? { workspaceId: resolved.workspaceId }
      : {}),
  };

  // `worker_send` 强制以目标 worker 绑定的 rootMessageId 为唯一 Thread 投递目标，
  // 忽略任何外部传入的 replyTo，杜绝跨话题派发把回执投进其他 Worker 的 Thread。
  let replyTo =
    enriched.kind === 'send'
      ? resolved?.rootMessageId
      : (resolved?.rootMessageId ?? enriched.replyTo);
  const cards = buildDispatchReceiptCards(enriched, metrics);
  const summary = receiptSummaryOf(enriched);
  const baseKey = `lark-receipt-${randomUUID()}`;

  for (const [index, card] of cards.entries()) {
    const target = replyTo === undefined ? ['--user-id', owner] : ['--message-id', replyTo];
    const command = replyTo === undefined ? '+messages-send' : '+messages-reply';
    const threadFlag = replyTo !== undefined ? ['--reply-in-thread'] : [];
    const argv = [
      'im',
      command,
      '--as',
      'bot',
      ...target,
      ...threadFlag,
      '--msg-type',
      'interactive',
      '--content',
      '-',
      '--idempotency-key',
      `${baseKey}-${index}`.slice(0, 50),
    ];
    const value = await deps.getCli().json(argv, { input: JSON.stringify(card) });
    const data = asRecord(value);
    const id = nonEmptyStr(data?.['message_id']);
    if (enriched.kind === 'create' && replyTo === undefined) {
      if (id === undefined) throw new Error('dispatch receipt missing message_id');
      await deps.bindRoot?.(enriched.workerId, id);
      replyTo = id;
    }
    if (id !== undefined) {
      try {
        await deps.onCardSent?.(id, {
          summary,
          taskId: enriched.workerId,
          ...(enriched.title === undefined ? {} : { taskTitle: enriched.title }),
        });
      } catch {
        // 索引写入失败不影响主流程。
      }
    }
  }
  return true;
}
