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
  const replyTo = nonEmptyStr(args['message_id']);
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

/** 生成派单回执卡片底部的极简灰字元数据行。 */
export function receiptMetaLineOf(receipt: DispatchReceipt): string {
  const parts: string[] = [receipt.workerId, `第 ${receipt.turn} 轮`];
  if (receipt.workspaceId !== undefined) parts.push(receipt.workspaceId);
  if (receipt.model !== undefined) {
    parts.push(
      receipt.reasoningEffort !== undefined
        ? `${receipt.model}(${receipt.reasoningEffort})`
        : receipt.model,
    );
  }
  if (receipt.agentPreset !== undefined) parts.push(`preset:${receipt.agentPreset}`);
  if (receipt.restored === true) parts.push('已恢复归档');
  return parts.join(' · ');
}

/** 构造派单回执 Card 2.0 数组（中性灰底标题条默认收起，点击展开完整 prompt 与元数据）。 */
export function buildDispatchReceiptCards(receipt: DispatchReceipt): Record<string, unknown>[] {
  const metrics: NotifyMetricsBlock = {
    primaryLine: receiptMetaLineOf(receipt),
    anomalies: [],
  };
  return buildCards({
    title: receiptSummaryOf(receipt),
    text: receipt.prompt,
    defaultExpanded: false,
    ...(receipt.title === undefined ? {} : { workerTitle: receipt.title }),
    metrics,
  });
}

/** 将派单回执卡片确定性发送至飞书（优先进入该 Worker 的 P2P Thread）。 */
export async function sendDispatchReceipt(
  deps: DispatchReceiptDeps,
  receipt: DispatchReceipt,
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

  const replyTo = enriched.replyTo ?? resolved?.rootMessageId;
  const inThread = replyTo !== undefined;
  const cards = buildDispatchReceiptCards(enriched);
  const summary = receiptSummaryOf(enriched);
  const baseKey = `lark-receipt-${randomUUID()}`;

  for (const [index, card] of cards.entries()) {
    const target = replyTo === undefined ? ['--user-id', owner] : ['--message-id', replyTo];
    const command = replyTo === undefined ? '+messages-send' : '+messages-reply';
    const threadFlag = inThread ? ['--reply-in-thread'] : [];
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
