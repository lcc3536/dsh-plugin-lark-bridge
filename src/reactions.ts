/**
 * 飞书消息状态机与表情轮转同步：追踪每条用户消息从收到、入队、处理中到终态的完整生命周期，
 * 并通过 bot 身份在飞书消息上以轮转互斥方式同步状态表情。
 */
import type { LarkCli } from './cli.ts';
import { describeError } from './utils.ts';

/** 8 个互斥消息状态（3 个进行态 + 5 个终态）。 */
export type MessageState =
  | 'RECEIVED'
  | 'QUEUED'
  | 'PROCESSING'
  | 'DONE'
  | 'DISPATCHED'
  | 'NO_REPLY'
  | 'FAILED'
  | 'CANCELLED';

/** 轮次结束原因分类。 */
export type TurnEndOutcome = 'completed' | 'error' | 'aborted';

/** 各状态对应的飞书官方 `emoji_type`。 */
export const MESSAGE_STATE_EMOJIS: Readonly<Record<MessageState, string>> = {
  RECEIVED: 'Get',
  QUEUED: 'OneSecond',
  PROCESSING: 'Typing',
  DONE: 'DONE',
  DISPATCHED: 'GoGoGo',
  NO_REPLY: 'Yes',
  FAILED: 'CrossMark',
  CANCELLED: 'GeneralDoNotDisturb',
};

/** 终态集合：进入后不可逆。 */
export const TERMINAL_STATES: ReadonlySet<MessageState> = new Set<MessageState>([
  'DONE',
  'DISPATCHED',
  'NO_REPLY',
  'FAILED',
  'CANCELLED',
]);

/** 合法的状态转移表；允许 RECEIVED 直接跳到 PROCESSING，以及同轮内 DONE 升级为 DISPATCHED。 */
const ALLOWED_TRANSITIONS: Readonly<Record<MessageState, ReadonlySet<MessageState>>> = {
  RECEIVED: new Set(['QUEUED', 'PROCESSING', 'FAILED', 'CANCELLED']),
  QUEUED: new Set(['PROCESSING', 'FAILED', 'CANCELLED']),
  PROCESSING: new Set(['DONE', 'DISPATCHED', 'NO_REPLY', 'FAILED', 'CANCELLED']),
  DONE: new Set(['DISPATCHED']),
  DISPATCHED: new Set(),
  NO_REPLY: new Set(),
  FAILED: new Set(),
  CANCELLED: new Set(),
};

/** 判断从当前状态向目标状态的转移是否合法。 */
export function canTransition(from: MessageState, to: MessageState): boolean {
  return ALLOWED_TRANSITIONS[from].has(to);
}

/** 飞书表情操作客户端。 */
export interface ReactionClient {
  addReaction(messageId: string, emojiType: string): Promise<string | undefined>;
  deleteReaction(messageId: string, reactionId: string): Promise<void>;
}

/** 日志接口。 */
export interface ReactionLogger {
  info?(message: string): void;
  warn(message: string): void;
}

/** 单条消息的追踪记录。 */
interface MessageRecord {
  readonly messageId: string;
  state: MessageState;
  sessionId?: string;
  /** 该消息进入 PROCESSING 后是否观察到 lark_notify 送达。 */
  replied: boolean;
  /** 该消息进入 PROCESSING 后是否观察到 session_create / session_send 成功。 */
  dispatched: boolean;
  /** 该消息是否仍处于当前正在执行的会话轮次内。 */
  activeInTurn: boolean;
  /** 最近一次已成功同步到飞书的表情状态与 reaction_id。 */
  syncedState?: MessageState | undefined;
  reactionId?: string | undefined;
  /** 是否已有正在运行的同步循环。 */
  syncing: boolean;
  /** 当前同步循环的 Promise，供测试等待。 */
  chain: Promise<void>;
  /** QUEUED 短防抖定时器，避免空闲会话秒进 PROCESSING 时闪现 OneSecond。 */
  queuedSyncTimer?: NodeJS.Timeout | undefined;
  /** 终态清理定时器。 */
  cleanupTimer?: NodeJS.Timeout | undefined;
}

