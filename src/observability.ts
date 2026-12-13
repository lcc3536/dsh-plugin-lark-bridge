/**
 * 结构化可观测性日志：以 UTF-8 NDJSON 按本地日期滚动落盘，服务 AI 排障与性能分析。
 * 输出 `events-YYYY-MM-DD.jsonl`、`runtime-YYYY-MM-DD.jsonl`、`errors-YYYY-MM-DD.jsonl` 三条流。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { format } from 'node:util';
import type { BridgeEvent } from './bridge.ts';
import { PLUGIN_LABEL } from './constants.ts';
import type { ReactionEvent } from './reactions.ts';
import { isRecord } from './utils.ts';
import { toHostWorkspacePath } from './workspace-path.ts';

/** 日志默认保留天数。 */
export const LOG_RETENTION_DAYS = 30;

/** 工作区下的日志子目录名。 */
export const LOG_SUBDIR = 'logs';

/** 统一日志级别。 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** 统一事件来源域。 */
export type LogSource =
  | 'system'
  | 'bridge'
  | 'reaction'
  | 'session'
  | 'tool'
  | 'compaction'
  | 'task'
  | 'cordis';

/** 三条 NDJSON 落盘流。 */
export type LogStream = 'events' | 'runtime' | 'errors';

/** 关联键集合。 */
export interface LogIds {
  sessionId?: string;
  sessionRole?: 'dispatch' | 'worker';
  messageId?: string;
  messageIds?: readonly string[];
  taskId?: string;
  turn?: number;
  step?: number;
  callId?: string;
  reportId?: string;
  compactionId?: string;
}

/** 统一日志信封。 */
export interface LogEnvelope {
  readonly ts: string;
  readonly seq: number;
  readonly pid: number;
  readonly level: LogLevel;
  readonly source: LogSource;
  readonly event: string;
  readonly ok?: boolean;
  readonly durationMs?: number;
  readonly ids?: LogIds;
  readonly data: Record<string, unknown>;
}

/** 写入事件时的输入结构。 */
export interface EmitEntry {
  readonly stream?: 'events' | 'runtime';
  readonly ts?: Date;
  readonly level: LogLevel;
  readonly source: LogSource;
  readonly event: string;
  readonly ok?: boolean;
  readonly durationMs?: number;
  readonly ids?: LogIds;
  readonly data?: Record<string, unknown>;
}

/** 写入选项。 */
export interface EmitOptions {
  /** 是否允许将该条 warn/error/失败事件镜像到 errors 流，默认 true。 */
  readonly mirrorError?: boolean;
}

/** Cordis LoggerRecord 的最小结构。 */
export interface CordisLogRecord {
  readonly id?: number;
  readonly type?: string;
  readonly name?: string;
  readonly timestamp?: number;
  readonly meta?: unknown;
  readonly args?: readonly unknown[];
}

/** Cordis LoggerService.exporter 接收的导出器对象。 */
export interface CordisLogExporter {
  export(record: CordisLogRecord): void;
}

/** 支持 exporter 的 Cordis logger 最小接口。 */
export interface ExportableLogger {
  readonly buffer?: readonly CordisLogRecord[];
  exporter?(exporter: CordisLogExporter): () => void;
}

/** ObservabilityLogger 构造选项。 */
export interface ObservabilityOptions {
  readonly logDir?: string;
  readonly retentionDays?: number;
  readonly pid?: number;
  readonly now?: () => Date;
  readonly isDispatchSession?: (sessionId: string) => boolean;
}

const PREVIEW_MAX = 200;
const STRING_MAX = 2000;
const SENSITIVE_KEY_RE = /(token|secret|password|authorization|cookie|apikey|api_key|credential)/i;
const MANAGED_LOG_RE = /^(events|runtime|errors)-(\d{4}-\d{2}-\d{2})\.jsonl$/;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function pad3(value: number): string {
  return String(value).padStart(3, '0');
}

/** 格式化为带本地时区偏移的 ISO8601 时间戳。 */
export function formatLocalIso(date: Date): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}.${pad3(date.getMilliseconds())}` +
    `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
  );
}

