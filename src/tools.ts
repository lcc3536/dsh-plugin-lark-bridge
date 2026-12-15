/**
 * `lark_notify` 工具：以 bot 身份向已绑定用户发送 100% 极简正交 Card 2.0 消息与本地媒体附件，
 * 暴露 4 个严格正交的呈现层字段（`title` / `status` / `text` / `sections`）以及路由与附件字段。
 * 导出 NOTIFY_ARGS_SCHEMA、NotifyResult、NotifyDeps、NotifyToolDeps、sendNotification 与 buildNotifyTool。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type Attachment, AttachmentError, resolveAttachments } from './attachments.ts';
import type { LarkCli } from './cli.ts';
import { NOTIFY_TOOL_NAME } from './constants.ts';
import { BridgeError } from './errors.ts';
import {
  buildCards,
  type CardSection,
  cardIndexSummaryOf,
  isNotifyStatus,
  NOTIFY_STATUSES,
  type NotifyStatus,
} from './notify-card.ts';
import type { ResolvedTask } from './notify-tasks.ts';
import type { NotifyMetricsBlock } from './turn-metrics.ts';
import type { Agent, ToolDefinition, ToolRunContext } from './types.ts';
import { describeError } from './utils.ts';

/** 发送结果：成功只带第一条消息的标识与可选的任务会话，失败带错误。 */
export interface NotifyResult {
  readonly ok: boolean;
  readonly messageId?: string;
  /** 每条已发出消息的标识，按发送顺序。 */
  readonly messageIds?: readonly string[];
  /** 已发出的附件条数。 */
  readonly attachmentCount?: number;
  /** 带 worker_id 且解析成功时的任务会话标识，只供界面使用。 */
  readonly taskSessionId?: string;
  /** 带 worker_id 且解析成功时的任务名称，只供界面使用。 */
  readonly taskTitle?: string;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    /** 部分发送成功后失败时，已发出的条数。 */
    readonly sentCount?: number;
    /** 部分发送成功后失败时，第一条消息的标识。 */
    readonly firstMessageId?: string;
  };
}

/** 发送依赖。 */
export interface NotifyDeps {
  readonly getCli: () => LarkCli;
  /** 当前可用的用户 open_id；未知时返回 undefined。 */
  readonly getOwner: () => string | undefined;
  /** 按 worker_id 解析未结束或已归档任务；缺省时带 worker_id 的调用报错。 */
  readonly resolveTask?: (taskId: string) => Promise<ResolvedTask>;
  /** 卡片发出后记录 message_id 到摘要与任务元信息的轻量本地索引。 */
  readonly onCardSent?: (
    messageId: string,
    meta: { readonly summary: string; readonly taskId?: string; readonly taskTitle?: string },
  ) => void | Promise<void>;
  /** 任务根消息被用户撤回或删除时触发：结束并归档该任务及其会话。 */
  readonly onRootMessageGone?: (
    taskId: string,
    sessionId: string,
    reason: string,
  ) => void | Promise<void>;
  /** 可选：确定性采集本次通知底部要展示的运行指标脚注与执行详情（支持异步等待历史日志回填）。 */
  readonly resolveMetrics?: (context: {
    readonly dispatchSessionId?: string;
    readonly worker?: ResolvedTask;
    readonly fromWorker?: boolean;
  }) => NotifyMetricsBlock | undefined | Promise<NotifyMetricsBlock | undefined>;
}

/** 工具依赖：发送依赖加桥接会话判定。 */
export interface NotifyToolDeps extends NotifyDeps {
  /** 判断 agent 所在的会话是否是桥接会话。 */
  readonly isBridgeAgent: (agent: Agent) => Promise<boolean>;
  /** 通知成功送达后回调。 */
  readonly onDelivered?: (sessionId: string) => void;
}

/** 单个平铺折叠抽屉 schema。 */
const CARD_SECTION_SCHEMA = z.object({
  title: z.string().describe('抽屉标题（非空短标题）'),
  content: z.string().describe('抽屉内 Markdown 正文'),
  expanded: z.boolean().describe('是否默认展开，默认 false（收起）').optional(),
});

