/**
 * 飞书事件桥：消费 bot 身份事件、过滤与去重，并把消息注入桥接会话。
 * 导出 EventBridge 与 formatLarkMessage。
 */
import { createInterface } from 'node:readline';
import type { AuthSnapshot } from './auth.ts';
import type { LarkCli } from './cli.ts';
import { killChildTree } from './cli.ts';
import {
  MESSAGE_MERGE_WINDOW_MS,
  MESSAGE_WINDOW_MS,
  RESTART_MAX_MS,
  RESTART_MIN_MS,
} from './constants.ts';
import { formatQuote, type LookupCardMeta, type QuotedMessage, readQuoted } from './quote.ts';
import type { MessageReactionTracker } from './reactions.ts';
import type { SessionManager } from './sessions.ts';
import type { StateStore } from './state.ts';
import {
  describeError,
  escapeAttribute,
  escapeBlockText,
  formatTime,
  parseTimestamp,
} from './utils.ts';

/** `im.message.receive_v1` 的可用字段。 */
export interface FeishuEvent {
  readonly message_id?: string;
  readonly id?: string;
  readonly chat_id?: string;
  readonly chat_type?: string;
  readonly thread_id?: string;
  readonly root_id?: string;
  readonly reply_to?: string;
  readonly sender_id?: string;
  readonly sender_type?: string;
  readonly message_type?: string;
  readonly msg_type?: string;
  readonly content?: string;
  readonly create_time?: string;
  readonly timestamp?: string;
  readonly [key: string]: unknown;
}

/** 日志接口。 */
export interface BridgeLogger {
  info(message: string): void;
  warn(message: string): void;
}

/** 结构化事件桥观测事件。 */
export type BridgeEvent =
  | { readonly type: 'consumer.started' }
  | { readonly type: 'consumer.exited'; readonly reason: string }
  | { readonly type: 'consumer.restarting'; readonly delayMs: number }
  | { readonly type: 'consumer.stderr'; readonly text: string }
  | { readonly type: 'msg.dropped'; readonly messageId: string; readonly reason: string }
  | {
      readonly type: 'msg.filtered';
      readonly messageId: string;
      readonly createdAt: number;
      readonly receivedAt: number;
      readonly listenerStartAt: number;
    }
  | {
      readonly type: 'msg.delivered';
      readonly messageId: string;
      readonly sessionId: string;
      readonly created: boolean;
      readonly createdAt: number;
      readonly receivedAt: number;
    }
  | { readonly type: 'msg.failed'; readonly messageId: string; readonly error: string };

/** 结构化观测回调。 */
export type BridgeEventListener = (event: BridgeEvent) => void;

/** 一条待直达任务会话的 Thread 内消息。 */
export interface ThreadRouteMessage {
  readonly id: string;
  readonly text: string;
  readonly formatted: string;
  readonly createdAt: number;
  readonly receivedAt: number;
}

/** 一批同 Thread 消息的直达路由请求。 */
export interface ThreadRouteRequest {
  readonly threadId: string;
  readonly rootId: string;
  readonly messages: readonly ThreadRouteMessage[];
  readonly timing?: { readonly firstCreatedAt: number; readonly lastCreatedAt: number };
}

/** Thread 直达路由结果：`handled: true` 表示已直接投递给任务会话，不再唤醒 SA。 */
export type ThreadRouteResult =
  | { readonly handled: false }
  | { readonly handled: true; readonly sessionId: string; readonly taskId: string };

/** EventBridge 的依赖。 */
export interface BridgeDeps {
  readonly getCli: () => LarkCli;
  readonly getAuth: () => AuthSnapshot;
  /** 当前工作区是否仍是有效注册项。 */
  readonly getWorkspaceReady: () => boolean;
  readonly store: StateStore;
  readonly sessions: SessionManager;
  readonly logger: BridgeLogger;
  /** 静默窗口毫秒数；省略时用 `MESSAGE_WINDOW_MS`（3500ms）。 */
  readonly messageWindowMs?: number;
  /** 按飞书 createdAt 相邻间隔切簇的业务窗口毫秒数；省略时用 `MESSAGE_MERGE_WINDOW_MS`（3000ms）。 */
  readonly mergeWindowMs?: number;
  readonly reactions?: MessageReactionTracker;
  readonly onEvent?: BridgeEventListener;
  /** 按 message_id 查询本地卡片索引，作为 interactive 引用解析兜底。 */
  readonly lookupCard?: LookupCardMeta;
  /** 将 P2P Thread 内消息直接路由到对应任务会话（含已归档任务自动恢复）；未绑定任务时返回 handled: false 回退 SA。 */
  readonly routeThreadBatch?: (request: ThreadRouteRequest) => Promise<ThreadRouteResult>;
}