/** 格式化为本地日期键 `YYYY-MM-DD`。 */
export function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 对字符串中的敏感凭据做脱敏并限制长度。 */
export function sanitizeString(value: string, maxLen = STRING_MAX): string {
  const masked = value
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]')
    .replace(/\b(t-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(cli_[a-f0-9]{12,})\b/gi, '$1(redacted)')
    .replace(/([?&](?:token|secret|key|access_token)=)[^&\s]+/gi, '$1[REDACTED]');
  return masked.length > maxLen
    ? `${masked.slice(0, maxLen)}…[+${masked.length - maxLen} chars]`
    : masked;
}

/** 生成用于日志预览的短文本（单行、脱敏、控长）。 */
export function previewText(value: unknown, maxLen = PREVIEW_MAX): string {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return sanitizeString(collapsed, maxLen);
}

/** 递归脱敏并控长任意 JSON 值。 */
export function sanitizeValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 4) return '[MaxDepth]';
  if (Array.isArray(value)) {
    const out = value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
    if (value.length > 20) out.push(`…[+${value.length - 20} items]`);
    return out;
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      out[key] = SENSITIVE_KEY_RE.test(key) ? '[REDACTED]' : sanitizeValue(item, depth + 1);
    }
    return out;
  }
  return sanitizeString(String(value));
}

function cleanIds(ids: LogIds | undefined): LogIds | undefined {
  if (ids === undefined) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ids)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? (out as LogIds) : undefined;
}

/**
 * 按工作区路径解析默认日志目录：`<hostWorkspaceRoot>/logs`。
 * 仅在工作区路径非空且宿主目录已存在时启用落盘，避免在测试或未配置状态下创建意外目录。
 */
export function logDirForWorkspace(
  workspaceRoot: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (workspaceRoot.trim() === '') return undefined;
  const hostRoot = toHostWorkspacePath(workspaceRoot, platform);
  if (hostRoot === '' || !existsSync(hostRoot)) return undefined;
  return join(hostRoot, LOG_SUBDIR);
}

/** 清理超过保留天数的历史滚动日志文件。 */
export function pruneOldLogs(dir: string, retentionDays: number, now: Date): number {
  if (retentionDays <= 0 || !existsSync(dir)) return 0;
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - retentionDays);
  let removed = 0;
  try {
    for (const entry of readdirSync(dir)) {
      const match = MANAGED_LOG_RE.exec(entry);
      if (match === null) continue;
      const dateStr = match[2];
      if (dateStr === undefined) continue;
      const fileDate = new Date(`${dateStr}T00:00:00`);
      if (Number.isNaN(fileDate.getTime()) || fileDate >= cutoff) continue;
      try {
        unlinkSync(join(dir, entry));
        removed += 1;
      } catch {
        // 文件可能被外部进程占用，下次滚动再清理。
      }
    }
  } catch {
    return removed;
  }
  return removed;
}

function mapCordisLevel(type: string | undefined): LogLevel {
  if (type === 'error') return 'error';
  if (type === 'warn') return 'warn';
  if (type === 'debug') return 'debug';
  return 'info';
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text);
    }
  }
  return parts.join('\n');
}

interface ParsedLarkMessageXml {
  readonly messageId: string;
  readonly replyTo?: string;
  readonly hasQuote: boolean;
  readonly chars: number;
  readonly preview: string;
}

function parseLarkMessagesXml(text: string): ParsedLarkMessageXml[] {
  const results: ParsedLarkMessageXml[] = [];
  const pattern = /<lark-message\b([^>]*)>([\s\S]*?)<\/lark-message>/g;
  for (const match of text.matchAll(pattern)) {
    const attrs = match[1] ?? '';
    const msgMatch = /message_id="([^"]+)"/.exec(attrs);
    const messageId = msgMatch?.[1]?.trim();
    if (messageId === undefined || messageId === '') continue;
    const replyMatch = /reply_to="([^"]+)"/.exec(attrs);
    const replyTo = replyMatch?.[1]?.trim();
    const inner = match[2] ?? '';
    const hasQuote = inner.includes('<quote');
    const body = inner.replace(/<quote[\s\S]*?<\/quote>/g, '').trim();
    results.push({
      messageId,
      ...(replyTo === undefined || replyTo === '' ? {} : { replyTo }),
      hasQuote,
      chars: body.length,
      preview: previewText(body),
    });
  }
  return results;
}

