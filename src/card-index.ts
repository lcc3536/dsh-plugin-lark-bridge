/**
 * 已发送卡片的轻量本地索引：`message_id → { summary, taskId?, taskTitle?, recordedAt }`。
 * 用于用户引用 `interactive` 卡片但飞书 API 返回体被精简/脱敏时的兜底解析。
 * 导出 CardIndexEntry、CardIndexInput 与 CardIndexStore。
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { replaceFile } from './atomic.ts';
import { CARD_INDEX_LIMIT } from './constants.ts';
import { isRecord } from './utils.ts';

/** 一条已发送卡片的索引记录。 */
export interface CardIndexEntry {
  /** 卡片标题/摘要。 */
  readonly summary: string;
  /** 关联任务标识（如有）。 */
  readonly taskId?: string;
  /** 关联任务名称（如有）。 */
  readonly taskTitle?: string;
  /** 写入时间戳（毫秒），用于按上限淘汰旧记录。 */
  readonly recordedAt: number;
}

/** 写入卡片索引时的输入字段。 */
export interface CardIndexInput {
  readonly summary: string;
  readonly taskId?: string;
  readonly taskTitle?: string;
}

/** 校验并归一化反序列化的索引表。 */
function normalizeEntries(raw: unknown, limit: number): Record<string, CardIndexEntry> {
  if (!isRecord(raw)) return {};
  const valid: Record<string, CardIndexEntry> = {};
  for (const [id, value] of Object.entries(raw)) {
    if (id.trim() === '' || !isRecord(value)) continue;
    const summary = typeof value['summary'] === 'string' ? value['summary'].trim() : '';
    const taskId =
      typeof value['taskId'] === 'string' && value['taskId'].trim() !== ''
        ? value['taskId'].trim()
        : undefined;
    const taskTitle =
      typeof value['taskTitle'] === 'string' && value['taskTitle'].trim() !== ''
        ? value['taskTitle'].trim()
        : undefined;
    const recordedAt = typeof value['recordedAt'] === 'number' ? value['recordedAt'] : 0;
    if (summary === '' && taskId === undefined && taskTitle === undefined) continue;
    valid[id] = {
      summary,
      ...(taskId === undefined ? {} : { taskId }),
      ...(taskTitle === undefined ? {} : { taskTitle }),
      recordedAt,
    };
  }
  return trimEntries(valid, limit);
}

/** 只保留最近 `limit` 条记录。 */
function trimEntries(
  entries: Record<string, CardIndexEntry>,
  limit: number,
): Record<string, CardIndexEntry> {
  const list = Object.entries(entries);
  if (list.length <= limit) return entries;
  list.sort((a, b) => b[1].recordedAt - a[1].recordedAt);
  return Object.fromEntries(list.slice(0, limit));
}

/** 串行写入的轻量卡片索引存储；文件缺失或损坏时安全回退为空索引。 */
export class CardIndexStore {
  readonly file: string;
  private readonly limit: number;
  private queue: Promise<unknown> = Promise.resolve();
  private cache: Record<string, CardIndexEntry> | undefined;

  constructor(file: string, limit = CARD_INDEX_LIMIT) {
    this.file = file;
    this.limit = limit;
  }

  /** 读取索引表；文件缺失或损坏时返回空表。 */
  async load(): Promise<Record<string, CardIndexEntry>> {
    if (this.cache !== undefined) return this.cache;
    try {
      const text = await readFile(this.file, 'utf8');
      this.cache = normalizeEntries(JSON.parse(text), this.limit);
    } catch {
      this.cache = {};
    }
    return this.cache;
  }

  /** 按 message_id 查询卡片元信息。 */
  async lookup(messageId: string): Promise<CardIndexEntry | undefined> {
    const id = messageId.trim();
    if (id === '') return undefined;
    const entries = await this.load();
    return entries[id];
  }

  /** 记录一条已发送卡片的元信息并按上限裁剪持久化。 */
  record(messageId: string, input: CardIndexInput, now = Date.now()): Promise<void> {
    const id = messageId.trim();
    if (id === '') return Promise.resolve();
    const summary = input.summary.trim();
    const taskId = input.taskId?.trim() || undefined;
    const taskTitle = input.taskTitle?.trim() || undefined;
    if (summary === '' && taskId === undefined && taskTitle === undefined) {
      return Promise.resolve();
    }
    return this.enqueue(async () => {
      const current = await this.load();
      const entry: CardIndexEntry = {
        summary,
        ...(taskId === undefined ? {} : { taskId }),
        ...(taskTitle === undefined ? {} : { taskTitle }),
        recordedAt: now,
      };
      const next = trimEntries({ ...current, [id]: entry }, this.limit);
      this.cache = next;
      await this.write(next);
    });
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const next = this.queue.then(action, action);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async write(entries: Record<string, CardIndexEntry>): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
    await rm(this.file, { force: true });
    await replaceFile(tmp, this.file);
  }
}