/** 等待注入的一条飞书消息。 */
interface QueuedMessage {
  readonly id: string;
  readonly createdAt: number;
  readonly receivedAt: number;
  readonly event: FeishuEvent;
  readonly quote: QuotedMessage | undefined;
}

/** 把队列条目拼成日志用的 `id@创建时间/到达时间` 列表。 */
function describeQueue(items: readonly QueuedMessage[]): string {
  return items
    .map((item) => `${item.id}@${formatTime(item.createdAt)}/${formatTime(item.receivedAt)}`)
    .join(',');
}

/** 返回事件的消息标识。 */
function messageId(event: FeishuEvent): string {
  return String(event.message_id ?? event.id ?? '');
}

/** 返回事件的被引消息标识；没有引用时为空串。 */
export function replyToId(event: FeishuEvent): string {
  return typeof event.reply_to === 'string' ? event.reply_to.trim() : '';
}

/** 返回事件所属的话题标识（omt_xxx）；非话题消息为空串。 */
export function threadIdOf(event: FeishuEvent): string {
  return typeof event.thread_id === 'string' ? event.thread_id.trim() : '';
}

/** 返回事件的根消息标识（om_xxx）；没有根消息时为空串。 */
export function rootIdOf(event: FeishuEvent): string {
  return typeof event.root_id === 'string' ? event.root_id.trim() : '';
}

/** 返回消息归簇键：同 Thread 归同一簇，不同 Thread 或外层消息独立成簇。 */
function clusterKeyOf(event: FeishuEvent): string {
  const tid = threadIdOf(event);
  if (tid !== '') return `thread:${tid}`;
  const rid = rootIdOf(event);
  if (rid !== '') return `root:${rid}`;
  return '';
}

/** 提取发往任务会话的纯正文（保留非同批的引用上下文）。 */
function taskPlainTextOf(
  event: FeishuEvent,
  quote: QuotedMessage | undefined,
  omitQuote: boolean,
): string {
  const text = typeof event.content === 'string' ? event.content.trim() : '';
  const type = String(event.message_type ?? event.msg_type ?? 'text');
  const body = text === '' ? `[${type} 消息]` : text;
  if (quote === undefined || omitQuote) return body;
  return `${formatQuote(quote)}\n${body}`;
}

/**
 * 把一条飞书消息渲染为 `<lark-message>` 块。
 * @param event - 飞书事件。
 * @param quote - 被引消息。
 * @param options - `omitQuote` 为 true 时省略 `<quote>` 块，被引消息已在同一批时使用。
 */
export function formatLarkMessage(
  event: FeishuEvent,
  quote?: QuotedMessage,
  options: { readonly omitQuote?: boolean } = {},
): string {
  const time = formatTime(parseTimestamp(event.timestamp ?? event.create_time));
  const text = typeof event.content === 'string' ? event.content.trim() : '';
  const type = String(event.message_type ?? event.msg_type ?? 'text');
  const id = escapeAttribute(messageId(event));
  const replyTo = escapeAttribute(replyToId(event));
  const threadId = escapeAttribute(threadIdOf(event));
  const rootId = escapeAttribute(rootIdOf(event));
  const attributes = [`message_id="${id}"`];
  if (threadId !== '') attributes.push(`thread_id="${threadId}"`);
  if (rootId !== '') attributes.push(`root_id="${rootId}"`);
  if (replyTo !== '') attributes.push(`reply_to="${replyTo}"`);
  if (time !== '') attributes.push(`time="${time}"`);
  let body = text === '' ? `[${type} 消息]` : escapeBlockText(text);
  if (type === 'merge_forward') body = `<forwarded_messages message_id="${id}"/>`;
  const inner =
    quote === undefined || options.omitQuote === true ? body : `${formatQuote(quote)}\n${body}`;
  return `<lark-message ${attributes.join(' ')}>\n${inner}\n</lark-message>`;
}

/** 判断事件是否来自目标用户的私聊。 */
export function acceptEvent(event: FeishuEvent, ownerOpenId: string): boolean {
  if (event.chat_type !== 'p2p') return false;
  if (event.sender_type !== 'user') return false;
  return event.sender_id === ownerOpenId;
}