function parseToolArguments(raw: unknown): {
  readonly parsed: unknown;
  readonly rawChars: number;
} {
  if (typeof raw === 'string') {
    try {
      return { parsed: JSON.parse(raw) as unknown, rawChars: raw.length };
    } catch {
      return { parsed: raw, rawChars: raw.length };
    }
  }
  if (raw === undefined) return { parsed: {}, rawChars: 0 };
  try {
    return { parsed: raw, rawChars: JSON.stringify(raw).length };
  } catch {
    return { parsed: raw, rawChars: 0 };
  }
}

function summarizeToolArgs(
  toolName: string,
  args: unknown,
): { readonly ids?: LogIds; readonly data: Record<string, unknown> } {
  const { parsed, rawChars } = parseToolArguments(args);
  const record = isRecord(parsed) ? parsed : {};

  if (toolName === 'lark_notify') {
    const text = typeof record.text === 'string' ? record.text : '';
    const replyTo =
      typeof record.reply_to === 'string' && record.reply_to !== '' ? record.reply_to : undefined;
    const rawWorkerId =
      typeof record.worker_id === 'string' && record.worker_id !== ''
        ? record.worker_id
        : typeof record.task_id === 'string' && record.task_id !== ''
          ? record.task_id
          : undefined;
    const rawTitle =
      typeof record.title === 'string' && record.title.trim() !== ''
        ? record.title
        : typeof record.summary === 'string' && record.summary.trim() !== ''
          ? record.summary
          : undefined;
    const title = rawTitle === undefined ? undefined : previewText(rawTitle, 120);
    const sections = Array.isArray(record.sections) ? record.sections : [];
    const sectionsPreview = sections
      .map((item) =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Record<string, unknown>).title === 'string'
          ? String((item as Record<string, unknown>).title).trim()
          : '',
      )
      .filter((item) => item !== '')
      .join(' / ');
    const previewSource = text.trim() !== '' ? text : sectionsPreview;
    return {
      ids: {
        ...(replyTo === undefined ? {} : { messageId: replyTo }),
        ...(rawWorkerId === undefined ? {} : { taskId: rawWorkerId }),
      },
      data: {
        argsChars: rawChars,
        ...(replyTo === undefined ? {} : { replyTo }),
        ...(rawWorkerId === undefined ? {} : { taskId: rawWorkerId }),
        ...(title === undefined ? {} : { title, summary: title }),
        ...(sections.length === 0 ? {} : { sectionsCount: sections.length }),
        textChars: text.length,
        preview: previewText(previewSource),
      },
    };
  }

  if (toolName === 'session_create' || toolName === 'session_send') {
    const prompt =
      typeof record.prompt === 'string'
        ? record.prompt
        : typeof record.message === 'string'
          ? record.message
          : typeof record.text === 'string'
            ? record.text
            : '';
    const targetSessionId = typeof record.sessionId === 'string' ? record.sessionId : undefined;
    const workspace =
      typeof record.workspaceId === 'string'
        ? record.workspaceId
        : typeof record.cwd === 'string'
          ? record.cwd
          : undefined;
    const taskType = typeof record.taskType === 'string' ? record.taskType : undefined;
    const title = typeof record.title === 'string' ? record.title : undefined;
    return {
      data: {
        argsChars: rawChars,
        ...(targetSessionId === undefined ? {} : { targetSessionId }),
        ...(workspace === undefined ? {} : { workspace }),
        ...(taskType === undefined ? {} : { taskType }),
        ...(title === undefined ? {} : { title }),
        ...(prompt === ''
          ? {}
          : { promptChars: prompt.length, promptPreview: previewText(prompt) }),
      },
    };
  }

  if (toolName === 'task_report') {
    const taskId = typeof record.taskId === 'string' ? record.taskId : undefined;
    const reportId = typeof record.reportId === 'string' ? record.reportId : undefined;
    const status = typeof record.status === 'string' ? record.status : undefined;
    const summary = typeof record.summary === 'string' ? previewText(record.summary) : undefined;
    return {
      ids: {
        ...(taskId === undefined ? {} : { taskId }),
        ...(reportId === undefined ? {} : { reportId }),
      },
      data: {
        argsChars: rawChars,
        ...(status === undefined ? {} : { status }),
        ...(summary === undefined ? {} : { summary }),
      },
    };
  }

  const command = typeof record.command === 'string' ? record.command : undefined;
  const filePath =
    typeof record.file_path === 'string'
      ? record.file_path
      : typeof record.path === 'string'
        ? record.path
        : undefined;
  const description = typeof record.description === 'string' ? record.description : undefined;
  return {
    data: {
      argsChars: rawChars,
      ...(command === undefined ? {} : { command: previewText(command, 160) }),
      ...(filePath === undefined ? {} : { path: sanitizeString(filePath, 260) }),
      ...(description === undefined ? {} : { description: previewText(description, 120) }),
    },
  };
}

