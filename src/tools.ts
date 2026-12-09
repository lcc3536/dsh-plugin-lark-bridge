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
import {
  buildCards,
  isNotifyStatus,
  NOTIFY_STATUSES,
  type NotifyStatus,
  type NotifyTable,
  type NotifyTableCell,
  type NotifyTableColumn,
  TABLE_COLUMN_TYPES,
  TABLE_MAX_COLUMNS,
  TABLE_MAX_ROWS,
  type TableColumnType,
  tableToMarkdown,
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
}

/** 工具依赖：发送依赖加桥接会话判定。 */
export interface NotifyToolDeps extends NotifyDeps {
  /** 判断 agent 所在的会话是否是桥接会话。 */
  readonly isBridgeAgent: (agent: Agent) => Promise<boolean>;
  /** 通知成功送达后回调。 */
  readonly onDelivered?: (sessionId: string) => void;
}

/** 表格参数的 zod schema。 */
const NOTIFY_TABLE_SCHEMA = z.object({
  columns: z
    .array(
      z.object({
        key: z.string().describe('列字段键'),
        title: z.string().describe('表头显示名'),
        type: z
          .enum(TABLE_COLUMN_TYPES)
          .describe('列类型：text（默认）/ number / tag（自动彩色标签）/ markdown')
          .optional(),
      }),
    )
    .describe(`列定义，1–${TABLE_MAX_COLUMNS} 列`),
  rows: z
    .array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])))
    .describe(`数据行，最多 ${TABLE_MAX_ROWS} 行`),
});

/** 参数 schema：`text`、`table`、`attachments` 至少提供一个，其余可选。 */
export const NOTIFY_ARGS_SCHEMA = z.object({
  text: z
    .string()
    .describe(
      '要发送给用户的 Markdown 正文；mode 默认 auto 时自动按长度/结构选气泡或卡片；带 table 或 attachments 时可省略',
    )
    .optional(),
  attachments: z
    .array(z.string())
    .describe(
      '要发送的本地文件路径，最多 10 个；先按会话工作目录解析，再按完整路径解析。图片按图片消息发出，其余按文件消息发出',
    )
    .optional(),
  reply_to: z.string().describe('要回复的用户消息 message_id；省略时直接发送').optional(),
  reply_in_thread: z
    .boolean()
    .describe(
      '是否在目标消息下以私聊话题（Thread）形式回复；带 worker_id 时默认自动回复到该 Worker 的根消息 Thread',
    )
    .optional(),
  mode: z
    .enum(['auto', 'text', 'card'])
    .describe(
      'auto（默认）由插件按内容形态自动路由：短文本发气泡，中长文/含代码块或表格/带状态或 summary/table 自动升格卡片；text 强制普通消息；card 强制卡片',
    )
    .optional(),
  summary: z
    .string()
    .describe(
      '卡片顶部标题（一句话总结）；有就写、没有就不写，省略时不从正文硬抠标题（纯 info 渲染无顶栏极简卡，非 info/已结束仅显示状态标题）',
    )
    .optional(),
  status: z
    .enum(NOTIFY_STATUSES)
    .describe(
      '通知语义状态：info（常规）/ progress（进展）/ done（已完成）/ question（待确认）/ error（异常或阻塞）；非 info 状态自动走卡片并映射顶栏颜色、图标、状态胶囊与会话列表预览',
    )
    .optional(),
  table: NOTIFY_TABLE_SCHEMA.describe(
    '原生结构化数据表格（适合多任务总览、方案对比、多文件结果清单）；卡片模式渲染为飞书原生 table（≥4 列自动宽屏），mode=text 时降级为 Markdown 表格',
  ).optional(),
  worker_id: z
    .string()
    .describe(
      '关联的 Worker id（含已归档 Worker）；插件自动在其根消息 Thread 内发送并补写「名称 (id)」（气泡在开头，卡片在底部），text 里不要重复',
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

/** 校验并解析可选 `table` 参数。 */
function parseTable(raw: unknown): { value?: NotifyTable; error?: NotifyResult } {
  if (raw === undefined) return {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { error: failure('invalid-table', 'table 必须是包含 columns 和 rows 的对象') };
  }
  const record = raw as Record<string, unknown>;
  const rawColumns = record['columns'];
  const rawRows = record['rows'];
  if (
    !Array.isArray(rawColumns) ||
    rawColumns.length === 0 ||
    rawColumns.length > TABLE_MAX_COLUMNS
  ) {
    return {
      error: failure('invalid-table', `table.columns 必须是 1–${TABLE_MAX_COLUMNS} 个列定义数组`),
    };
  }
  if (!Array.isArray(rawRows) || rawRows.length > TABLE_MAX_ROWS) {
    return {
      error: failure('invalid-table', `table.rows 必须是数组且不超过 ${TABLE_MAX_ROWS} 行`),
    };
  }
  const columns: NotifyTableColumn[] = [];
  const seenKeys = new Set<string>();
  for (const item of rawColumns) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { error: failure('invalid-table', 'table.columns 每项必须是对象') };
    }
    const col = item as Record<string, unknown>;
    const key = typeof col['key'] === 'string' ? col['key'].trim() : '';
    const title = typeof col['title'] === 'string' ? col['title'].trim() : '';
    if (key === '' || title === '') {
      return { error: failure('invalid-table', 'table.columns 每项必须提供非空 key 与 title') };
    }
    if (seenKeys.has(key)) {
      return { error: failure('invalid-table', `table.columns 存在重复的列 key：${key}`) };
    }
    seenKeys.add(key);
    const rawType = col['type'];
    if (
      rawType !== undefined &&
      (typeof rawType !== 'string' || !(TABLE_COLUMN_TYPES as readonly string[]).includes(rawType))
    ) {
      return {
        error: failure(
          'invalid-table',
          `table.columns[].type 只能是 ${TABLE_COLUMN_TYPES.join(' / ')}`,
        ),
      };
    }
    columns.push({
      key,
      title,
      ...(rawType === undefined ? {} : { type: rawType as TableColumnType }),
    });
  }
  const rows: Record<string, NotifyTableCell>[] = [];
  for (const item of rawRows) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { error: failure('invalid-table', 'table.rows 每项必须是键值对象') };
    }
    const row: Record<string, NotifyTableCell> = {};
    for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
      if (v === undefined || v === null) continue;
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
        return { error: failure('invalid-table', 'table.rows 单元格只允许字符串、数字或布尔值') };
      }
      row[k] = v;
    }
    rows.push(row);
  }
  return { value: { columns, rows } };
}