/** 状态变更回调（便于测试与扩展）。 */
export type StateChangeListener = (
  messageId: string,
  next: MessageState,
  prev: MessageState | undefined,
) => void;

/** 结构化表情追踪事件。 */
export type ReactionEvent =
  | {
      readonly type: 'state';
      readonly messageId: string;
      readonly from: MessageState | 'NONE';
      readonly to: MessageState;
      readonly emoji: string;
      readonly sessionId?: string;
    }
  | {
      readonly type: 'marked';
      readonly mark: 'replied' | 'dispatched';
      readonly sessionId: string;
      readonly messageIds: readonly string[];
    }
  | {
      readonly type: 'synced';
      readonly messageId: string;
      readonly state: MessageState;
      readonly emoji: string;
      readonly durationMs: number;
      readonly addId?: string;
      readonly delId?: string;
    }
  | {
      readonly type: 'failed';
      readonly op: 'add' | 'delete';
      readonly messageId: string;
      readonly emoji?: string;
      readonly reactionId?: string;
      readonly error: string;
    };

/** 结构化事件回调。 */
export type ReactionEventListener = (event: ReactionEvent) => void;

/** 追踪器构造选项。 */
export interface MessageReactionTrackerOptions {
  readonly client: ReactionClient;
  readonly logger: ReactionLogger;
  /** 终态记录在内存中保留的毫秒数，默认 10 分钟。 */
  readonly retainTerminalMs?: number;
  /** QUEUED 状态延迟同步毫秒数；空闲会话秒进 PROCESSING 时跳过 OneSecond，默认 150ms。 */
  readonly queuedSyncDelayMs?: number;
  readonly onChange?: StateChangeListener;
  readonly onEvent?: ReactionEventListener;
}

const DEFAULT_RETAIN_TERMINAL_MS = 10 * 60 * 1000;
const DEFAULT_QUEUED_SYNC_DELAY_MS = 150;
const REACTION_TIMEOUT_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** 从 `im reactions create` 响应中提取 reaction_id。 */
export function extractReactionId(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  if (typeof payload.reaction_id === 'string' && payload.reaction_id !== '') {
    return payload.reaction_id;
  }
  const data = isRecord(payload.data) ? payload.data : undefined;
  if (typeof data?.reaction_id === 'string' && data.reaction_id !== '') {
    return data.reaction_id;
  }
  return undefined;
}

/** 基于 `LarkCli` 的默认飞书表情客户端。 */
export function createLarkReactionClient(getCli: () => LarkCli): ReactionClient {
  return {
    async addReaction(messageId: string, emojiType: string): Promise<string | undefined> {
      const response = await getCli().json(
        [
          'im',
          'reactions',
          'create',
          '--as',
          'bot',
          '--message-id',
          messageId,
          '--data',
          '-',
          '--json',
        ],
        {
          input: JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
          timeoutMs: REACTION_TIMEOUT_MS,
        },
      );
      return extractReactionId(response);
    },
    async deleteReaction(messageId: string, reactionId: string): Promise<void> {
      await getCli().json(['im', 'reactions', 'delete', '--as', 'bot', '--params', '-', '--json'], {
        input: JSON.stringify({ message_id: messageId, reaction_id: reactionId }),
        timeoutMs: REACTION_TIMEOUT_MS,
      });
    },
  };
}

/** 从 `<lark-message message_id="...">` 块文本提取 message_id。 */
export function extractMessageIdFromBlock(text: string): string | undefined {
  const match = /<lark-message\b[^>]*\bmessage_id="([^"]+)"/.exec(text);
  const id = match?.[1]?.trim();
  return id === undefined || id === '' ? undefined : id;
}

/**
 * 消息生命周期状态机与飞书表情轮转同步器。
 * 同一条消息始终按最新目标状态串行轮转：先加新表情，再撤回旧表情。
 */