interface TurnStats {
  readonly turn: number;
  readonly startedAt: number;
  steps: number;
  toolCalls: number;
  toolErrors: number;
  compactions: number;
  compactionFailed: number;
  compactionMs: number;
  notifies: number;
  dispatches: number;
  readonly messageIds: Set<string>;
}

interface ActiveTool {
  readonly tool: string;
  readonly startedAt: number;
  readonly turn?: number;
  readonly step?: number;
  readonly ids?: LogIds;
  readonly argsData: Record<string, unknown>;
}

/**
 * 统一结构化日志落盘器。
 * 持有进程内序号、滚动日期与运行期耗时追踪表，不抛出异常阻断业务。
 */
export class ObservabilityLogger {
  private logDir: string | undefined;
  private readonly retentionDays: number;
  private readonly pid: number;
  private readonly now: () => Date;
  private readonly isDispatchSession: (sessionId: string) => boolean;
  private seq = 0;
  private lastPrunedDate = '';
  private readonly dispatchSessions = new Set<string>();
  private readonly turnStats = new Map<string, TurnStats>();
  private readonly activeTools = new Map<string, ActiveTool>();
  private readonly activeCompactions = new Map<
    string,
    { readonly startedAt: number; readonly sessionId: string }
  >();
  private readonly seenCordisIds = new Set<number>();
  private cordisDisposer: (() => void) | undefined;

  constructor(options: ObservabilityOptions = {}) {
    this.logDir = options.logDir;
    this.retentionDays = options.retentionDays ?? LOG_RETENTION_DAYS;
    this.pid = options.pid ?? process.pid;
    this.now = options.now ?? (() => new Date());
    this.isDispatchSession = options.isDispatchSession ?? (() => false);
  }

  /** 返回当前生效的日志目录；未启用落盘时返回 undefined。 */
  get currentLogDir(): string | undefined {
    return this.logDir;
  }

  /** 热更新日志输出目录；传入 undefined 暂停落盘。 */
  setLogDir(nextDir: string | undefined): void {
    this.logDir = nextDir;
    this.lastPrunedDate = '';
  }

  /** 将某个会话显式标记为调度会话。 */
  markDispatchSession(sessionId: string): void {
    if (sessionId !== '') this.dispatchSessions.add(sessionId);
  }

  /** 判定会话角色。 */
  roleOf(sessionId: string): 'dispatch' | 'worker' {
    if (this.dispatchSessions.has(sessionId) || this.isDispatchSession(sessionId)) {
      this.dispatchSessions.add(sessionId);
      return 'dispatch';
    }
    return 'worker';
  }

  /** 写入一条结构化事件，并按策略镜像到 errors 流。 */
  emit(entry: EmitEntry, options: EmitOptions = {}): LogEnvelope {
    this.seq += 1;
    const when = entry.ts ?? this.now();
    const cleanedIds = cleanIds(entry.ids);
    const sanitizedData = sanitizeValue(entry.data ?? {});
    const envelope: LogEnvelope = {
      ts: formatLocalIso(when),
      seq: this.seq,
      pid: this.pid,
      level: entry.level,
      source: entry.source,
      event: entry.event,
      ...(entry.ok === undefined ? {} : { ok: entry.ok }),
      ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
      ...(cleanedIds === undefined ? {} : { ids: cleanedIds }),
      data: isRecord(sanitizedData) ? sanitizedData : { value: sanitizedData },
    };

    const targetStream: 'events' | 'runtime' = entry.stream ?? 'events';
    this.writeLine(targetStream, when, envelope);

    const isErrorish = entry.level === 'warn' || entry.level === 'error' || entry.ok === false;
    if (isErrorish && options.mirrorError !== false) {
      this.writeLine('errors', when, envelope);
    }
    return envelope;
  }