/** 参数 schema：`text`、`sections` 与 `attachments` 至少提供一个，其余严格正交可选。 */
export const NOTIFY_ARGS_SCHEMA = z.object({
  title: z
    .string()
    .describe('可选顶栏标题（建议 ≤24 字）；省略且无 status 时渲染无顶栏极简卡片')
    .optional(),
  status: z
    .enum(NOTIFY_STATUSES)
    .describe(
      '可选语义状态：progress（进展·蓝）/ done（已完成·绿）/ question（待确认·橙）/ error（异常·红）；省略即中性素白默认态',
    )
    .optional(),
  text: z
    .string()
    .describe(
      '直接展开显示的主正文 Markdown（永不擅自折叠）；与 sections / attachments 至少提供一个',
    )
    .optional(),
  sections: z
    .array(CARD_SECTION_SCHEMA)
    .describe('可选平铺无框折叠抽屉列表，适合放详细分析、长代码、日志等按需展开内容')
    .optional(),
  attachments: z
    .array(z.string())
    .describe(
      '本地文件路径数组，最多 10 个（先按会话工作目录再按绝对路径解析；图片按图片消息发，其余按文件发）',
    )
    .optional(),
  reply_to: z.string().describe('精确回复某条用户消息的 message_id；省略时直接发送').optional(),
  reply_in_thread: z
    .boolean()
    .describe(
      '是否在目标消息下以私聊话题（Thread）回复；带 worker_id 时默认自动回复到该 Worker 的 Thread',
    )
    .optional(),
  worker_id: z
    .string()
    .describe('关联的 Worker id（含已归档）；仅决定消息投递到该 Worker 的 Thread，不改变遥测归属')
    .optional(),
  from_worker: z
    .boolean()
    .describe(
      '可选：仅当本次通知是在转发 Worker 上报的结果时传 true；Dispatch 自己在 Topic 内直接回复时留空或传 false',
    )
    .optional(),
});

/**
 * 把 zod schema 转成工具声明用的纯 JSON 副本。
 * zod 在返回值上挂不可枚举的 `~standard` 键，宿主只接受可枚举字符串键，因此展开复制并剔除 `$schema`。
 */
function parametersOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _schema, ...parameters } = z.toJSONSchema(schema) as Record<string, unknown>;
  return parameters;
}

/** 构造失败结果。 */
function failure(code: string, message: string): NotifyResult {
  return { ok: false, error: { code, message } };
}

/** 非桥接会话的拒绝结果。 */
function notBridgeSession(): NotifyResult {
  return failure('not-bridge-session', 'lark_notify 只在桥接会话可用');
}

/** 判定 agent 可用调用本工具；缺失 agent 或判定异常时按不可用处理。 */
async function isAvailable(deps: NotifyToolDeps, agent: Agent | undefined): Promise<boolean> {
  if (agent === undefined) return false;
  try {
    return await deps.isBridgeAgent(agent);
  } catch {
    return false;
  }
}

/** 读取一个可选的非空字符串参数；类型不对时返回错误。 */
function readOptionalText(
  args: Record<string, unknown>,
  key: string,
  code: string,
): { value?: string; error?: NotifyResult } {
  const value = args[key];
  if (value === undefined) return {};
  if (typeof value !== 'string' || value.trim() === '') {
    return { error: failure(code, `${key} 必须是非空字符串`) };
  }
  return { value: value.trim() };
}

/** 校验并归一化可选的 `sections` 折叠抽屉数组。 */
function readOptionalSections(raw: unknown): {
  readonly sections?: readonly CardSection[];
  readonly error?: NotifyResult;
} {
  if (raw === undefined) return {};
  if (!Array.isArray(raw)) {
    return { error: failure('invalid-sections', 'sections 必须是折叠抽屉对象数组') };
  }
  const sections: CardSection[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { error: failure('invalid-sections', 'sections 的每一项必须是对象') };
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj['title'] !== 'string' || obj['title'].trim() === '') {
      return { error: failure('invalid-sections', 'sections 每项的 title 必须是非空字符串') };
    }
    if (typeof obj['content'] !== 'string' || obj['content'].trim() === '') {
      return { error: failure('invalid-sections', 'sections 每项的 content 必须是非空字符串') };
    }
    if (obj['expanded'] !== undefined && typeof obj['expanded'] !== 'boolean') {
      return { error: failure('invalid-sections', 'sections 每项的 expanded 必须是布尔值') };
    }
    sections.push({
      title: obj['title'].trim(),
      content: obj['content'],
      ...(obj['expanded'] === undefined ? {} : { expanded: obj['expanded'] }),
    });
  }
  return { sections };
}

/** 一次待发送的消息：Card 2.0 卡片或一个媒体附件。 */
interface Outgoing {
  readonly type: 'interactive' | 'image' | 'file';
  readonly body?: string;
  readonly cardSummary?: string;
  readonly attachment?: Attachment;
}

