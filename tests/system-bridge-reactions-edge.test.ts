// 系统/集成测试：EventBridge 消费者生命周期（启动失败、无 stdout、stderr、异常退出退避重启、
// 跨 Thread 簇拆分、引用卡片回查）与 MessageReactionTracker 全状态机边界（防抖、并发失败恢复、清理定时器）。
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthSnapshot } from '../src/auth.ts';
import { type BridgeEvent, EventBridge } from '../src/bridge.ts';
import { MessageReactionTracker, type ReactionEvent } from '../src/reactions.ts';
import { StateStore } from '../src/state.ts';

const READY_AUTH: AuthSnapshot = {
  cli: 'connected',
  bot: 'connected',
  user: 'connected',
  ready: true,
  checkedAt: '2026-12-11T00:00:00.000Z',
  appId: 'cli_test',
  userName: '测试用户',
  ownerOpenId: 'ou_owner',
};

describe('System Test: EventBridge 消费者容错重启 + 跨 Thread 分簇 + Reaction 全状态机边界', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function mkStore(): StateStore {
    const dir = mkdtempSync(path.join(tmpdir(), 'bridge-edge-'));
    dirs.push(dir);
    return new StateStore(path.join(dir, 'state.json'));
  }

  it('消费者生命周期：spawn抛错 → 无stdout → stderr告警 → 异常退出指数退避重启 → stop彻底清理', async () => {
    vi.useFakeTimers();
    const events: BridgeEvent[] = [];
    const logs: string[] = [];
    let spawnCount = 0;
    let activeChild:
      | (EventEmitter & {
          stdout: PassThrough | null;
          stderr: PassThrough;
          kill: ReturnType<typeof vi.fn>;
        })
      | undefined;

    const cli = {
      spawn: vi.fn(() => {
        spawnCount += 1;
        if (spawnCount === 1) {
          throw new Error('spawn-enoent');
        }
        const child = new EventEmitter() as EventEmitter & {
          stdout: PassThrough | null;
          stderr: PassThrough;
          kill: ReturnType<typeof vi.fn>;
        };
        child.stdout = spawnCount === 2 ? null : new PassThrough();
        child.stderr = new PassThrough();
        child.kill = vi.fn();
        activeChild = child;
        return child as never;
      }),
      json: vi.fn(async () => ({})),
    };

    const bridge = new EventBridge({
      getCli: () => cli as never,
      getAuth: () => READY_AUTH,
      getWorkspaceReady: () => true,
      store: mkStore(),
      sessions: { inject: vi.fn(async () => ({ sessionId: 's1', created: false })) } as never,
      logger: {
        info: (m) => logs.push(`info:${m}`),
        warn: (m) => logs.push(`warn:${m}`),
      },
      onEvent: (e) => events.push(e),
      mergeWindowMs: 10,
    });

    // 第 1 次 spawn 抛错 -> 触发重启调度
    bridge.sync(READY_AUTH);
    expect(spawnCount).toBe(1);
    expect(events.some((e) => e.type === 'consumer.restarting')).toBe(true);

    // 推进退避定时器 -> 第 2 次 spawn 返回 stdout=null -> 记录告警并再次重启
    await vi.advanceTimersByTimeAsync(5_000);
    expect(spawnCount).toBe(2);
    expect(logs.some((l) => l.includes('no stdout pipe'))).toBe(true);

    // 推进退避定时器 -> 第 3 次 spawn 成功启动
    await vi.advanceTimersByTimeAsync(10_000);
    expect(spawnCount).toBe(3);
    expect(events.some((e) => e.type === 'consumer.started')).toBe(true);

    // 写入非 JSON 行、非法 JSON 行、stderr 日志
    activeChild!.stdout!.write('not-json\n{bad-json\n');
    activeChild!.stderr.write('transient network warn\n');
    await vi.advanceTimersByTimeAsync(10);
    expect(events.some((e) => e.type === 'consumer.stderr')).toBe(true);

    // 运行超过 30 秒后发生 error + close（验证 backoff 重置且 finish 只执行一次）
    await vi.advanceTimersByTimeAsync(35_000);
    activeChild!.emit('error', new Error('stream-reset'));
    activeChild!.emit('close', 1);
    expect(events.filter((e) => e.type === 'consumer.exited')).toHaveLength(1);

    // stop() 清理定时器与子进程
    bridge.stop();
    expect(logs.some((l) => l.includes('event consumer exited'))).toBe(true);
  });

  it('跨 Thread 连续消息自动分簇投递 + 引用不可用告警 + 投递失败触发 reaction.onFailed', async () => {
    const events: BridgeEvent[] = [];
    const logs: string[] = [];
    let injectCalls = 0;
    const injected: Array<{ text: string; ids: readonly string[] }> = [];

    const reactionClient = {
      addReaction: vi.fn(async () => 'rx_1'),
      deleteReaction: vi.fn(async () => {}),
    };
    const reactions = new MessageReactionTracker({
      client: reactionClient,
      logger: { info: () => {}, warn: () => {} },
      queuedSyncDelayMs: 0,
      retainTerminalMs: 50,
    });

    const bridge = new EventBridge({
      getCli: () =>
        ({
          json: vi.fn(async () => {
            throw new Error('quote-404');
          }),
        }) as never,
      getAuth: () => READY_AUTH,
      getWorkspaceReady: () => true,
      store: mkStore(),
      sessions: {
        inject: vi.fn(async (text: string, ids: readonly string[]) => {
          injectCalls += 1;
          injected.push({ text, ids });
          if (injectCalls === 2) throw new Error('inject-boom');
          return { sessionId: 'sess-1', created: injectCalls === 1 };
        }),
      } as never,
      logger: {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
      },
      reactions,
      onEvent: (e) => events.push(e),
      mergeWindowMs: 30,
      resolveThreadWorker: async ({ threadId }) =>
        threadId === 'omt_1' ? { id: 'task-1', title: '归档任务', archived: true } : undefined,
    });

    const base = Date.now() + 20_000;
    // 同一时间窗内：消息 1 在 omt_1，消息 2 在外层并引用不可用消息 -> 必须拆分为 2 簇
    const p1 = bridge.handleEvent({
      message_id: 'om_cluster_1',
      chat_type: 'p2p',
      sender_id: 'ou_owner',
      sender_type: 'user',
      message_type: 'text',
      thread_id: 'omt_1',
      root_id: 'om_root_1',
      reply_to: 'om_root_1',
      content: '在归档话题追问',
      timestamp: String(base),
    });
    const p2 = bridge.handleEvent({
      message_id: 'om_cluster_2',
      chat_type: 'p2p',
      sender_id: 'ou_owner',
      sender_type: 'user',
      message_type: 'text',
      reply_to: 'om_missing_quote',
      content: '外层引用一条已删消息',
      timestamp: String(base + 5),
    });
    await Promise.all([p1, p2]);
    await vi.waitFor(() => expect(injected.length).toBe(2), { timeout: 2000 });

    // 第 1 簇带 worker_id & worker_archived="true"
    expect(injected[0]!.text).toContain('worker_id="task-1"');
    expect(injected[0]!.text).toContain('worker_archived="true"');
    // 第 2 簇因 inject 抛错触发 msg.failed 且记录引用读取失败告警
    expect(logs.some((l) => l.includes('cannot read quoted message om_missing_quote'))).toBe(true);
    expect(events.some((e) => e.type === 'msg.failed' && e.messageId === 'om_cluster_2')).toBe(
      true,
    );

    await reactions.flush();
    reactions.dispose();
    bridge.stop();
  });

  it('MessageReactionTracker：QUEUED 防抖、add/delete 失败容错、会话归档取消、终态自动清理定时器', async () => {
    vi.useFakeTimers();
    const rxEvents: ReactionEvent[] = [];
    const warns: string[] = [];
    let addAttempt = 0;

    const client = {
      addReaction: vi.fn(async (_msgId: string, emoji: string) => {
        addAttempt += 1;
        if (emoji === 'Typing') throw new Error('add-typing-failed');
        return `rx_${addAttempt}`;
      }),
      deleteReaction: vi.fn(async () => {
        throw new Error('delete-failed');
      }),
    };

    const tracker = new MessageReactionTracker({
      client,
      logger: { info: () => {}, warn: (m) => warns.push(m) },
      queuedSyncDelayMs: 100,
      retainTerminalMs: 200,
      onEvent: (e) => rxEvents.push(e),
    });

    // 消息 A：RECEIVED -> QUEUED (100ms 防抖触发 OneSecond) -> PROCESSING (add 失败、delete 失败容错) -> turn/end error -> FAILED -> 200ms 清理
    tracker.onReceived('om_a');
    await tracker.flush();
    tracker.onQueued('om_a', 'sess-x');
    await vi.advanceTimersByTimeAsync(120);
    await tracker.flush();
    expect(
      rxEvents.some((e) => e.type === 'synced' && e.messageId === 'om_a' && e.state === 'QUEUED'),
    ).toBe(true);

    tracker.onProcessing('om_a', 'sess-x');
    await tracker.flush();
    expect(rxEvents.some((e) => e.type === 'failed' && e.op === 'add')).toBe(true);
    expect(rxEvents.some((e) => e.type === 'failed' && e.op === 'delete')).toBe(true);

    tracker.onTurnEnd('sess-x', 'error');
    await tracker.flush();
    expect(tracker.getState('om_a')).toBe('FAILED');

    // 推进 250ms 触发 retainTerminalMs 自动清理
    await vi.advanceTimersByTimeAsync(250);
    expect(tracker.getState('om_a')).toBeUndefined();

    // 消息 B：QUEUED 期间遇到 aborted -> CANCELLED
    tracker.onReceived('om_b');
    tracker.onQueued('om_b', 'sess-y');
    tracker.onTurnEnd('sess-y', 'aborted');
    await tracker.flush();
    expect(tracker.getState('om_b')).toBe('CANCELLED');

    // 消息 C：PROCESSING 期间会话归档 -> CANCELLED；空 sessionId 安全忽略
    tracker.onReceived('om_c');
    tracker.onProcessing('om_c', 'sess-z');
    tracker.onSessionArchived('');
    tracker.onSessionArchived('sess-z');
    await tracker.flush();
    expect(tracker.getState('om_c')).toBe('CANCELLED');

    // dispose 释放残留定时器
    tracker.dispose();
    expect(warns.length).toBeGreaterThanOrEqual(2);
  });
});