/** 事件消费与注入。 */
export class EventBridge {
  private readonly deps: BridgeDeps;
  private readonly windowMs: number;
  private readonly mergeWindowMs: number;
  private child: ReturnType<LarkCli['spawn']> | undefined;
  private restartTimer: NodeJS.Timeout | undefined;
  private backoff = RESTART_MIN_MS;
  private startedAt = 0;
  private stopped = true;
  private readonly queue: QueuedMessage[] = [];
  private draining = false;
  private delivery: Promise<void> = Promise.resolve();
  private windowTimer: NodeJS.Timeout | undefined;
  private windowClosed: Promise<void> | undefined;
  private closeWindow: (() => void) | undefined;
  private pendingReads = 0;

  constructor(deps: BridgeDeps) {
    this.deps = deps;
    this.windowMs = deps.messageWindowMs ?? MESSAGE_WINDOW_MS;
    this.mergeWindowMs = deps.mergeWindowMs ?? MESSAGE_MERGE_WINDOW_MS;
  }

  /** 是否正在监听。 */
  get running(): boolean {
    return this.child !== undefined;
  }

  /** 鉴权与工作区均有效时启动；否则保持停止。 */
  start(): void {
    if (this.deps.getAuth().ready !== true || !this.deps.getWorkspaceReady()) return;
    this.stopped = false;
    this.spawn();
  }

  /** 停止并终止子进程。 */
  stop(): void {
    this.stopped = true;
    if (this.restartTimer !== undefined) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    if (this.windowTimer !== undefined) clearTimeout(this.windowTimer);
    this.windowTimer = undefined;
    this.releaseWindow();
    if (this.queue.length > 0) {
      this.deps.logger.warn(
        `lark-bridge: dropped ${this.queue.length} queued message(s) [${describeQueue(this.queue)}] on stop`,
      );
      for (const item of this.queue) {
        this.deps.reactions?.onCancelled(item.id);
      }
      this.queue.length = 0;
    }
    const child = this.child;
    this.child = undefined;
    if (child !== undefined) killChildTree(child);
  }

  /** 鉴权或工作区状态变化时同步监听；工作区变化不停止已运行的监听。 */
  sync(snapshot: AuthSnapshot): void {
    if (!snapshot.ready) {
      this.stop();
      return;
    }
    if (!this.running && this.deps.getWorkspaceReady()) this.start();
  }