/** 组织 Card 2.0 标题/正文/抽屉消息；三者均空时返回空数组（纯附件场景）。 */
function outgoingCardsOf(
  text: string,
  sections: readonly CardSection[],
  title: string | undefined,
  workerTitle: string | undefined,
  workerArchived: boolean | undefined,
  status: NotifyStatus | undefined,
  metrics: NotifyMetricsBlock | undefined,
): Outgoing[] {
  if (title === undefined && text.trim() === '' && sections.length === 0) return [];
  const cardInput = {
    ...(title === undefined ? {} : { title }),
    ...(text.trim() === '' ? {} : { text }),
    ...(sections.length === 0 ? {} : { sections }),
    ...(status === undefined ? {} : { status }),
    ...(workerTitle === undefined ? {} : { workerTitle }),
    ...(workerArchived === true ? { workerArchived: true } : {}),
    ...(metrics === undefined ? {} : { metrics }),
  };
  const indexSummary = cardIndexSummaryOf(cardInput);
  return buildCards(cardInput).map((card) => ({
    type: 'interactive',
    body: JSON.stringify(card),
    cardSummary: indexSummary,
  }));
}

/** 解析 worker_id；失败返回统一的错误结果。 */
async function resolveTaskOrFail(
  deps: NotifyDeps,
  taskId: string,
): Promise<{ task?: ResolvedTask; error?: NotifyResult }> {
  if (deps.resolveTask === undefined) {
    return {
      error: failure('task-ledger-unavailable', 'Worker 台账不可用，无法按 worker_id 发送'),
    };
  }
  try {
    return { task: await deps.resolveTask(taskId) };
  } catch (error) {
    if (error instanceof BridgeError) return { error: failure(error.code, error.message) };
    return { error: failure('task-ledger-unavailable', describeError(error)) };
  }
}

/**
 * 校验参数并发送 100% Card 2.0 通知（及可选本地媒体附件）。
 * @param deps - 配置、CLI、用户标识与 Worker 解析来源。
 * @param args - 工具参数。
 * @param workspace - 会话工作目录，附件按它解析；缺省用进程工作目录。
 * @param dispatchSessionId - 可选调度会话标识，用于采集纯调度回复的运行指标。
 * @returns 发送结果；失败以结果返回，不抛异常。
 */