  /** 挂载 Cordis logger exporter，并将历史 buffer 补落到 runtime/errors 流。 */
  attachCordisLogger(logger: unknown): () => void {
    this.cordisDisposer?.();
    this.cordisDisposer = undefined;
    if (logger === null || (typeof logger !== 'object' && typeof logger !== 'function')) {
      return () => undefined;
    }
    const exportable = logger as ExportableLogger;
    if (typeof exportable.exporter !== 'function') return () => undefined;

    const handleRecord = (record: CordisLogRecord): void => {
      if (typeof record.id === 'number') {
        if (this.seenCordisIds.has(record.id)) return;
        this.seenCordisIds.add(record.id);
        if (this.seenCordisIds.size > 4000) {
          const oldest = this.seenCordisIds.values().next().value;
          if (typeof oldest === 'number') this.seenCordisIds.delete(oldest);
        }
      }
      this.recordCordisLog(record);
    };

    if (Array.isArray(exportable.buffer)) {
      for (const item of exportable.buffer) {
        if (isRecord(item)) handleRecord(item as CordisLogRecord);
      }
    }

    const dispose = exportable.exporter({ export: handleRecord });
    this.cordisDisposer = () => {
      this.cordisDisposer = undefined;
      dispose();
    };
    return this.cordisDisposer;
  }

