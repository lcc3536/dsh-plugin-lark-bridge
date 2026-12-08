/**
 * 桥接消息来源：声明 `lark-bridge` 来源类型，区分飞书消息块与桥接提醒。
 * 导出 LARK_SOURCE、REMINDER_SOURCE、larkSource、larkMessageIdOf、larkMessageIdsOf、
 * extractMessageIdFromBlock、extractMessageIdsFromBlock、isLarkMessage 与 isReminderMessage。
 */
import type { Message } from '@deepseek-ai/dsh-llm';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'lark-bridge': {
      kind: 'lark-bridge';
      reminder?: true;
      messageId?: string;
      messageIds?: readonly string[];
      lastCreatedAt?: number;
    };
  }
}

/** 飞书消息块的来源标记。 */
export const LARK_SOURCE = { kind: 'lark-bridge' } as const;

/** 归一化并去重一组飞书 message_id。 */
function normalizeMessageIds(input?: string | readonly string[]): string[] {
  if (input === undefined) return [];
  const raw = typeof input === 'string' ? [input] : input;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    const id = item.trim();
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/** 从文本中提取全部 `<lark-message message_id="...">` 块的 message_id（保序去重）。 */
export function extractMessageIdsFromBlock(text: string): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  const pattern = /<lark-message\b[^>]*\bmessage_id="([^"]+)"/g;
  for (const match of text.matchAll(pattern)) {
    const id = match[1]?.trim();
    if (id === undefined || id === '' || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/** 从 `<lark-message message_id="...">` 块文本提取首个 message_id。 */
export function extractMessageIdFromBlock(text: string): string | undefined {
  return extractMessageIdsFromBlock(text)[0];
}

/** 构造携带可选飞书 messageId / messageIds 与最后消息创建时间的来源标记。 */
export function larkSource(
  messageIds?: string | readonly string[],
  lastCreatedAt?: number,
): {
  kind: 'lark-bridge';
  messageId?: string;
  messageIds?: readonly string[];
  lastCreatedAt?: number;
} {
  const ids = normalizeMessageIds(messageIds);
  const timePart =
    typeof lastCreatedAt === 'number' && Number.isFinite(lastCreatedAt) ? { lastCreatedAt } : {};
  if (ids.length === 0) return { kind: 'lark-bridge', ...timePart };
  const first = ids[0];
  if (ids.length === 1 && first !== undefined) {
    return { kind: 'lark-bridge', messageId: first, messageIds: ids, ...timePart };
  }
  return { kind: 'lark-bridge', messageIds: ids, ...timePart };
}

/** 从一条用户消息提取其最后一条飞书消息的 createdAt 毫秒时间戳。 */
export function larkLastCreatedAtOf(message: Message): number | undefined {
  if (!isLarkMessage(message) || isReminderMessage(message)) return undefined;
  const source = message.source;
  if (
    source.kind === 'lark-bridge' &&
    typeof source.lastCreatedAt === 'number' &&
    Number.isFinite(source.lastCreatedAt)
  ) {
    return source.lastCreatedAt;
  }
  return undefined;
}

/** 从一条用户消息提取全部飞书 message_id；优先读 source.messageIds / source.messageId，回退解析 `<lark-message>` 块。 */
export function larkMessageIdsOf(message: Message): string[] {
  if (!isLarkMessage(message) || isReminderMessage(message)) return [];
  const source = message.source;
  if (source.kind === 'lark-bridge') {
    const fromArray = normalizeMessageIds(source.messageIds);
    if (fromArray.length > 0) return fromArray;
    const fromSingle = normalizeMessageIds(source.messageId);
    if (fromSingle.length > 0) return fromSingle;
  }
  if (message.role !== 'user' || !Array.isArray(message.content)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const part of message.content) {
    if (part.type === 'text' && typeof part.text === 'string') {
      for (const id of extractMessageIdsFromBlock(part.text)) {
        if (seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
      }
    }
  }
  return ids;
}

/** 从一条用户消息提取首个飞书 message_id。 */
export function larkMessageIdOf(message: Message): string | undefined {
  return larkMessageIdsOf(message)[0];
}

/** 桥接提醒的来源标记。 */
export const REMINDER_SOURCE = { kind: 'lark-bridge', reminder: true } as const;

/** 判断消息是否由本插件注入。 */
export function isLarkMessage(message: Message): boolean {
  return message.role === 'user' && message.source.kind === 'lark-bridge';
}

/** 判断消息是否是一条桥接提醒。 */
export function isReminderMessage(message: Message): boolean {
  if (!isLarkMessage(message)) return false;
  return message.source.kind === 'lark-bridge' && message.source.reminder === true;
}