export class MessageReactionTracker {
  private readonly client: ReactionClient;
  private readonly logger: ReactionLogger;
  private readonly retainTerminalMs: number;
  private readonly queuedSyncDelayMs: number;
  private readonly onChange: StateChangeListener | undefined;
  private readonly onEvent: ReactionEventListener | undefined;
  private readonly records = new Map<string, MessageRecord>();

  constructor(options: MessageReactionTrackerOptions) {
    this.client = options.client;
    this.logger = options.logger;
    this.retainTerminalMs = options.retainTerminalMs ?? DEFAULT_RETAIN_TERMINAL_MS;
    this.queuedSyncDelayMs = Math.max(0, options.queuedSyncDelayMs ?? DEFAULT_QUEUED_SYNC_DELAY_MS);
    this.onChange = options.onChange;
    this.onEvent = options.onEvent;
  }

  /** 查询一条消息当前状态；未追踪或已回收时返回 undefined。 */
  getState(messageId: string): MessageState | undefined {
    return this.records.get(messageId)?.state;
  }

  /** 事件被接纳：进入 RECEIVED。 */
  onReceived(messageId: string): boolean {
    if (messageId === '' || this.records.has(messageId)) return false;
    const record: MessageRecord = {
      messageId,
      state: 'RECEIVED',
      replied: false,
      dispatched: false,
      activeInTurn: false,
      syncing: false,
      chain: Promise.resolve(),
    };
    this.records.set(messageId, record);
    this.logState(record, undefined, 'RECEIVED');
    this.onChange?.(messageId, 'RECEIVED', undefined);
    this.scheduleSync(record);
    return true;
  }

  /** 注入会话成功：RECEIVED -> QUEUED，并绑定 sessionId。 */
  onQueued(messageId: string, sessionId: string): boolean {
    const record = this.records.get(messageId);
    if (record === undefined) return false;
    record.sessionId = sessionId;
    return this.transition(record, 'QUEUED');
  }

  /** 模型在 pre-step 消费到该消息：RECEIVED/QUEUED -> PROCESSING。 */
  onProcessing(messageId: string, sessionId: string): boolean {
    const record = this.records.get(messageId);
    if (record === undefined) return false;
    record.sessionId = sessionId;
    record.activeInTurn = true;
    return this.transition(record, 'PROCESSING');
  }

  /** 注入或单条消息失败：进入 FAILED。 */
  onFailed(messageId: string): boolean {
    const record = this.records.get(messageId);
    if (record === undefined) return false;
    return this.transition(record, 'FAILED');
  }

  /** 队列丢弃或单条消息取消：进入 CANCELLED。 */
  onCancelled(messageId: string): boolean {
    const record = this.records.get(messageId);
    if (record === undefined) return false;
    return this.transition(record, 'CANCELLED');
  }

  /** 桥接会话开启新轮次。 */
  onTurnStart(sessionId: string): void {
    if (sessionId === '') return;
    this.logger.info?.(
      `lark-bridge: reaction turn/start at=${new Date().toISOString()} session=${sessionId}`,
    );
  }

  /** 本轮成功调用了 `lark_notify`，标记当前处于 PROCESSING 的消息并立即进入 DONE。 */
  onReplied(sessionId: string): void {
    if (sessionId === '') return;
    const marked: string[] = [];
    for (const record of this.records.values()) {
      if (record.sessionId === sessionId && record.activeInTurn && record.state === 'PROCESSING') {
        record.replied = true;
        marked.push(record.messageId);
        if (!record.dispatched) {
          this.transition(record, 'DONE');
        }
      }
    }
    if (marked.length > 0) {
      this.logger.info?.(
        `lark-bridge: reaction mark replied at=${new Date().toISOString()} session=${sessionId} messages=[${marked.join(',')}]`,
      );
      this.onEvent?.({ type: 'marked', mark: 'replied', sessionId, messageIds: marked });
    }
  }