  /** 处理 DSH `session/event` 广播，产出 turn / compaction / tool / message 链路事件。 */
  recordSessionEvent(sessionId: string, event: unknown): void {
    if (sessionId === '' || !isRecord(event)) return;
    const type = typeof event.type === 'string' ? event.type : '';
    const data = isRecord(event.data) ? event.data : {};
    const nowMs = this.now().getTime();

    if (type === 'turn/start') {
      const turn = typeof data.turn === 'number' ? data.turn : 0;
      const role = this.roleOf(sessionId);
      this.turnStats.set(sessionId, {
        turn,
        startedAt: nowMs,
        steps: 0,
        toolCalls: 0,
        toolErrors: 0,
        compactions: 0,
        compactionFailed: 0,
        compactionMs: 0,
        notifies: 0,
        dispatches: 0,
        messageIds: new Set(),
      });
      this.emit({
        level: 'info',
        source: 'session',
        event: 'turn.start',
        ids: { sessionId, sessionRole: role, turn },
      });
      return;
    }

    if (type === 'turn/end') {
      const stats = this.turnStats.get(sessionId);
      this.turnStats.delete(sessionId);
      const role = this.roleOf(sessionId);
      const turn = typeof data.turn === 'number' ? data.turn : stats?.turn;
      const reason = isRecord(data.reason) ? data.reason : {};
      const kind = typeof reason.kind === 'string' ? reason.kind : 'unknown';
      const errMsg = typeof reason.message === 'string' ? reason.message : undefined;
      const ok = kind === 'completed';
      const durationMs = stats === undefined ? undefined : Math.max(0, nowMs - stats.startedAt);
      const messageIds = stats === undefined ? undefined : [...stats.messageIds];
      this.emit({
        level: ok ? 'info' : 'warn',
        source: 'session',
        event: 'turn.end',
        ok,
        ...(durationMs === undefined ? {} : { durationMs }),
        ids: {
          sessionId,
          sessionRole: role,
          ...(turn === undefined ? {} : { turn }),
          ...(messageIds === undefined || messageIds.length === 0 ? {} : { messageIds }),
        },
        data: {
          reason: kind,
          ...(errMsg === undefined ? {} : { error: errMsg }),
          ...(stats === undefined
            ? {}
            : {
                steps: stats.steps,
                toolCalls: stats.toolCalls,
                toolErrors: stats.toolErrors,
                compactions: stats.compactions,
                compactionFailed: stats.compactionFailed,
                compactionMs: stats.compactionMs,
                notifies: stats.notifies,
                dispatches: stats.dispatches,
              }),
        },
      });
      return;
    }

    if (type === 'compaction/start') {
      const compactionId = typeof data.compactionId === 'string' ? data.compactionId : '';
      if (compactionId !== '') {
        this.activeCompactions.set(compactionId, { startedAt: nowMs, sessionId });
      }
      return;
    }

    if (type === 'compaction/end') {
      const compactionId = typeof data.compactionId === 'string' ? data.compactionId : '';
      const active = compactionId === '' ? undefined : this.activeCompactions.get(compactionId);
      if (compactionId !== '') this.activeCompactions.delete(compactionId);
      const durationMs = active === undefined ? undefined : Math.max(0, nowMs - active.startedAt);
      const errorText =
        typeof data.error === 'string' && data.error !== '' ? data.error : undefined;
      const ok = errorText === undefined;
      const stats = this.turnStats.get(sessionId);
      if (stats !== undefined) {
        stats.compactions += 1;
        if (!ok) stats.compactionFailed += 1;
        if (durationMs !== undefined) stats.compactionMs += durationMs;
      }
      this.emit({
        level: ok ? 'info' : 'warn',
        source: 'compaction',
        event: 'compaction.end',
        ok,
        ...(durationMs === undefined ? {} : { durationMs }),
        ids: {
          sessionId,
          sessionRole: this.roleOf(sessionId),
          ...(stats === undefined ? {} : { turn: stats.turn }),
          ...(compactionId === '' ? {} : { compactionId }),
        },
        data: {
          ...(errorText === undefined ? {} : { error: errorText }),
        },
      });
      return;
    }

    if (type === 'user/message') {
      const text = extractTextFromContent(data.content);
      const parsedList = parseLarkMessagesXml(text);
      if (parsedList.length === 0) return;
      this.markDispatchSession(sessionId);
      const stats = this.turnStats.get(sessionId);
      for (const parsed of parsedList) {
        stats?.messageIds.add(parsed.messageId);
        this.emit({
          level: 'info',
          source: 'bridge',
          event: 'lark.msg.consumed',
          ids: {
            messageId: parsed.messageId,
            sessionId,
            sessionRole: 'dispatch',
            ...(stats === undefined ? {} : { turn: stats.turn }),
          },
          data: {
            ...(parsed.replyTo === undefined ? {} : { replyTo: parsed.replyTo }),
            hasQuote: parsed.hasQuote,
            chars: parsed.chars,
            preview: parsed.preview,
          },
        });
      }
      return;
    }

    if (type === 'step/start' || type === 'assistant/message') {
      const step = typeof data.step === 'number' ? data.step : undefined;
      const stats = this.turnStats.get(sessionId);
      if (stats !== undefined && step !== undefined && step > stats.steps) {
        stats.steps = step;
      }
      return;
    }

    if (type === 'tool/call') {
      const callId = typeof data.callId === 'string' ? data.callId : '';
      const toolName = typeof data.name === 'string' ? data.name : 'unknown';
      const step = typeof data.step === 'number' ? data.step : undefined;
      const stats = this.turnStats.get(sessionId);
      if (stats !== undefined) {
        stats.toolCalls += 1;
        if (step !== undefined && step > stats.steps) stats.steps = step;
        if (toolName === 'lark_notify') stats.notifies += 1;
        if (toolName === 'session_create' || toolName === 'session_send') stats.dispatches += 1;
      }
      const summarized = summarizeToolArgs(
        toolName,
        data.arguments !== undefined ? data.arguments : data.args,
      );
      if (callId !== '') {
        this.activeTools.set(callId, {
          tool: toolName,
          startedAt: nowMs,
          ...(stats === undefined ? {} : { turn: stats.turn }),
          ...(step === undefined ? {} : { step }),
          ...(summarized.ids === undefined ? {} : { ids: summarized.ids }),
          argsData: summarized.data,
        });
      }
      return;
    }

    if (type === 'tool/result') {
      const message = isRecord(data.message) ? data.message : undefined;
      const callId =
        typeof message?.toolCallId === 'string'
          ? message.toolCallId
          : typeof data.callId === 'string'
            ? data.callId
            : '';
      const active = callId === '' ? undefined : this.activeTools.get(callId);
      if (callId !== '') this.activeTools.delete(callId);
      const toolName =
        typeof data.name === 'string' && data.name !== '' ? data.name : (active?.tool ?? 'unknown');
      const errorObj = isRecord(data.error) ? data.error : undefined;
      const isError = message?.isError === true || errorObj !== undefined || data.isError === true;
      const durationMs = active === undefined ? undefined : Math.max(0, nowMs - active.startedAt);
      const resultText =
        message?.content !== undefined
          ? extractTextFromContent(message.content)
          : typeof data.result === 'string'
            ? data.result
            : data.result === undefined
              ? ''
              : (() => {
                  try {
                    return JSON.stringify(data.result);
                  } catch {
                    return String(data.result);
                  }
                })();
      const errorReason =
        typeof errorObj?.reason === 'string' && errorObj.reason !== ''
          ? errorObj.reason
          : typeof errorObj?.code === 'string' && errorObj.code !== ''
            ? errorObj.code
            : undefined;
      const step = typeof data.step === 'number' ? data.step : active?.step;
      const stats = this.turnStats.get(sessionId);
      if (stats !== undefined) {
        if (isError) stats.toolErrors += 1;
        if (step !== undefined && step > stats.steps) stats.steps = step;
      }
      const turn = active?.turn ?? (typeof data.turn === 'number' ? data.turn : stats?.turn);
      this.emit({
        level: isError ? 'warn' : 'info',
        source: 'tool',
        event: 'tool.end',
        ok: !isError,
        ...(durationMs === undefined ? {} : { durationMs }),
        ids: {
          sessionId,
          sessionRole: this.roleOf(sessionId),
          ...(turn === undefined ? {} : { turn }),
          ...(step === undefined ? {} : { step }),
          ...(callId === '' ? {} : { callId }),
          ...active?.ids,
        },
        data: {
          tool: toolName,
          ...(active?.argsData ?? {}),
          ...(errorReason === undefined ? {} : { error: errorReason }),
          resultChars: resultText.length,
          ...(resultText === '' ? {} : { resultPreview: previewText(resultText) }),
        },
      });
    }
  }

