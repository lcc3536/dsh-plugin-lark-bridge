/**
 * 被引消息：按 `reply_to` 读取原消息并渲染 `<quote>` 块。
 * 导出 QuotedMessage、QuotedCardMeta、LookupCardMeta、readQuoted、toQuotedMessage、truncateQuote 与 formatQuote。
 */
import type { LarkCli } from './cli.ts';
import { QUOTE_MAX_CHARS, QUOTE_TIMEOUT_MS } from './constants.ts';
import { escapeAttribute, formatTime, isRecord, splitText } from './utils.ts';

/** 发送者身份。 */
export type QuoteFrom = 'user' | 'bot';

/** 引用正文的呈现分支。 */
export type QuoteKind = 'text' | 'forwarded' | 'other';

/** 本地卡片索引的最小元信息视图（用于 interactive 引用解析兜底）。 */
export interface QuotedCardMeta {
  readonly summary?: string;
  readonly taskId?: string;
  readonly taskTitle?: string;
}

/** 按 message_id 查询本地卡片索引的回调。 */
export type LookupCardMeta = (
  messageId: string,
) => QuotedCardMeta | undefined | Promise<QuotedCardMeta | undefined>;

/** 一条被引消息的呈现模型。 */
export interface QuotedMessage {
  /** 被引消息标识。 */
  readonly messageId: string;
  /** 发送者身份。 */
  readonly from: QuoteFrom;
  /** 已格式化时间；不可得为空串。 */
  readonly time: string;
  /** 渲染分支。 */
  readonly kind: QuoteKind;
  /** 截断前的正文或类型占位。 */
  readonly text: string;
  /** 读取失败标记。 */
  readonly unavailable: boolean;
}

/** 读取身份顺序：user 优先，bot 兜底。 */
const IDENTITIES: readonly QuoteFrom[] = ['user', 'bot'];

/** 读取失败时的引用模型。 */
function unavailableQuote(messageId: string): QuotedMessage {
  return { messageId, from: 'user', time: '', kind: 'text', text: '', unavailable: true };
}

/** 从 mget 输出中取出第一条消息。 */
function firstMessage(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const messages = value['messages'];
  if (!Array.isArray(messages)) return undefined;
  const first: unknown = messages[0];
  return isRecord(first) ? first : undefined;
}

/** mget 已格式化的时间文本（`YYYY-MM-DD HH:mm[:ss]`）。 */
const MGET_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/;

/** 归一时间：mget 已在本机时区格式化，直接沿用；其他形式交给 formatTime。 */
function quoteTime(value: unknown): string {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (MGET_TIME.test(text)) return text.length === 16 ? `${text}:00` : text;
  return formatTime(text);
}

/** 飞书对不支持或脱敏卡片返回的无意义占位文案。 */
const INTERACTIVE_PLACEHOLDER =
  /^(?:\[interactive(?:\s+card|\s*消息)?\]|\[卡片\]|请升级至最新版本客户端[，,]?以查看内容[。.]?)$/i;

/** 返回去除首尾空白后的非空文本；若是无意义占位文案则返回 undefined。 */
function meaningfulText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (text === '' || INTERACTIVE_PLACEHOLDER.test(text)) return undefined;
  return text;
}

/** 从字符串或 `{ content | text }` 对象中提取有效文本。 */
function cardTextField(value: unknown): string | undefined {
  if (typeof value === 'string') return meaningfulText(value);
  if (isRecord(value)) {
    return meaningfulText(value['content']) ?? meaningfulText(value['text']);
  }
  return undefined;
}

