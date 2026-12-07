/**
 * `lark_notify` 工具：以 bot 身份向已绑定用户发送飞书消息，支持文本与卡片两种模式、
 * 可选精确回复某条用户消息、可选关联任务。导出 NOTIFY_TOOL 与 sendNotification。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type Attachment, AttachmentError, resolveAttachments } from './attachments.ts';
import type { LarkCli } from './cli.ts';
import { MAX_MESSAGE_CHARS, NOTIFY_TOOL_NAME } from './constants.ts';
import { BridgeError } from './errors.ts';
import {
  buildCards,
  isNotifyStatus,
  NOTIFY_STATUSES,
  type NotifyStatus,
  titleLine,
} from './notify-card.ts';
import type { ResolvedTask } from './notify-tasks.ts';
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
}

/** 工具依赖：发送依赖加桥接会话判定。 */
export interface NotifyToolDeps extends NotifyDeps {
  /** 判断 agent 所在的会话是否是桥接会话。 */
  readonly isBridgeAgent: (agent: Agent) => Promise<boolean>;
  /** 通知成功送达后回调。 */
  readonly onDelivered?: (sessionId: string) => void;
}

/** 参数 schema：`text`、`highlights`、`attachments` 至少提供一个，其余可选。 */
export const NOTIFY_ARGS_SCHEMA = z.object({
  text: z
    .string()
    .describe(
      '要发送给用户的 Markdown 正文；text 模式超过单条上限时插件自动改发卡片；带 highlights 或 attachments 时可省略',
    )
    .optional(),
  attachments: z
    .array(z.string())
    .describe(
      '要发送的本地文件路径，最多 10 个；先按会话工作目录解析，再按完整路径解析。图片按图片消息发出，其余按文件消息发出',
    )
    .optional(),
  reply_to: z.string().describe('要回复的用户消息 message_id；省略时直接发送').optional(),
  mode: z
    .enum(['text', 'card'])
    .describe(
      'text（默认）发送渲染 Markdown 的普通消息；card 发送卡片：summary 常显，text 短文直出、长文自动分章节折叠',
    )
    .optional(),
  summary: z
    .string()
    .describe('card 模式必填（仅传 highlights 时可省略）：一句总结，例如「xxx 任务需要确认」')
    .optional(),
  status: z
    .enum(NOTIFY_STATUSES)
    .describe(
      '通知语义状态：info（常规）/ progress（进展）/ done（已完成）/ question（待确认）/ error（异常或阻塞）；卡片模式下自动映射顶栏颜色、图标、状态胶囊与会话列表预览',
    )
    .optional(),
  highlights: z
    .string()
    .describe(
      '卡片顶部常显的核心结论或待确认问题（3-5 行 Markdown，不折叠）；传入且未显式指定 mode=text 时自动以卡片发送',
    )
    .optional(),
  task_id: z
    .string()
    .describe('关联的任务 id；插件在通知开头补写「名称 (id)」，text 里不要重复')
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

/** 一次待发送的消息：正文、卡片或一个附件。 */
interface Outgoing {
  readonly type: 'post' | 'interactive' | 'image' | 'file';
  readonly body?: string;
  readonly attachment?: Attachment;
}

/** 组织正文消息：文本模式不超过单条上限时发一条 post 富文本，超过时发正文铺开的卡片。 */
function outgoingOf(
  mode: 'text' | 'card',
  text: string,
  summary: string | undefined,
  taskLabel: string | undefined,
  status: NotifyStatus | undefined,
  highlights: string | undefined,
): Outgoing[] {
  const hasText = text.trim() !== '';
  const hasHighlights = highlights !== undefined && highlights.trim() !== '';
  if (!hasText && !hasHighlights) return [];
  const cardOf = (title: string, plain: boolean): Outgoing[] =>
    buildCards({
      summary: title,
      markdown: text,
      ...(status === undefined ? {} : { status }),
      ...(hasHighlights ? { highlights } : {}),
      ...(taskLabel === undefined ? {} : { taskLabel }),
      ...(plain ? { plain: true } : {}),
    }).map((card) => ({ type: 'interactive', body: JSON.stringify(card) }));
  if (mode === 'card') {
    const resolvedTitle = summary ?? titleLine(highlights ?? text);
    return cardOf(resolvedTitle, false);
  }
  const combined =
    hasHighlights && hasText
      ? `${highlights}\n\n${text}`
      : hasHighlights
        ? (highlights ?? '')
        : text;
  const full = taskLabel === undefined ? combined : `${taskLabel}\n\n${combined}`;
  if (full.length > MAX_MESSAGE_CHARS) return cardOf(titleLine(combined), true);
  return [{ type: 'post', body: full }];
}

/** 解析 task_id；失败返回统一的错误结果。 */
async function resolveTaskOrFail(
  deps: NotifyDeps,
  taskId: string,
): Promise<{ task?: ResolvedTask; error?: NotifyResult }> {
  if (deps.resolveTask === undefined) {
    return { error: failure('task-ledger-unavailable', '任务台账不可用，无法按 task_id 发送') };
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
 * @param deps - 配置、CLI、用户标识与任务解析来源。
 * @param args - 工具参数。
 * @param workspace - 会话工作目录，附件按它解析；缺省用进程工作目录。
 * @returns 发送结果；失败以结果返回，不抛异常。
 */
export async function sendNotification(
  deps: NotifyDeps,
  args: unknown,
  workspace: string = process.cwd(),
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
  const highlightsArg = readOptionalText(record, 'highlights', 'invalid-highlights');
  if (highlightsArg.error !== undefined) return highlightsArg.error;
  const highlights = highlightsArg.value;
  if (text.trim() === '' && highlights === undefined && attachmentPaths.length === 0) {
    return failure('invalid-args', 'text、highlights 与 attachments 至少要给出一个');
  }
  const reply = readOptionalText(record, 'reply_to', 'invalid-reply-to');
  if (reply.error !== undefined) return reply.error;
  const rawMode = record['mode'];
  if (rawMode !== undefined && rawMode !== 'text' && rawMode !== 'card') {
    return failure('invalid-mode', 'mode 只能是 text 或 card');
  }
  const rawStatus = record['status'];
  if (rawStatus !== undefined && !isNotifyStatus(rawStatus)) {
    return failure('invalid-status', `status 只能是 ${NOTIFY_STATUSES.join(' / ')}`);
  }
  const status: NotifyStatus | undefined = rawStatus;
  // 传入 highlights 且未显式指定 mode=text 时自动以卡片发送，确保顶部高亮区生效。
  const mode: 'text' | 'card' =
    rawMode === 'card' || (rawMode === undefined && highlights !== undefined) ? 'card' : 'text';
  const summary = readOptionalText(record, 'summary', 'invalid-summary');
  if (summary.error !== undefined) return summary.error;
  if (
    rawMode === 'card' &&
    text.trim() !== '' &&
    highlights === undefined &&
    summary.value === undefined
  ) {
    return failure('invalid-summary', 'card 模式必须提供非空 summary');
  }
  const taskArg = readOptionalText(record, 'task_id', 'invalid-task-id');
  if (taskArg.error !== undefined) return taskArg.error;
  const owner = deps.getOwner();
  if (owner === undefined || owner === '') {
    return failure('owner-missing', '尚未确定已绑定用户，请在终端登录后重新检测');
  }
  let task: ResolvedTask | undefined;
  if (taskArg.value !== undefined) {
    const resolved = await resolveTaskOrFail(deps, taskArg.value);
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
  const outgoing: Outgoing[] = [
    ...outgoingOf(
      mode,
      text,
      summary.value,
      task === undefined ? undefined : `${task.title} (${task.id})`,
      status,
      highlights,
    ),
    ...attachments.map(
      (attachment): Outgoing => ({
        type: attachment.kind,
        attachment,
      }),
    ),
  ];
  const baseKey = `lark-notify-${randomUUID()}`;
  const messageIds: string[] = [];
  let attachmentCount = 0;
  for (const [index, item] of outgoing.entries()) {
    const argsOf = sendArgsOf(item, owner, reply.value);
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
      if (id !== undefined) messageIds.push(id);
      if (item.attachment !== undefined) attachmentCount += 1;
    } catch (error) {
      const code = reply.value === undefined ? 'send-failed' : 'reply-failed';
      const base = describeError(error);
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

/** 一次调用的参数与运行选项：正文走 stdin，附件走文件所在目录。 */
function sendArgsOf(
  item: Outgoing,
  owner: string,
  replyTo: string | undefined,
): { argv: string[]; options: { input?: string; cwd?: string } } {
  const target = replyTo === undefined ? ['--user-id', owner] : ['--message-id', replyTo];
  const command = replyTo === undefined ? '+messages-send' : '+messages-reply';
  const prefix = ['im', command, '--as', 'bot', ...target];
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
      'lark_notify：以飞书机器人身份给已绑定的用户发送消息。只发往用户与机器人的私聊，不接受其他接收目标。可选 reply_to 精确回复某条用户消息；正文按 Markdown 渲染，mode 为 card 或传入 highlights 时发送卡片（summary 常显、status 映射顶栏主题色与状态标签、highlights 顶部高亮常显、text 短文直出、长文自动分章节折叠）；attachments 按顺序逐个发送本地文件，图片按图片消息、其余按文件消息，最多 10 个；task_id 关联任务，插件在通知开头补写任务名。成功返回第一条消息标识与已发附件条数。',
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
        const result = await sendNotification(deps, args, workspace);
        const sessionId = exec.agent?.session?.id;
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