  /** 本轮成功调用了 `session_create` 或 `session_send`，标记同轮内消息并立即进入 DISPATCHED。 */
  onDispatched(sessionId: string): void {
    if (sessionId === '') return;
    const marked: string[] = [];
    for (const record of this.records.values()) {
      if (
        record.sessionId === sessionId &&
        record.activeInTurn &&
        (record.state === 'PROCESSING' || record.state === 'DONE')
      ) {
        record.dispatched = true;
        marked.push(record.messageId);
        this.transition(record, 'DISPATCHED');
      }
    }
    if (marked.length > 0) {
      this.logger.info?.(
        `lark-bridge: reaction mark dispatched at=${new Date().toISOString()} session=${sessionId} messages=[${marked.join(',')}]`,
      );
      this.onEvent?.({ type: 'marked', mark: 'dispatched', sessionId, messageIds: marked });
    }
  }

  /** 桥接会话轮次结束：关闭本轮活跃标记，并对仍未结算的消息按结束原因收尾。 */
  onTurnEnd(sessionId: string, outcome: TurnEndOutcome): void {
    if (sessionId === '') return;
    const settled: string[] = [];
    for (const record of this.records.values()) {
      if (record.sessionId !== sessionId) continue;
      record.activeInTurn = false;
      if (record.state === 'PROCESSING') {
        const terminal: MessageState =
          outcome === 'error'
            ? 'FAILED'
            : outcome === 'aborted'
              ? 'CANCELLED'
              : record.dispatched
                ? 'DISPATCHED'
                : record.replied
                  ? 'DONE'
                  : 'NO_REPLY';
        if (this.transition(record, terminal)) {
          settled.push(
            `${record.messageId}->${terminal}(dispatched=${String(record.dispatched)},replied=${String(record.replied)})`,
          );
        }
      } else if (outcome === 'aborted' && record.state === 'QUEUED') {
        if (this.transition(record, 'CANCELLED')) {
          settled.push(`${record.messageId}->CANCELLED(queued)`);
        }
      }
    }
    if (settled.length > 0) {
      this.logger.info?.(
        `lark-bridge: reaction turn/end at=${new Date().toISOString()} session=${sessionId} outcome=${outcome} settled=[${settled.join(', ')}]`,
      );
    }
  }

  /** 会话被归档：取消该会话所有未终结的 QUEUED / PROCESSING 消息。 */
  onSessionArchived(sessionId: string): void {
    if (sessionId === '') return;
    for (const record of this.records.values()) {
      if (record.sessionId !== sessionId) continue;
      record.activeInTurn = false;
      if (record.state === 'QUEUED' || record.state === 'PROCESSING') {
        this.transition(record, 'CANCELLED');
      }
    }
  }

  /** 等待所有正在进行的表情同步完成（主要用于测试）。 */
  async flush(): Promise<void> {
    const pending = [...this.records.values()].map((record) => record.chain);
    await Promise.all(pending);
  }

  /** 释放所有清理与防抖定时器。 */
  dispose(): void {
    for (const record of this.records.values()) {
      this.clearQueuedSyncTimer(record);
      if (record.cleanupTimer !== undefined) {
        clearTimeout(record.cleanupTimer);
        record.cleanupTimer = undefined;
      }
    }
  }

  private clearQueuedSyncTimer(record: MessageRecord): void {
    if (record.queuedSyncTimer !== undefined) {
      clearTimeout(record.queuedSyncTimer);
      record.queuedSyncTimer = undefined;
    }
  }

  private logState(
    record: MessageRecord,
    prev: MessageState | undefined,
    next: MessageState,
  ): void {
    const emoji = MESSAGE_STATE_EMOJIS[next];
    const sessionPart = record.sessionId === undefined ? '' : ` session=${record.sessionId}`;
    this.logger.info?.(
      `lark-bridge: reaction state at=${new Date().toISOString()} message=${record.messageId} ${prev ?? 'NONE'}->${next} emoji=${emoji}${sessionPart}`,
    );
    this.onEvent?.({
      type: 'state',
      messageId: record.messageId,
      from: prev ?? 'NONE',
      to: next,
      emoji,
      ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
    });
  }