/** 还原 `<card ...>` 属性值中的常见 XML 实体。 */
function decodeXmlEntities(text: string): string {
  return text
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

/** 从 Card 2.0 / 1.0 / OpenAPI 精简版的 `elements` 递归提取可读文本片段。 */
function extractCardElementsText(
  elements: unknown,
  limit = QUOTE_MAX_CHARS + 64,
): string | undefined {
  const lines: string[] = [];
  let length = 0;

  const pushLine = (raw: unknown): void => {
    if (length >= limit) return;
    const text = meaningfulText(raw);
    if (text === undefined) return;
    lines.push(text);
    length += text.length + 1;
  };

  const visit = (node: unknown): void => {
    if (length >= limit || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      // OpenAPI 精简交互卡片的 elements 常为二维数组：[ [ { tag: 'text', text: '...' }, ... ] ]。
      if (
        node.length > 0 &&
        node.every((item) => isRecord(item) && typeof item['text'] === 'string')
      ) {
        const inline = node
          .map((item) => String((item as Record<string, unknown>)['text'] ?? ''))
          .join('')
          .trim();
        pushLine(inline);
        return;
      }
      for (const item of node) visit(item);
      return;
    }
    if (!isRecord(node)) return;
    const tag = node['tag'];
    if (tag === 'markdown' || tag === 'plain_text' || tag === 'lark_md') {
      pushLine(node['content']);
      return;
    }
    if (tag === 'text' || tag === 'a' || tag === 'at') {
      pushLine(node['text'] ?? node['content']);
      return;
    }
    if (tag === 'div') {
      pushLine(cardTextField(node['text']));
      if (Array.isArray(node['fields'])) {
        for (const field of node['fields']) {
          if (isRecord(field)) pushLine(cardTextField(field['text']));
        }
      }
      return;
    }
    if (tag === 'column_set' && Array.isArray(node['columns'])) {
      for (const col of node['columns']) {
        if (isRecord(col)) visit(col['elements']);
      }
      return;
    }
    if (tag === 'collapsible_panel') {
      const before = lines.length;
      visit(node['elements']);
      if (lines.length === before && isRecord(node['header'])) {
        pushLine(cardTextField(node['header']['title']));
      }
      return;
    }
    if (Array.isArray(node['elements'])) {
      visit(node['elements']);
    }
  };

  visit(elements);
  return lines.length === 0 ? undefined : lines.join('\n');
}

/** 解析 `lark-cli` 预渲染的 `<card title="..." subtitle="...">...</card>` 文本。 */
function parseCardMarkup(
  content: string,
): { title?: string; subtitle?: string; body?: string } | undefined {
  if (!/^<card(?:\s|>|\/)/i.test(content)) return undefined;
  let quoteChar: '"' | "'" | null = null;
  let closeIndex = -1;
  for (let i = 5; i < content.length; i += 1) {
    const ch = content[i];
    if (quoteChar !== null) {
      if (ch === quoteChar) quoteChar = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
    } else if (ch === '>') {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex === -1) return undefined;
  const openTag = content.slice(0, closeIndex + 1);
  const selfClosing = openTag.endsWith('/>');
  const attrSource = openTag.slice(5, selfClosing ? -2 : -1);
  let title: string | undefined;
  let subtitle: string | undefined;
  const attrPattern = /\b(title|subtitle)=("([^"]*)"|'([^']*)')/gi;
  for (const match of attrSource.matchAll(attrPattern)) {
    const key = match[1]?.toLowerCase();
    const rawValue = match[3] ?? match[4] ?? '';
    const decoded = meaningfulText(decodeXmlEntities(rawValue));
    if (decoded === undefined) continue;
    if (key === 'title') title = decoded;
    if (key === 'subtitle') subtitle = decoded;
  }
  let body: string | undefined;
  if (!selfClosing) {
    const inner = content
      .slice(closeIndex + 1)
      .replace(/<\/card>\s*$/i, '')
      .trim();
    body = meaningfulText(inner);
  }
  return {
    ...(title === undefined ? {} : { title }),
    ...(subtitle === undefined ? {} : { subtitle }),
    ...(body === undefined ? {} : { body }),
  };
}

/** 解析 `interactive` 消息内容（支持 `<card>` 预渲染、Card 2.0/1.0 JSON、OpenAPI 精简 JSON 与纯文本）。 */
function parseInteractiveContent(content: string): {
  title?: string;
  subtitle?: string;
  body?: string;
} {
  const trimmed = content.trim();
  if (trimmed === '') return {};

  const markup = parseCardMarkup(trimmed);
  if (markup !== undefined) return markup;

  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        const header = isRecord(parsed['header']) ? parsed['header'] : undefined;
        const config = isRecord(parsed['config']) ? parsed['config'] : undefined;
        const bodyObj = isRecord(parsed['body']) ? parsed['body'] : undefined;
        const title =
          cardTextField(header?.['title']) ??
          meaningfulText(parsed['title']) ??
          cardTextField(config?.['summary']);
        const subtitle = cardTextField(header?.['subtitle']);
        const body = extractCardElementsText(bodyObj?.['elements'] ?? parsed['elements']);
        return {
          ...(title === undefined ? {} : { title }),
          ...(subtitle === undefined ? {} : { subtitle }),
          ...(body === undefined ? {} : { body }),
        };
      }
    } catch {
      // 非合法 JSON，继续按纯文本兜底。
    }
  }

  const plain = meaningfulText(trimmed);
  return plain === undefined ? {} : { body: plain };
}

/** 按本地索引组合任务显示名：`任务名 (task_id)`。 */
function formatTaskLabel(taskTitle?: string, taskId?: string): string | undefined {
  const title = meaningfulText(taskTitle);
  const id = meaningfulText(taskId);
  if (title !== undefined && id !== undefined) return `${title} (${id})`;
  return title ?? id;
}