export async function sendNotification(
  deps: NotifyDeps,
  args: unknown,
  workspace: string = process.cwd(),
  dispatchSessionId?: string,
): Promise<NotifyResult> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return failure('invalid-args', '参数必须是对象');
  }
  const record = args as Record<string, unknown>;
  const rawText = record['text'];
  if (rawText !== undefined && typeof rawText !== 'string') {
    return failure('invalid-text', 'text 必须是字符串');
  }
  const text = typeof rawText === 'string' ? rawText : '';
  const parsedSections = readOptionalSections(record['sections']);
  if (parsedSections.error !== undefined) return parsedSections.error;
  const sections = parsedSections.sections ?? [];
  const rawAttachments = record['attachments'];
  if (
    rawAttachments !== undefined &&
    (!Array.isArray(rawAttachments) ||
      rawAttachments.some((item) => typeof item !== 'string' || item.trim() === ''))
  ) {
    return failure('invalid-attachments', 'attachments 必须是路径字符串数组');
  }
  const attachmentPaths = (rawAttachments ?? []) as string[];
  const titleArg = readOptionalText(record, 'title', 'invalid-title');
  if (titleArg.error !== undefined) return titleArg.error;
  const legacySummaryArg =
    titleArg.value === undefined ? readOptionalText(record, 'summary', 'invalid-summary') : {};
  if (legacySummaryArg.error !== undefined) return legacySummaryArg.error;
  const title = titleArg.value ?? legacySummaryArg.value;
  if (
    title === undefined &&
    text.trim() === '' &&
    sections.length === 0 &&
    attachmentPaths.length === 0
  ) {
    return failure('invalid-args', 'title、text、sections 与 attachments 至少要给出一个');
  }
  const reply = readOptionalText(record, 'reply_to', 'invalid-reply-to');
  if (reply.error !== undefined) return reply.error;
  const rawReplyInThread = record['reply_in_thread'];
  if (rawReplyInThread !== undefined && typeof rawReplyInThread !== 'boolean') {
    return failure('invalid-reply-in-thread', 'reply_in_thread 必须是布尔值');
  }
  const rawFromWorker = record['from_worker'];
  if (rawFromWorker !== undefined && typeof rawFromWorker !== 'boolean') {
    return failure('invalid-from-worker', 'from_worker 必须是布尔值');
  }
  const rawStatus = record['status'];
  if (rawStatus !== undefined && !isNotifyStatus(rawStatus)) {
    return failure('invalid-status', `status 只能是 ${NOTIFY_STATUSES.join(' / ')}`);
  }
  const status: NotifyStatus | undefined = rawStatus;

  const workerArg = readOptionalText(record, 'worker_id', 'invalid-worker-id');
  if (workerArg.error !== undefined) return workerArg.error;
  const legacyTaskArg =
    workerArg.value === undefined ? readOptionalText(record, 'task_id', 'invalid-task-id') : {};
  if (legacyTaskArg.error !== undefined) return legacyTaskArg.error;
  const targetWorkerId = workerArg.value ?? legacyTaskArg.value;
  const owner = deps.getOwner();
  if (owner === undefined || owner === '') {
    return failure('owner-missing', '尚未确定已绑定用户，请在终端登录后重新检测');
  }
  let task: ResolvedTask | undefined;
  if (targetWorkerId !== undefined) {
    const resolved = await resolveTaskOrFail(deps, targetWorkerId);
    if (resolved.error !== undefined) return resolved.error;
    task = resolved.task;
  }
  let attachments: Attachment[];
  try {
    attachments = await resolveAttachments(attachmentPaths, workspace);
  } catch (error) {
    if (error instanceof AttachmentError) return failure(error.code, error.message);
    return failure('attachment-unavailable', describeError(error));
  }
  const metrics = await deps.resolveMetrics?.({
    ...(dispatchSessionId === undefined ? {} : { dispatchSessionId }),
    ...(task === undefined ? {} : { worker: task }),
    ...(rawFromWorker === undefined ? {} : { fromWorker: rawFromWorker }),
  });
  const outgoing: Outgoing[] = [
    ...outgoingCardsOf(text, sections, title, task?.title, task?.archived, status, metrics),
    ...attachments.map(
      (attachment): Outgoing => ({
        type: attachment.kind,
        attachment,
      }),
    ),
  ];
  const effectiveReplyTo =
    reply.value ??
    (task !== undefined && task.rootMessageId !== undefined ? task.rootMessageId : undefined);
  const inThread =
    effectiveReplyTo !== undefined &&
    (task !== undefined && task.rootMessageId !== undefined
      ? rawReplyInThread !== false
      : rawReplyInThread === true);
  const baseKey = `lark-notify-${randomUUID()}`;
  const hasBody = outgoing[0]?.attachment === undefined;
  const messageIds: string[] = [];
  let attachmentCount = 0;
  for (const [index, item] of outgoing.entries()) {
    const itemReplyTo = inThread
      ? effectiveReplyTo
      : item.attachment !== undefined && hasBody && messageIds[0] !== undefined
        ? messageIds[0]
        : effectiveReplyTo;
    const argsOf = sendArgsOf(item, owner, itemReplyTo, inThread);
    try {
      const value = await deps
        .getCli()
        .json(
          [...argsOf.argv, '--idempotency-key', `${baseKey}-${index}`.slice(0, 50)],
          argsOf.options,
        );
      const data =
        typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
      const id = typeof data['message_id'] === 'string' ? data['message_id'] : undefined;
      if (id !== undefined) {
        messageIds.push(id);
        if (item.type === 'interactive') {
          try {
            await deps.onCardSent?.(id, {
              summary: item.cardSummary ?? '',
              ...(task === undefined ? {} : { taskId: task.id, taskTitle: task.title }),
            });
          } catch {
            // 索引写入失败不影响通知发送主流程。
          }
        } else if (item.attachment !== undefined && task !== undefined) {
          try {
            await deps.onCardSent?.(id, {
              summary: item.attachment.name,
              taskId: task.id,
              taskTitle: task.title,
            });
          } catch {
            // 索引写入失败不影响通知发送主流程。
          }
        }
      }
      if (item.attachment !== undefined) attachmentCount += 1;
    } catch (error) {
      const base = describeError(error);
      if (
        index === 0 &&
        task !== undefined &&
        task.archived !== true &&
        effectiveReplyTo === task.rootMessageId &&
        isRootMessageGoneError(base)
      ) {
        try {
          await deps.onRootMessageGone?.(task.id, task.sessionId, base);
        } catch {
          // 清理失败不掩盖根消息已失效的原始错误。
        }
        return failure(
          'root-message-gone',
          `Worker 根消息已被撤回或删除，已自动结束 Worker ${task.id}（${base}）`,
        );
      }
      const code = effectiveReplyTo === undefined ? 'send-failed' : 'reply-failed';
      if (index === 0) return failure(code, base);
      const first = messageIds[0];
      return {
        ok: false,
        error: {
          code,
          message: `${base}（已发送 ${index}/${outgoing.length} 条${first === undefined ? '' : `，第一条消息 ${first}`}；只补发剩余部分，不要重发整批）`,
          sentCount: index,
          ...(first === undefined ? {} : { firstMessageId: first }),
        },
      };
    }
  }
  const first = messageIds[0];
  return {
    ok: true,
    ...(first === undefined ? {} : { messageId: first }),
    ...(attachmentCount === 0 ? {} : { messageIds }),
    ...(attachmentCount === 0 ? {} : { attachmentCount }),
    ...(task === undefined ? {} : { taskSessionId: task.sessionId, taskTitle: task.title }),
  };
}