/** 确定性载体路由：决定发普通气泡（text）还是 Card 2.0（card）。 */
export function resolveCarrier(input: {
  readonly mode?: 'auto' | 'text' | 'card';
  readonly text: string;
  readonly summary?: string;
  readonly status?: NotifyStatus;
  readonly table?: NotifyTable;
}): 'text' | 'card' {
  if (input.mode === 'card') return 'card';
  if (input.mode === 'text') return 'text';
  if (input.table !== undefined || input.summary !== undefined) {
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
  taskLabel: string | undefined,
  taskArchived: boolean | undefined,
  status: NotifyStatus | undefined,
  table: NotifyTable | undefined,
): Outgoing[] {
  const hasText = text.trim() !== '';
  const hasTable = table !== undefined;
  if (!hasText && !hasTable) return [];
  const cardOf = (title: string | undefined, plain: boolean): Outgoing[] =>
    buildCards({
      ...(title === undefined ? {} : { summary: title }),
      markdown: text,
      ...(status === undefined ? {} : { status }),
      ...(hasTable ? { table } : {}),
      ...(taskLabel === undefined ? {} : { taskLabel }),
      ...(taskArchived === true ? { taskArchived: true } : {}),
      ...(plain ? { plain: true } : {}),
    }).map((card) => ({
      type: 'interactive',
      body: JSON.stringify(card),
      ...(title === undefined ? {} : { cardSummary: title }),
    }));
  if (mode === 'card') {
    return cardOf(summary, false);
  }
  const parts: string[] = [];
  if (hasTable) parts.push(tableToMarkdown(table));
  if (hasText) parts.push(text);
  const combined = parts.join('\n\n');
  const full = taskLabel === undefined ? combined : `${taskLabel}\n\n${combined}`;
  if (full.length > MAX_MESSAGE_CHARS) return cardOf(summary, true);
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
  const tableArg = parseTable(record['table']);
  if (tableArg.error !== undefined) return tableArg.error;
  const table = tableArg.value;
  if (text.trim() === '' && table === undefined && attachmentPaths.length === 0) {
    return failure('invalid-args', 'text、table 与 attachments 至少要给出一个');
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
    ...(table === undefined ? {} : { table }),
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
  const outgoing: Outgoing[] = [
    ...outgoingOf(
      mode,
      text,
      summary.value,
      task === undefined ? undefined : `${task.title} (${task.id})`,
      task?.archived,
      status,
      table,
    ),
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
          `任务根消息已被撤回或删除，已自动结束任务 ${task.id}（${base}）`,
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
      'lark_notify：以飞书机器人身份给已绑定的用户发送消息。只发往用户与机器人的私聊，不接受其他接收目标。可选 reply_to 精确回复某条用户消息、reply_in_thread 开启私聊话题（Thread）回复；带 worker_id 时插件自动在该 Worker 根消息 Thread 内发送正文与全部附件，并补写名称（气泡在开头、卡片在底部）；mode 默认 auto，由插件按内容形态自动路由（短文发气泡，中长文/含代码块或表格/带状态或 summary/table 自动升格卡片）；卡片支持 6 态主题色与单胶囊、可选一句话 summary（省略时不硬抠正文）、table 原生数据表格（≥4 列自动宽屏）以及正文按最高级标题平铺折叠（全部默认收起）；attachments 按顺序逐个发送本地文件，最多 10 个。成功返回第一条消息标识与已发附件条数。',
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
