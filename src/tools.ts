/**
 * `lark_notify` 工具：以 bot 身份向已绑定用户发送飞书消息，支持文本与卡片两种模式、
 * 可选精确回复某条用户消息、可选关联任务。导出 NOTIFY_TOOL 与 sendNotification。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type Attachment, AttachmentError, resolveAttachments } from './attachments.ts';
import type { LarkCli } from './cli.ts';
import {
  AUTO_CARD_MAX_TEXT_CHARS,
  AUTO_CARD_MAX_TEXT_LINES,
  MAX_MESSAGE_CHARS,
  NOTIFY_TOOL_NAME,
} from './constants.ts';
import { BridgeError } from './errors.ts';
import { buildCards, isNotifyStatus, NOTIFY_STATUSES, type NotifyStatus } from './notify-card.ts';
import type { ResolvedTask } from './notify-tasks.ts';
import { formatMetricsForBubble, type NotifyMetricsBlock } from './turn-metrics.ts';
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
  /** 带 task_id 且解析成功时的任务会话标识，只供界面使用。 */
  readonly taskSessionId?: string;
  /** 带 task_id 且解析成功时的任务名称，只供界面使用。 */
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
  /** 按 task_id 解析未结束任务；缺省时带 task_id 的调用报错。 */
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
  /** 可选：确定性采集本次通知底部要展示的运行指标脚注与执行详情。 */
  readonly resolveMetrics?: (context: {
    readonly dispatchSessionId?: string;
    readonly worker?: ResolvedTask;
  }) => NotifyMetricsBlock | undefined;
}

/** 工具依赖：发送依赖加桥接会话判定。 */
export interface NotifyToolDeps extends NotifyDeps {
  /** 判断 agent 所在的会话是否是桥接会话。 */
  readonly isBridgeAgent: (agent: Agent) => Promise<boolean>;
  /** 通知成功送达后回调。 */
  readonly onDelivered?: (sessionId: string) => void;
}