/** 构造 `interactive` 卡片引用摘要；优先直解析卡片内容，缺失字段由本地索引补齐。 */
function resolveInteractiveQuoteText(
  content: string,
  cardMeta?: QuotedCardMeta,
): string | undefined {
  const parsed = parseInteractiveContent(content);
  const taskLabel = parsed.subtitle ?? formatTaskLabel(cardMeta?.taskTitle, cardMeta?.taskId);
  const title = parsed.title ?? meaningfulText(cardMeta?.summary);
  const body = parsed.body;

  const parts: string[] = [];
  if (taskLabel !== undefined && (title === undefined || !title.includes(taskLabel))) {
    parts.push(taskLabel);
  }
  if (title !== undefined) {
    parts.push(title);
  }
  if (body !== undefined && body !== title && body !== taskLabel) {
    parts.push(body);
  }
  return parts.length === 0 ? undefined : parts.join('\n');
}

/**
 * 把一条 mget 消息转成引用模型。
 * @param messageId - 被引消息标识。
 * @param raw - mget 返回的单条消息。
 * @param cardMeta - 可选的本地卡片索引元信息，作为 interactive 卡片解析兜底。
 */
export function toQuotedMessage(
  messageId: string,
  raw: Record<string, unknown>,
  cardMeta?: QuotedCardMeta,
): QuotedMessage {
  const sender = isRecord(raw['sender']) ? raw['sender'] : {};
  const senderType = sender['sender_type'];
  const from: QuoteFrom = senderType === 'bot' || senderType === 'app' ? 'bot' : 'user';
  const type = String(raw['msg_type'] ?? 'text');
  const content = typeof raw['content'] === 'string' ? raw['content'].trim() : '';
  const time = quoteTime(raw['create_time']);
  if (type === 'merge_forward') {
    return { messageId, from, time, kind: 'forwarded', text: '', unavailable: false };
  }
  if (type === 'interactive') {
    const resolved = resolveInteractiveQuoteText(content, cardMeta);
    if (resolved !== undefined) {
      return { messageId, from, time, kind: 'text', text: resolved, unavailable: false };
    }
    return { messageId, from, time, kind: 'other', text: '[interactive 消息]', unavailable: false };
  }
  if (type !== 'text' && type !== 'post') {
    return { messageId, from, time, kind: 'other', text: `[${type} 消息]`, unavailable: false };
  }
  const text = content === '' ? `[${type} 消息]` : content;
  return { messageId, from, time, kind: 'text', text, unavailable: false };
}

/**
 * 把引用正文截断到上限，去掉代理对残留。
 * @param text - 原始正文。
 * @param limit - 最大字符数。
 */
export function truncateQuote(text: string, limit = QUOTE_MAX_CHARS): string {
  if (text.length <= limit) return text;
  return `${splitText(text, limit)[0] ?? ''}（已截断）`;
}

/** 转义引用正文中的块结束标记。 */
function escapeBody(text: string): string {
  return text
    .replaceAll('</quote>', '<\\/quote>')
    .replaceAll('</lark-message>', '<\\/lark-message>');
}

/**
 * 渲染 `<quote>` 块。
 * @param quote - 被引消息。
 */
export function formatQuote(quote: QuotedMessage): string {
  const attributes = [`message_id="${escapeAttribute(quote.messageId)}"`, `from="${quote.from}"`];
  if (quote.time !== '') attributes.push(`time="${escapeAttribute(quote.time)}"`);
  let body = '[引用内容读取失败]';
  if (!quote.unavailable) {
    if (quote.kind === 'forwarded') {
      body = `<forwarded_messages message_id="${escapeAttribute(quote.messageId)}"/>`;
    } else {
      body = escapeBody(truncateQuote(quote.text));
    }
  }
  return `<quote ${attributes.join(' ')}>\n${body}\n</quote>`;
}

/**
 * 读取被引消息：user 身份优先，bot 兜底，均失败时返回不可用引用。
 * @param cli - lark-cli 适配层。
 * @param messageId - 被引消息标识。
 * @param timeoutMs - 单次调用超时。
 * @param lookupCard - 可选的本地卡片索引查询，用于 interactive 卡片解析兜底。
 */
export async function readQuoted(
  cli: LarkCli,
  messageId: string,
  timeoutMs = QUOTE_TIMEOUT_MS,
  lookupCard?: LookupCardMeta,
): Promise<QuotedMessage> {
  for (const identity of IDENTITIES) {
    let value: unknown;
    try {
      value = await cli.json(
        ['im', '+messages-mget', '--as', identity, '--message-ids', messageId, '--no-reactions'],
        { timeoutMs },
      );
    } catch {
      continue;
    }
    const raw = firstMessage(value);
    if (raw === undefined || raw['deleted'] === true) continue;
    let cardMeta: QuotedCardMeta | undefined;
    if (String(raw['msg_type'] ?? 'text') === 'interactive' && lookupCard !== undefined) {
      try {
        cardMeta = await lookupCard(messageId);
      } catch {
        cardMeta = undefined;
      }
    }
    return toQuotedMessage(messageId, raw, cardMeta);
  }
  return unavailableQuote(messageId);
}