  /** 启动一个消费者子进程。 */
  private spawn(): void {
    if (this.stopped || this.child !== undefined) return;
    const cli = this.deps.getCli();
    let child: ReturnType<LarkCli['spawn']>;
    try {
      child = cli.spawn([
        'event',
        'consume',
        'im.message.receive_v1',
        '--as',
        'bot',
        '--quiet',
        '--timeout',
        '0',
      ]);
    } catch (error) {
      this.deps.logger.warn(`lark-bridge: cannot start event consumer: ${describeError(error)}`);
      this.scheduleRestart();
      return;
    }
    this.child = child;
    this.startedAt = Date.now();
    const stdout = child.stdout;
    if (stdout === null) {
      this.child = undefined;
      killChildTree(child);
      this.deps.logger.warn('lark-bridge: event consumer has no stdout pipe');
      this.scheduleRestart();
      return;
    }
    this.deps.logger.info('lark-bridge: event consumer started');
    this.deps.onEvent?.({ type: 'consumer.started' });
    const lines = createInterface({ input: stdout });
    lines.on('line', (line) => {
      const text = line.trim();
      if (!text.startsWith('{')) return;
      let payload: FeishuEvent;
      try {
        payload = JSON.parse(text) as FeishuEvent;
      } catch {
        return;
      }
      void this.handleEvent(payload).catch((error: unknown) => {
        this.deps.logger.warn(`lark-bridge: event handling failed: ${describeError(error)}`);
      });
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text !== '') {
        const snippet = text.slice(0, 500);
        this.deps.logger.warn(`lark-bridge: consumer stderr: ${snippet}`);
        this.deps.onEvent?.({ type: 'consumer.stderr', text: snippet });
      }
    });
    let finished = false;
    const finish = (reason: string): void => {
      if (finished) return;
      finished = true;
      if (this.child === child) this.child = undefined;
      if (this.stopped) return;
      if (Date.now() - this.startedAt > 30_000) this.backoff = RESTART_MIN_MS;
      this.deps.logger.warn(`lark-bridge: event consumer exited (${reason})`);
      this.deps.onEvent?.({ type: 'consumer.exited', reason });
      this.scheduleRestart();
    };
    child.on('error', (error) => finish(`error: ${describeError(error)}`));
    child.on('close', (code) => finish(`exit ${code ?? 'unknown'}`));
  }

  /** 按退避重试。 */
  private scheduleRestart(): void {
    if (this.stopped) return;
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, RESTART_MAX_MS);
    this.deps.logger.info(`lark-bridge: restarting event consumer in ${delay}ms`);
    this.deps.onEvent?.({ type: 'consumer.restarting', delayMs: delay });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      this.spawn();
    }, delay);
    this.restartTimer.unref?.();
  }

  /** 处理一条事件：过滤、去重、过滤过期消息、读取引用并放入队列。 */
  async handleEvent(event: FeishuEvent): Promise<boolean> {
    const id = messageId(event);
    if (id === '') return false;
    const auth = this.deps.getAuth();
    const owner = auth.ownerOpenId;
    if (auth.ready !== true || owner === undefined || owner === '') {
      this.deps.logger.warn(`lark-bridge: dropped ${id}: auth not ready`);
      this.deps.onEvent?.({ type: 'msg.dropped', messageId: id, reason: 'auth not ready' });
      return false;
    }
    if (!acceptEvent(event, owner)) return false;
    const createdAt = parseTimestamp(event.timestamp ?? event.create_time);
    const receivedAt = Date.now();
    if (!(await this.deps.store.markSeen(id, createdAt))) return false;
    if (createdAt < this.startedAt) {
      this.deps.logger.warn(
        `lark-bridge: filtered ${id} created=${formatTime(createdAt)} received=${formatTime(receivedAt)} listenerStart=${formatTime(this.startedAt)}`,
      );
      this.deps.onEvent?.({
        type: 'msg.filtered',
        messageId: id,
        createdAt,
        receivedAt,
        listenerStartAt: this.startedAt,
      });
      return false;
    }
    this.deps.reactions?.onReceived(id);
    this.pendingReads += 1;
    this.touchWindow();
    let quote: QuotedMessage | undefined;
    try {
      quote = await this.readQuote(event);
    } finally {
      this.pendingReads -= 1;
    }
    this.queue.push({ id, createdAt, receivedAt, event, quote });
    this.touchWindow();
    await this.requestDrain();
    return true;
  }

  /**
   * 开启或续接静默窗口，每次到达或读取完成都重置计时。
   * 有引用读取未完成时不重新计时，窗口保持打开，避免被引消息的读取把同批拆开。
   * 同一窗口内的等待者共用一个 promise。
   */
  private touchWindow(): void {
    if (this.windowClosed === undefined) {
      this.windowClosed = new Promise<void>((resolve) => {
        this.closeWindow = resolve;
      });
    }
    if (this.windowTimer !== undefined) clearTimeout(this.windowTimer);
    this.windowTimer = undefined;
    if (this.pendingReads > 0) return;
    this.windowTimer = setTimeout(() => {
      this.windowTimer = undefined;
      this.releaseWindow();
    }, this.windowMs);
    this.windowTimer.unref?.();
  }

  /** 放行当前窗口的等待者；没有等待者时无事发生。 */
  private releaseWindow(): void {
    const resolve = this.closeWindow;
    this.closeWindow = undefined;
    this.windowClosed = undefined;
    resolve?.();
  }

  /** 等待当前窗口关闭；窗口已关闭时立即返回。 */
  private async waitWindow(): Promise<void> {
    const closed = this.windowClosed;
    if (closed !== undefined) await closed;
  }

  /** 把一次 drain 追加到投递链；前一次投递完成后按创建时间顺序继续。 */
  private requestDrain(): Promise<void> {
    const next = this.delivery.then(async () => {
      await this.waitWindow();
      await this.drain();
    });
    this.delivery = next.catch((error: unknown) => {
      this.deps.logger.warn(`lark-bridge: drain failed: ${describeError(error)}`);
    });
    return this.delivery;
  }

  /** 按 createdAt 升序取出相邻间隔在 `mergeWindowMs` 内的连续一簇并注入；剩余消息留在队列下一轮处理。 */
  private async drain(): Promise<void> {
    if (this.draining || this.queue.length === 0) return;
    this.draining = true;
    let hasRemainder = false;
    try {
      this.queue.sort((a, b) => a.createdAt - b.createdAt);
      let splitAt = 1;
      while (splitAt < this.queue.length) {
        const prev = this.queue[splitAt - 1];
        const curr = this.queue[splitAt];
        if (prev === undefined || curr === undefined) break;
        if (curr.createdAt - prev.createdAt > this.mergeWindowMs) break;
        if (clusterKeyOf(curr.event) !== clusterKeyOf(prev.event)) break;
        splitAt += 1;
      }
      const batch = this.queue.splice(0, splitAt);
      hasRemainder = this.queue.length > 0;
      const batchIds = new Set(batch.map((item) => item.id));
      const formattedItems = batch.map((item) => {
        const omitQuote = item.quote !== undefined && batchIds.has(item.quote.messageId);
        return {
          item,
          formatted: formatLarkMessage(item.event, item.quote, { omitQuote }),
          plainText: taskPlainTextOf(item.event, item.quote, omitQuote),
        };
      });
      const text = formattedItems.map((entry) => entry.formatted).join('\n');
      const ids = describeQueue(batch);
      const firstCreatedAt = batch[0]?.createdAt;
      const lastCreatedAt = batch[batch.length - 1]?.createdAt;
      const timing =
        firstCreatedAt !== undefined && lastCreatedAt !== undefined
          ? { firstCreatedAt, lastCreatedAt }
          : undefined;
      const firstEvent = batch[0]?.event;
      const batchThreadId = firstEvent === undefined ? '' : threadIdOf(firstEvent);
      const batchRootId = firstEvent === undefined ? '' : rootIdOf(firstEvent);
      try {
        let deliveredSessionId: string | undefined;
        let deliveredCreated = false;
        let routedTaskId: string | undefined;
        if (
          (batchThreadId !== '' || batchRootId !== '') &&
          this.deps.routeThreadBatch !== undefined
        ) {
          const routed = await this.deps.routeThreadBatch({
            threadId: batchThreadId,
            rootId: batchRootId,
            messages: formattedItems.map(({ item, formatted, plainText }) => ({
              id: item.id,
              text: plainText,
              formatted,
              createdAt: item.createdAt,
              receivedAt: item.receivedAt,
            })),
            ...(timing === undefined ? {} : { timing }),
          });
          if (routed.handled) {
            deliveredSessionId = routed.sessionId;
            routedTaskId = routed.taskId;
          }
        }
        if (deliveredSessionId === undefined) {
          const result = await this.deps.sessions.inject(
            text,
            batch.map((item) => item.id),
            timing,
          );
          deliveredSessionId = result.sessionId;
          deliveredCreated = result.created;
        }
        for (const item of batch) {
          this.deps.reactions?.onQueued(item.id, deliveredSessionId);
          this.deps.onEvent?.({
            type: 'msg.delivered',
            messageId: item.id,
            sessionId: deliveredSessionId,
            created: deliveredCreated,
            createdAt: item.createdAt,
            receivedAt: item.receivedAt,
          });
        }
        if (routedTaskId !== undefined) {
          this.deps.logger.info(
            `lark-bridge: routed ${batch.length} thread message(s) [${ids}] directly to task ${routedTaskId} (session ${deliveredSessionId})`,
          );
        } else {
          this.deps.logger.info(
            `lark-bridge: delivered ${batch.length} message(s) [${ids}] to session ${deliveredSessionId} (created=${String(deliveredCreated)})`,
          );
        }
      } catch (error) {
        const errText = describeError(error);
        for (const item of batch) {
          this.deps.reactions?.onFailed(item.id);
          this.deps.onEvent?.({ type: 'msg.failed', messageId: item.id, error: errText });
        }
        this.deps.logger.warn(
          `lark-bridge: failed ${batch.length} message(s) [${ids}]: ${errText}`,
        );
      }
    } finally {
      this.draining = false;
    }
    if (hasRemainder && !this.stopped) {
      await this.drain();
    }
  }

  /** 读取被引消息；Thread 内普通回复（reply_to === root_id）跳过拉取避免重复读根消息。 */
  private async readQuote(event: FeishuEvent): Promise<QuotedMessage | undefined> {
    const replyTo = replyToId(event);
    if (replyTo === '') return undefined;
    const tid = threadIdOf(event);
    const rid = rootIdOf(event);
    if (tid !== '' && rid !== '' && replyTo === rid) return undefined;
    const quote = await readQuoted(this.deps.getCli(), replyTo, undefined, this.deps.lookupCard);
    if (quote.unavailable) {
      this.deps.logger.warn(`lark-bridge: cannot read quoted message ${replyTo}`);
    }
    return quote;
  }
}