/** 参数 schema：`text` 与 `attachments` 至少提供一个，其余可选。 */
export const NOTIFY_ARGS_SCHEMA = z.object({
  text: z.string().describe('发给用户的 Markdown 正文；仅发 attachments 时可省略').optional(),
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
  mode: z
    .enum(['auto', 'text', 'card'])
    .describe('auto（默认，按长度/结构自动选气泡或卡片）；text 强制普通消息；card 强制卡片')
    .optional(),
  summary: z
    .string()
    .describe('可选短标题（建议 ≤20 字），仅需要醒目卡片标题时传入，日常短回复省略')
    .optional(),
  status: z
    .enum(NOTIFY_STATUSES)
    .describe(
      '语义状态：info（常规）/ progress（进展）/ done（完成）/ question（待确认）/ error（异常）；仅正式里程碑、拍板或异常时使用，日常短回复省略',
    )
    .optional(),
  worker_id: z
    .string()
    .describe(
      '关联的 Worker id（含已归档）；插件自动在该 Worker 的 Thread 内发送并附加运行指标脚注，text 中勿重复',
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

/** 围栏代码块开头（``` 或 ~~~）。 */
const FENCED_CODE_RE = /^ {0,3}(`{3,}|~{3,})/m;

/** Markdown 表格分隔行（例如 `| --- | :---: |`）。 */
const MARKDOWN_TABLE_RE = /^\|?[\s:-]+\|[\s|:-]+$/m;

/** 确定性载体路由：决定发普通气泡（text）还是 Card 2.0（card）。 */
export function resolveCarrier(input: {
  readonly mode?: 'auto' | 'text' | 'card';
  readonly text: string;
  readonly summary?: string;
  readonly status?: NotifyStatus;
}): 'text' | 'card' {
  if (input.mode === 'card') return 'card';
  if (input.mode === 'text') return 'text';
  if (input.summary !== undefined) {
    return 'card';
  }
  if (input.status !== undefined && input.status !== 'info') return 'card';
  const trimmed = input.text.trim();
  if (trimmed === '') return 'text';
  if (trimmed.length > AUTO_CARD_MAX_TEXT_CHARS) return 'card';
  const nonEmptyLines = trimmed.split(/\r?\n/).filter((line) => line.trim() !== '').length;
  if (nonEmptyLines > AUTO_CARD_MAX_TEXT_LINES) return 'card';
  if (FENCED_CODE_RE.test(trimmed) || MARKDOWN_TABLE_RE.test(trimmed)) return 'card';
  return 'text';
}

/** 一次待发送的消息：正文、卡片或一个附件。 */
interface Outgoing {
  readonly type: 'post' | 'interactive' | 'image' | 'file';
  readonly body?: string;
  readonly cardSummary?: string;
  readonly attachment?: Attachment;
}

/** 组织正文消息：text 模式不超过单条上限时发 post 富文本，超过时发正文铺开的卡片；card 模式走 Card 2.0。 */
function outgoingOf(
  mode: 'text' | 'card',
  text: string,
  summary: string | undefined,
  workerTitle: string | undefined,
  workerArchived: boolean | undefined,
  status: NotifyStatus | undefined,
  metrics: NotifyMetricsBlock | undefined,
): Outgoing[] {
  const hasText = text.trim() !== '';
  if (!hasText) return [];
  const cardOf = (title: string | undefined, plain: boolean): Outgoing[] =>
    buildCards({
      ...(title === undefined ? {} : { summary: title }),
      markdown: text,
      ...(status === undefined ? {} : { status }),
      ...(workerTitle === undefined ? {} : { workerTitle }),
      ...(workerArchived === true ? { workerArchived: true } : {}),
      ...(plain ? { plain: true } : {}),
      ...(metrics === undefined ? {} : { metrics }),
    }).map((card) => ({
      type: 'interactive',
      body: JSON.stringify(card),
      ...(title === undefined ? {} : { cardSummary: title }),
    }));
  if (mode === 'card') {
    return cardOf(summary, false);
  }
  const footer = metrics === undefined ? '' : formatMetricsForBubble(metrics);
  const full = footer === '' ? text : `${text}\n\n${footer}`;
  if (full.length > MAX_MESSAGE_CHARS) return cardOf(summary, true);
  return [{ type: 'post', body: full }];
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
 * 校验参数并发送通知。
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
    return failure('invalid-text', 'text 必须是非空字符串');
  }
  const text = typeof rawText === 'string' ? rawText : '';
  const rawAttachments = record['attachments'];
  if (
    rawAttachments !== undefined &&
    (!Array.isArray(rawAttachments) ||
      rawAttachments.some((item) => typeof item !== 'string' || item.trim() === ''))
  ) {
    return failure('invalid-attachments', 'attachments 必须是路径字符串数组');
  }
  const attachmentPaths = (rawAttachments ?? []) as string[];
  if (text.trim() === '' && attachmentPaths.length === 0) {
    return failure('invalid-args', 'text 与 attachments 至少要给出一个');
  }
  const reply = readOptionalText(record, 'reply_to', 'invalid-reply-to');
  if (reply.error !== undefined) return reply.error;
  const rawReplyInThread = record['reply_in_thread'];
  if (rawReplyInThread !== undefined && typeof rawReplyInThread !== 'boolean') {
    return failure('invalid-reply-in-thread', 'reply_in_thread 必须是布尔值');
  }
  const rawMode = record['mode'];
  if (rawMode !== undefined && rawMode !== 'auto' && rawMode !== 'text' && rawMode !== 'card') {
    return failure('invalid-mode', 'mode 只能是 auto、text 或 card');
  }
  const rawStatus = record['status'];
  if (rawStatus !== undefined && !isNotifyStatus(rawStatus)) {
    return failure('invalid-status', `status 只能是 ${NOTIFY_STATUSES.join(' / ')}`);
  }
  const status: NotifyStatus | undefined = rawStatus;
  const summary = readOptionalText(record, 'summary', 'invalid-summary');
  if (summary.error !== undefined) return summary.error;
  const mode = resolveCarrier({
    ...(rawMode === undefined ? {} : { mode: rawMode }),
    text,
    ...(summary.value === undefined ? {} : { summary: summary.value }),
    ...(status === undefined ? {} : { status }),
  });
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
  const metrics = deps.resolveMetrics?.({
    ...(dispatchSessionId === undefined ? {} : { dispatchSessionId }),
    ...(task === undefined ? {} : { worker: task }),
  });
  const outgoing: Outgoing[] = [
    ...outgoingOf(mode, text, summary.value, task?.title, task?.archived, status, metrics),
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
        if (item.type === 'interactive' && (item.cardSummary !== undefined || task !== undefined)) {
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

/** 一次调用的参数与运行选项：正文走 stdin，附件走文件所在目录。 */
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
  const content =
    item.type === 'post' ? ['--markdown', '-'] : ['--msg-type', 'interactive', '--content', '-'];
  return { argv: [...prefix, ...content], options: { input: item.body ?? '' } };
}

/** 构造工具定义。 */
export function buildNotifyTool(deps: NotifyToolDeps): ToolDefinition {
  return {
    name: NOTIFY_TOOL_NAME,
    description:
      '以飞书机器人身份给已绑定用户发送私聊消息（支持 Markdown 正文、本地附件、精确回复/Thread 回复及按 worker_id 路由到对应 Worker Thread）。mode 默认 auto，自动选择气泡或卡片，返回首条消息 id 与已发附件数。',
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