  /** 记录会话归档事件。 */
  recordSessionArchived(sessionId: string): void {
    if (sessionId === '') return;
    this.emit({
      level: 'info',
      source: 'session',
      event: 'session.archived',
      ids: { sessionId, sessionRole: this.roleOf(sessionId) },
    });
  }

  /** 将 EventBridge 的强类型观测事件直接落盘。 */
  recordBridgeEvent(event: BridgeEvent): void {
    switch (event.type) {
      case 'consumer.started':
        this.emit({ level: 'info', source: 'bridge', event: 'consumer.started', ok: true });
        return;
      case 'consumer.exited':
        this.emit({
          level: 'warn',
          source: 'bridge',
          event: 'consumer.exited',
          ok: false,
          data: { reason: event.reason },
        });
        return;
      case 'consumer.restarting':
        this.emit({
          level: 'info',
          source: 'bridge',
          event: 'consumer.restarting',
          data: { delayMs: event.delayMs },
        });
        return;
      case 'consumer.stderr':
        this.emit({
          level: 'warn',
          source: 'bridge',
          event: 'consumer.stderr',
          ok: false,
          data: { text: event.text },
        });
        return;
      case 'msg.dropped':
        this.emit({
          level: 'warn',
          source: 'bridge',
          event: 'lark.msg.dropped',
          ok: false,
          ids: { messageId: event.messageId },
          data: { reason: event.reason },
        });
        return;
      case 'msg.filtered':
        this.emit({
          level: 'warn',
          source: 'bridge',
          event: 'lark.msg.filtered',
          ok: false,
          ids: { messageId: event.messageId },
          data: {
            createdAt: event.createdAt,
            receivedAt: event.receivedAt,
            listenerStartAt: event.listenerStartAt,
          },
        });
        return;
      case 'msg.delivered':
        this.markDispatchSession(event.sessionId);
        this.emit({
          level: 'info',
          source: 'bridge',
          event: 'lark.msg.delivered',
          ok: true,
          ids: {
            messageId: event.messageId,
            sessionId: event.sessionId,
            sessionRole: 'dispatch',
          },
          data: {
            count: 1,
            created: event.created,
            createdAt: event.createdAt,
            receivedAt: event.receivedAt,
          },
        });
        return;
      case 'msg.failed':
        this.emit({
          level: 'warn',
          source: 'bridge',
          event: 'lark.msg.failed',
          ok: false,
          ids: { messageId: event.messageId },
          data: { error: event.error },
        });
        return;
    }
  }