  private transition(record: MessageRecord, next: MessageState): boolean {
    const prev = record.state;
    if (!canTransition(prev, next)) return false;
    record.state = next;
    this.logState(record, prev, next);
    this.onChange?.(record.messageId, next, prev);
    if (next === 'QUEUED' && this.queuedSyncDelayMs > 0) {
      this.clearQueuedSyncTimer(record);
      record.queuedSyncTimer = setTimeout(() => {
        record.queuedSyncTimer = undefined;
        if (record.state === 'QUEUED') {
          this.scheduleSync(record);
        }
      }, this.queuedSyncDelayMs);
      record.queuedSyncTimer.unref?.();
    } else {
      this.clearQueuedSyncTimer(record);
      this.scheduleSync(record);
    }
    if (TERMINAL_STATES.has(next)) this.scheduleCleanup(record);
    return true;
  }

  /** 串行追赶最新目标状态；单次切换并发执行 add 与 delete，快速连续转移时自动合并中间状态。 */
  private scheduleSync(record: MessageRecord): void {
    if (record.syncing) return;
    record.syncing = true;
    const run = async (): Promise<void> => {
      try {
        while (record.syncedState !== record.state) {
          const target = record.state;
          const emoji = MESSAGE_STATE_EMOJIS[target];
          const prevReactionId = record.reactionId;
          const syncStart = Date.now();
          const addPromise = this.client.addReaction(record.messageId, emoji);
          const deletePromise =
            prevReactionId === undefined
              ? undefined
              : this.client.deleteReaction(record.messageId, prevReactionId);

          const [addSettled, deleteSettled] = await Promise.allSettled([
            addPromise,
            deletePromise ?? Promise.resolve(undefined),
          ]);

          let deletedId: string | undefined;
          if (prevReactionId !== undefined) {
            if (deleteSettled.status === 'fulfilled') {
              deletedId = prevReactionId;
            } else {
              const errText = describeError(deleteSettled.reason);
              this.logger.warn(
                `lark-bridge: failed to delete reaction ${prevReactionId} on ${record.messageId}: ${errText}`,
              );
              this.onEvent?.({
                type: 'failed',
                op: 'delete',
                messageId: record.messageId,
                reactionId: prevReactionId,
                error: errText,
              });
            }
          }

          if (addSettled.status === 'rejected') {
            const errText = describeError(addSettled.reason);
            this.logger.warn(
              `lark-bridge: failed to add reaction ${emoji} on ${record.messageId}: ${errText}`,
            );
            this.onEvent?.({
              type: 'failed',
              op: 'add',
              messageId: record.messageId,
              emoji,
              error: errText,
            });
            if (deletedId !== undefined) {
              record.reactionId = undefined;
            }
            // 标记已尝试该目标，避免网络异常时死循环重试。
            record.syncedState = target;
            continue;
          }

          const addedId = addSettled.value;
          record.syncedState = target;
          record.reactionId = addedId;
          const durationMs = Math.max(0, Date.now() - syncStart);
          this.logger.info?.(
            `lark-bridge: reaction synced at=${new Date().toISOString()} message=${record.messageId} state=${target} add=${emoji}(${addedId ?? 'none'})${deletedId === undefined ? '' : ` del=${deletedId}`}`,
          );
          this.onEvent?.({
            type: 'synced',
            messageId: record.messageId,
            state: target,
            emoji,
            durationMs,
            ...(addedId === undefined ? {} : { addId: addedId }),
            ...(deletedId === undefined ? {} : { delId: deletedId }),
          });
        }
      } finally {
        record.syncing = false;
      }
    };
    record.chain = record.chain.catch(() => undefined).then(run);
  }

  private scheduleCleanup(record: MessageRecord): void {
    if (record.cleanupTimer !== undefined) clearTimeout(record.cleanupTimer);
    if (this.retainTerminalMs <= 0) return;
    record.cleanupTimer = setTimeout(() => {
      record.cleanupTimer = undefined;
      if (this.records.get(record.messageId) === record && !record.syncing) {
        this.records.delete(record.messageId);
      }
    }, this.retainTerminalMs);
    record.cleanupTimer.unref?.();
  }
}