/** 判断飞书错误是否说明任务根消息已被撤回或删除。 */
function isRootMessageGoneError(message: string): boolean {
  return /\b(?:230011|230050|230110)\b|recalled|deleted|撤回|删除/i.test(message);
}

/** 一次调用的参数与运行选项：卡片走 stdin，附件走文件所在目录。 */
function sendArgsOf(
  item: Outgoing,
  owner: string,
  replyTo: string | undefined,
  replyInThread: boolean,
): { argv: string[]; options: { input?: string; cwd?: string } } {
  const target = replyTo === undefined ? ['--user-id', owner] : ['--message-id', replyTo];
  const command = replyTo === undefined ? '+messages-send' : '+messages-reply';
  const threadFlag = replyTo !== undefined && replyInThread ? ['--reply-in-thread'] : [];
  const prefix = ['im', command, '--as', 'bot', ...target, ...threadFlag];
  const attachment = item.attachment;
  if (attachment !== undefined) {
    return {
      argv: [...prefix, `--${attachment.kind}`, attachment.name],
      options: { cwd: attachment.dir },
    };
  }
  return {
    argv: [...prefix, '--msg-type', 'interactive', '--content', '-'],
    options: { input: item.body ?? '' },
  };
}

/** 构造工具定义。 */
export function buildNotifyTool(deps: NotifyToolDeps): ToolDefinition {
  return {
    name: NOTIFY_TOOL_NAME,
    description:
      '以飞书机器人身份给已绑定用户发送 100% 极简正交 Card 2.0 通知（由 title / status / text / sections 四个正交字段自由组合，并支持本地媒体附件、精确回复/Thread 回复及按 worker_id 路由到对应 Worker Thread），返回首条消息 id 与已发附件数。',
    parameters: parametersOf(NOTIFY_ARGS_SCHEMA),
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          messageId: { type: 'string' },
          messageIds: { type: 'array', items: { type: 'string' } },
          attachmentCount: { type: 'integer' },
          taskSessionId: { type: 'string' },
          taskTitle: { type: 'string' },
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              sentCount: { type: 'integer' },
              firstMessageId: { type: 'string' },
            },
            required: ['code', 'message'],
          },
        },
        required: ['ok'],
      },
      presentationMeta: (_args, value) => {
        const result = value as unknown as NotifyResult;
        if (!result.ok) return {};
        const meta: Record<string, string> = {};
        if (typeof result.taskSessionId === 'string' && result.taskSessionId.trim() !== '') {
          meta['taskSessionId'] = result.taskSessionId;
        }
        if (typeof result.taskTitle === 'string' && result.taskTitle.trim() !== '') {
          meta['taskTitle'] = result.taskTitle;
        }
        return meta;
      },
      render: (_args, value) => {
        const result = value as unknown as NotifyResult;
        if (result.ok) {
          const suffix = result.messageId === undefined ? '' : `（消息 ${result.messageId}）`;
          return [{ type: 'text', text: `已发送给用户${suffix}` }];
        }
        const error = result.error ?? { code: 'unknown', message: '发送失败' };
        if (error.code === 'not-bridge-session') return [{ type: 'text', text: error.message }];
        return [{ type: 'text', text: `发送失败（${error.code}）：${error.message}` }];
      },
    },
    async execute(args: unknown, exec: ToolRunContext) {
      if (!(await isAvailable(deps, exec.agent))) return notBridgeSession();
      try {
        const workspace = exec.agent?.session.header?.cwd ?? process.cwd();
        const sessionId = exec.agent?.session?.id;
        const result = await sendNotification(
          deps,
          args,
          workspace,
          typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined,
        );
        if (result.ok && typeof sessionId === 'string' && sessionId !== '') {
          deps.onDelivered?.(sessionId);
        }
        return result;
      } catch (error) {
        if (error instanceof BridgeError) return failure(error.code, error.message);
        return failure('send-failed', describeError(error));
      }
    },
  };
}