  /** 将 MessageReactionTracker 的强类型观测事件直接落盘。 */
  recordReactionEvent(event: ReactionEvent): void {
    switch (event.type) {
      case 'state':
        this.emit({
          level: 'info',
          source: 'reaction',
          event: 'reaction.state',
          ids: {
            messageId: event.messageId,
            ...(event.sessionId === undefined ? {} : { sessionId: event.sessionId }),
          },
          data: { from: event.from, to: event.to, emoji: event.emoji },
        });
        return;
      case 'marked':
        this.emit({
          level: 'info',
          source: 'reaction',
          event: 'reaction.marked',
          ids: {
            sessionId: event.sessionId,
            ...(event.messageIds.length === 1 && event.messageIds[0] !== undefined
              ? { messageId: event.messageIds[0] }
              : {}),
            messageIds: event.messageIds,
          },
          data: { mark: event.mark },
        });
        return;
      case 'synced':
        this.emit({
          level: 'info',
          source: 'reaction',
          event: 'reaction.synced',
          ok: true,
          durationMs: event.durationMs,
          ids: { messageId: event.messageId },
          data: {
            state: event.state,
            emoji: event.emoji,
            ...(event.addId === undefined ? {} : { addId: event.addId }),
            ...(event.delId === undefined ? {} : { delId: event.delId }),
          },
        });
        return;
      case 'failed':
        this.emit({
          level: 'warn',
          source: 'reaction',
          event: 'reaction.failed',
          ok: false,
          ids: { messageId: event.messageId },
          data: {
            op: event.op,
            ...(event.emoji === undefined ? {} : { emoji: event.emoji }),
            ...(event.reactionId === undefined ? {} : { reactionId: event.reactionId }),
            error: event.error,
          },
        });
        return;
    }
  }

  /** 释放 exporter 订阅与内存状态。 */
  dispose(): void {
    this.cordisDisposer?.();
    this.cordisDisposer = undefined;
    this.turnStats.clear();
    this.activeTools.clear();
    this.activeCompactions.clear();
  }

  private recordCordisLog(record: CordisLogRecord): void {
    const when = typeof record.timestamp === 'number' ? new Date(record.timestamp) : this.now();
    const level = mapCordisLevel(record.type);
    const loggerName = typeof record.name === 'string' ? record.name : 'app';
    const rawArgs = Array.isArray(record.args) ? record.args : [];
    const text = rawArgs.length > 0 ? format(...rawArgs) : '';

    // 已经由结构化原生通道记录到 errors 流的警告不再重复镜像。
    const mirroredExternally =
      (loggerName === 'basic-compaction-engine' && text.startsWith('step compaction failed:')) ||
      this.isOwnStructuredWarning(loggerName, text);

    const shouldProjectWarning =
      (level === 'warn' || level === 'error') &&
      loggerName === 'lark-super-agent' &&
      !mirroredExternally;

    this.emit(
      {
        stream: 'runtime',
        ts: when,
        level,
        source: 'cordis',
        event: `logger.${level}`,
        data: { logger: loggerName, text },
      },
      { mirrorError: !mirroredExternally && !shouldProjectWarning },
    );

    if (shouldProjectWarning) {
      this.emit({
        ts: when,
        level,
        source: 'task',
        event: 'sa.warning',
        ok: false,
        data: { logger: loggerName, text },
      });
    }
  }

  private isOwnStructuredWarning(loggerName: string, text: string): boolean {
    if (loggerName !== PLUGIN_LABEL) return false;
    return (
      text.startsWith('lark-bridge: failed to add reaction ') ||
      text.startsWith('lark-bridge: failed to delete reaction ') ||
      text.startsWith('lark-bridge: event consumer exited ') ||
      text.startsWith('lark-bridge: consumer stderr: ') ||
      text.startsWith('lark-bridge: dropped ') ||
      text.startsWith('lark-bridge: filtered ') ||
      text.startsWith('lark-bridge: failed ')
    );
  }

  private writeLine(stream: LogStream, when: Date, envelope: LogEnvelope): void {
    const dir = this.logDir;
    if (dir === undefined) return;
    const dateKey = formatLocalDate(when);
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      if (this.lastPrunedDate !== dateKey) {
        this.lastPrunedDate = dateKey;
        pruneOldLogs(dir, this.retentionDays, when);
      }
      appendFileSync(
        join(dir, `${stream}-${dateKey}.jsonl`),
        `${JSON.stringify(envelope)}\n`,
        'utf8',
      );
    } catch {
      // 日志落盘失败不阻断业务主流程。
    }
  }
}
