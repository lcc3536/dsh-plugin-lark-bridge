/**
 * 桥接消息来源：声明 `lark-bridge` 来源类型，区分飞书消息块与桥接提醒。
 * 导出 LARK_SOURCE、REMINDER_SOURCE、isLarkMessage 与 isReminderMessage。
 */
import type { Message } from '@deepseek-ai/dsh-llm';
import { extractMessageIdFromBlock } from './reactions.ts';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'lark-bridge': { kind: 'lark-bridge'; reminder?: true; messageId?: string };
  }
}

/** 飞书消息块的来源标记。 */
export const LARK_SOURCE = { kind: 'lark-bridge' } as const;

/** 构造携带可选飞书 messageId 的来源标记。 */
export function larkSource(messageId?: string): { kind: 'lark-bridge'; messageId?: string } {
  return messageId === undefined || messageId === ''
    ? { kind: 'lark-bridge' }
    : { kind: 'lark-bridge', messageId };
}

/** 从一条用户消息提取飞书 message_id；优先读 source.messageId，回退解析 `<lark-message>` 块。 */
export function larkMessageIdOf(message: Message): string | undefined {
  if (!isLarkMessage(message) || isReminderMessage(message)) return undefined;
  const source = message.source;
  if (
    source.kind === 'lark-bridge' &&
    typeof source.messageId === 'string' &&
    source.messageId !== ''
  ) {
    return source.messageId;
  }
  if (message.role !== 'user' || !Array.isArray(message.content)) return undefined;
  for (const part of message.content) {
    if (part.type === 'text' && typeof part.text === 'string') {
      const id = extractMessageIdFromBlock(part.text);
      if (id !== undefined) return id;
    }
  }
  return undefined;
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
