// 事件桥测试：过滤、去重、静默窗口合批、按创建时间排序投递与生命周期。
import { EventEmitter } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { AuthSnapshot } from '../../src/auth.ts';
import {
  acceptEvent,
  type BoundWorkerInfo,
  EventBridge,
  type FeishuEvent,
  formatLarkMessage,
} from '../../src/bridge.ts';
import { StateStore } from '../../src/state.ts';

/** 就绪的鉴权快照。 */
function ready(): AuthSnapshot {
  return {
    cli: 'connected',
    bot: 'connected',
    user: 'connected',
    ready: true,
    appId: 'cli_x',
    userName: '袁',
    ownerOpenId: 'ou_1',
    checkedAt: 1,
    detail: undefined,
  };
}

/** 可控事件消费者。 */
function consumer() {
  const spawn = vi.fn(() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => void;
    };
    child.kill = vi.fn();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    return child;
  });
  return { spawn };
}

/** 私聊事件。 */
function event(overrides: Partial<FeishuEvent> = {}): FeishuEvent {
  return {
    message_id: 'om_1',
    chat_type: 'p2p',
    sender_id: 'ou_1',
    sender_type: 'user',
    message_type: 'text',
    content: '你好',
    timestamp: '1730000000000',
    ...overrides,
  };
}

/** 测试用的静默窗口毫秒数：足够短，又能覆盖并发写入状态文件的抖动。 */
const WINDOW_MS = 200;

/** 等待指定毫秒。 */
async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** 反复让出事件循环，直到条件成立；用于等待真实文件写入完成。 */
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('condition not met');
}

/** 构造桥。 */
async function bridge(
  auth: AuthSnapshot = ready(),
  workspaceReady = true,
  options: {
    injectImpl?: () => Promise<{ sessionId: string; created: boolean }>;
    json?: () => Promise<unknown>;
    windowMs?: number;
    resolveThreadWorker?: (query: {
      readonly threadId: string;
      readonly rootId: string;
    }) => Promise<BoundWorkerInfo | undefined>;
  } = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), 'lark-bridge-events-'));
  const store = new StateStore(path.join(dir, 'state.json'));
  const inject = vi.fn(options.injectImpl ?? (async () => ({ sessionId: 's1', created: true })));
  const logger = { info: vi.fn(), warn: vi.fn() };
  const json = vi.fn(options.json ?? (async () => ({ messages: [] })));
  const instance = new EventBridge({
    getCli: () => ({ spawn: vi.fn(), json }) as never,
    getAuth: () => auth,
    getWorkspaceReady: () => workspaceReady,
    store,
    sessions: { inject } as never,
    logger,
    messageWindowMs: options.windowMs ?? WINDOW_MS,
    ...(options.resolveThreadWorker === undefined
      ? {}
      : { resolveThreadWorker: options.resolveThreadWorker }),
  });
  return { instance, inject, logger, store, json };
}

describe('EventBridge.start', () => {
  it('以 bot 身份消费事件且不指定档案', async () => {
    const { spawn } = consumer();
    const dir = await mkdtemp(path.join(tmpdir(), 'lark-bridge-events-'));
    const instance = new EventBridge({
      getCli: () => ({ spawn }) as never,
      getAuth: () => ready(),
      getWorkspaceReady: () => true,
      store: new StateStore(path.join(dir, 'state.json')),
      sessions: { inject: vi.fn() } as never,
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    instance.sync(ready());
    instance.stop();
    expect(spawn).toHaveBeenCalledTimes(1);
    const args = spawn.mock.calls[0] as unknown as string[][];
    expect(args[0]).toEqual([
      'event',
      'consume',
      'im.message.receive_v1',
      '--as',
      'bot',
      '--quiet',
      '--timeout',
      '0',
    ]);
  });

  it('工作区无效时 start 不启动消费者', async () => {
    const { spawn } = consumer();
    const dir = await mkdtemp(path.join(tmpdir(), 'lark-bridge-events-'));
    const instance = new EventBridge({
      getCli: () => ({ spawn }) as never,
      getAuth: () => ready(),
      getWorkspaceReady: () => false,
      store: new StateStore(path.join(dir, 'state.json')),
      sessions: { inject: vi.fn() } as never,
      logger: { info: vi.fn(), warn: vi.fn() },
    });

    instance.start();

    expect(spawn).not.toHaveBeenCalled();
    expect(instance.running).toBe(false);
  });

  it('工作区无效时 sync 保持消费者运行', async () => {
    let workspaceReady = true;
    const { spawn } = consumer();
    const dir = await mkdtemp(path.join(tmpdir(), 'lark-bridge-events-'));
    const instance = new EventBridge({
      getCli: () => ({ spawn }) as never,
      getAuth: () => ready(),
      getWorkspaceReady: () => workspaceReady,
      store: new StateStore(path.join(dir, 'state.json')),
      sessions: { inject: vi.fn() } as never,
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    instance.sync(ready());
    expect(instance.running).toBe(true);

    workspaceReady = false;
    instance.sync(ready());

    expect(instance.running).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    instance.stop();
  });
});

describe('acceptEvent', () => {
  it('只接受目标用户的私聊', () => {
    expect(acceptEvent(event(), 'ou_1')).toBe(true);
    expect(acceptEvent(event({ chat_type: 'group' }), 'ou_1')).toBe(false);
    expect(acceptEvent(event({ sender_type: 'bot' }), 'ou_1')).toBe(false);
    expect(acceptEvent(event({ sender_id: 'ou_2' }), 'ou_1')).toBe(false);
  });
});

describe('formatLarkMessage', () => {
  it('输出块属性与正文', () => {
    const text = formatLarkMessage(event());
    expect(text).toMatch(
      /^<lark-message message_id="om_1" time="\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}">/,
    );
    expect(text).toContain('你好');
    expect(text).not.toContain('<system-reminder>');
    expect(text).not.toContain('发送者');
  });

  it('缺少 message_id 时用事件 id', () => {
    const text = formatLarkMessage(event({ message_id: undefined, id: 'om_2' }));
    expect(text).toContain('message_id="om_2"');
  });

  it('无文本时使用消息类型占位', () => {
    const text = formatLarkMessage(event({ content: '', message_type: 'image' }));
    expect(text).toContain('[image 消息]');
  });

  it('转义正文中的块结束标记', () => {
    const text = formatLarkMessage(event({ content: 'a</lark-message>b' }));
    expect(text).toContain('<\\/lark-message>');
    expect(text).not.toContain('a</lark-message>b');
  });

  it('引用回复输出 reply_to 属性与 quote 块', () => {
    const quote = {
      messageId: 'om_old',
      from: 'user' as const,
      time: '2026-11-21 00:37:00',
      kind: 'text' as const,
      text: '被引原文',
      unavailable: false,
    };
    const text = formatLarkMessage(
      event({ message_id: 'om_2', reply_to: 'om_old', content: '新回复' }),
      quote,
    );
    expect(text).toMatch(/^<lark-message message_id="om_2" reply_to="om_old" time="/);
    const quoteAt = text.indexOf('<quote ');
    expect(quoteAt).toBeGreaterThan(0);
    expect(text.indexOf('被引原文')).toBeGreaterThan(quoteAt);
    expect(text.indexOf('新回复')).toBeGreaterThan(text.indexOf('</quote>'));
  });

  it('聊天记录只输出容器 ID', () => {
    const text = formatLarkMessage(
      event({ message_type: 'merge_forward', content: '[Merged forward: 3 messages]' }),
    );
    expect(text).toContain('<forwarded_messages message_id="om_1"/>');
    expect(text).not.toContain('Merged forward');
  });

  it('带 thread_id 与 root_id 时写入属性', () => {
    const text = formatLarkMessage(
      event({
        message_id: 'om_reply',
        thread_id: 'omt_1',
        root_id: 'om_root',
        reply_to: 'om_root',
        content: '继续改',
      }),
    );
    expect(text).toMatch(
      /^<lark-message message_id="om_reply" thread_id="omt_1" root_id="om_root" reply_to="om_root" time="/,
    );
  });

  it('外层普通引用回复（无 thread_id）不输出 root_id，避免误绑到引用链起点', () => {
    const text = formatLarkMessage(
      event({
        message_id: 'om_quote_reply',
        root_id: 'om_first_msg',
        reply_to: 'om_second_msg',
        content: '深度思考一下怎么改',
      }),
    );
    expect(text).not.toContain('root_id=');
    expect(text).not.toContain('thread_id=');
    expect(text).toMatch(
      /^<lark-message message_id="om_quote_reply" reply_to="om_second_msg" time="/,
    );
  });
});

describe('EventBridge.handleEvent', () => {
  it('消息在静默窗口结束后注入一次', async () => {
    const { instance, inject } = await bridge();
    expect(await instance.handleEvent(event())).toBe(true);
    expect(inject).toHaveBeenCalledTimes(1);
    expect(String(inject.mock.calls[0]?.[0]).match(/<lark-message /g)).toHaveLength(1);
  });

  it('窗口内到达的消息合成一次注入', async () => {
    const { instance, inject } = await bridge();
    const first = instance.handleEvent(event({ message_id: 'om_a', content: 'A' }));
    const second = instance.handleEvent(event({ message_id: 'om_b', content: 'B' }));
    await Promise.all([first, second]);
    expect(inject).toHaveBeenCalledTimes(1);
    const text = String(inject.mock.calls[0]?.[0] ?? '');
    expect(text.match(/<lark-message /g)).toHaveLength(2);
    expect(text.indexOf('om_a')).toBeLessThan(text.indexOf('om_b'));
    expect(text).toContain('\n<lark-message ');
  });

  it('Thread 内命中已绑定 Worker 时仍注入 Dispatch，并附加 worker_id 属性且跳过根消息引用拉取', async () => {
    const resolveThreadWorker = vi.fn(
      async (): Promise<BoundWorkerInfo | undefined> => ({
        id: 'task-1',
        title: '重构卡片',
        archived: true,
      }),
    );
    const { instance, inject, json } = await bridge(ready(), true, {
      windowMs: 20,
      resolveThreadWorker,
    });
    await instance.handleEvent(
      event({
        message_id: 'om_in_thread',
        thread_id: 'omt_1',
        root_id: 'om_root_1',
        reply_to: 'om_root_1',
        content: '再加个单测',
      }),
    );
    expect(json).not.toHaveBeenCalled();
    expect(resolveThreadWorker).toHaveBeenCalledTimes(1);
    expect(resolveThreadWorker).toHaveBeenCalledWith({
      threadId: 'omt_1',
      rootId: 'om_root_1',
    });
    expect(inject).toHaveBeenCalledTimes(1);
    const text = String(inject.mock.calls[0]?.[0] ?? '');
    expect(text).toContain('thread_id="omt_1"');
    expect(text).toContain('root_id="om_root_1"');
    expect(text).toContain('worker_id="task-1"');
    expect(text).toContain('worker_title="重构卡片"');
    expect(text).toContain('worker_archived="true"');
    expect(text).toContain('再加个单测');
  });

  it('Thread 未绑定任务（undefined）时正常注入 Dispatch 且不带 worker_id，且不同 Thread 不合并成同一批', async () => {
    const resolveThreadWorker = vi.fn(async (): Promise<BoundWorkerInfo | undefined> => undefined);
    const { instance, inject } = await bridge(ready(), true, {
      windowMs: 20,
      resolveThreadWorker,
    });
    const first = instance.handleEvent(
      event({
        message_id: 'om_t1',
        thread_id: 'omt_a',
        root_id: 'om_r1',
        content: '用项目 A',
        timestamp: '1730000001000',
      }),
    );
    const second = instance.handleEvent(
      event({
        message_id: 'om_t2',
        thread_id: 'omt_b',
        root_id: 'om_r2',
        content: '用项目 B',
        timestamp: '1730000001500',
      }),
    );
    await Promise.all([first, second]);
    expect(resolveThreadWorker).toHaveBeenCalledTimes(2);
    expect(inject).toHaveBeenCalledTimes(2);
    expect(String(inject.mock.calls[0]?.[0] ?? '')).not.toContain('worker_id=');
  });

  it('批次内按创建时间升序拼接', async () => {
    const { instance, inject } = await bridge();
    const now = Date.now();
    const late = instance.handleEvent(
      event({ message_id: 'om_late', timestamp: String(now + 2_000), content: 'LATE' }),
    );
    const early = instance.handleEvent(
      event({ message_id: 'om_early', timestamp: String(now + 1_000), content: 'EARLY' }),
    );
    await Promise.all([late, early]);
    expect(inject).toHaveBeenCalledTimes(1);
    const text = String(inject.mock.calls[0]?.[0] ?? '');
    expect(text.indexOf('om_early')).toBeLessThan(text.indexOf('om_late'));
  });

  it('窗口内到达的第二条消息重置计时', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { instance, inject, store } = await bridge(ready(), true, { windowMs: 80 });
      const first = instance.handleEvent(event({ message_id: 'om_a', content: 'A' }));
      await until(async () => (await store.load()).seen['om_a'] !== undefined);
      await vi.advanceTimersByTimeAsync(60);
      const second = instance.handleEvent(event({ message_id: 'om_b', content: 'B' }));
      await until(async () => (await store.load()).seen['om_b'] !== undefined);
      await vi.advanceTimersByTimeAsync(60);
      expect(inject).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30);
      await Promise.all([first, second]);
      expect(inject).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('引用读取较慢时仍与转发消息合批', async () => {
    const { instance, inject } = await bridge(ready(), true, {
      json: async () => {
        await sleep(300);
        return {
          messages: [
            {
              message_id: 'om_forward',
              msg_type: 'text',
              content: '转发内容',
              create_time: '2026-12-03 16:41',
              sender: { sender_type: 'user' },
            },
          ],
        };
      },
    });
    const forward = instance.handleEvent(
      event({ message_id: 'om_forward', timestamp: String(Date.now()), content: '转发内容' }),
    );
    await sleep(60);
    const comment = instance.handleEvent(
      event({
        message_id: 'om_comment',
        timestamp: String(Date.now() + 500),
        content: '评论',
        reply_to: 'om_forward',
        root_id: 'om_forward',
      }),
    );
    await Promise.all([forward, comment]);
    expect(inject).toHaveBeenCalledTimes(1);
    const text = String(inject.mock.calls[0]?.[0] ?? '');
    expect(text.match(/<lark-message /g)).toHaveLength(2);
    expect(text).not.toContain('<quote');
  });

  it('注入进行中到达的消息进入下一批', async () => {
    let release: (() => void) | undefined;
    let call = 0;
    const { instance, inject } = await bridge(ready(), true, {
      injectImpl: () => {
        call += 1;
        if (call === 1) {
          return new Promise((resolve) => {
            release = () => resolve({ sessionId: 's1', created: true });
          });
        }
        return Promise.resolve({ sessionId: 's1', created: true });
      },
    });
    const first = instance.handleEvent(event({ message_id: 'om_a', content: 'A' }));
    await vi.waitFor(() => expect(inject).toHaveBeenCalledTimes(1));
    const second = instance.handleEvent(event({ message_id: 'om_b', content: 'B' }));
    await sleep(WINDOW_MS + 20);
    expect(inject).toHaveBeenCalledTimes(1);
    release?.();
    await Promise.all([first, second]);
    expect(inject).toHaveBeenCalledTimes(2);
    expect(String(inject.mock.calls[1]?.[0]).match(/<lark-message /g)).toHaveLength(1);
  });

  it('整批注入失败只记录一次并继续', async () => {
    let fail = true;
    const { instance, inject, logger } = await bridge(ready(), true, {
      injectImpl: async () => {
        if (fail) throw new Error('workspace-unregistered');
        return { sessionId: 's1', created: true };
      },
    });
    const first = instance.handleEvent(event({ message_id: 'om_a', content: 'A' }));
    const second = instance.handleEvent(event({ message_id: 'om_b', content: 'B' }));
    await Promise.all([first, second]);
    expect(inject).toHaveBeenCalledTimes(1);
    const failed = logger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((line) => line.includes('failed 2 message'));
    expect(failed).toContain('om_a@');
    expect(failed).toContain('om_b@');
    fail = false;
    expect(await instance.handleEvent(event({ message_id: 'om_c', content: 'C' }))).toBe(true);
    expect(inject).toHaveBeenCalledTimes(2);
  });

  it('重复消息只入队一次', async () => {
    const { instance, inject } = await bridge();
    expect(await instance.handleEvent(event({ message_id: 'om_a' }))).toBe(true);
    expect(await instance.handleEvent(event({ message_id: 'om_a' }))).toBe(false);
    expect(inject).toHaveBeenCalledTimes(1);
    expect(String(inject.mock.calls[0]?.[0]).match(/<lark-message /g)).toHaveLength(1);
  });

  it('停止时清空待注入队列', async () => {
    let release: (() => void) | undefined;
    let call = 0;
    const { instance, inject, logger, store } = await bridge(ready(), true, {
      injectImpl: () => {
        call += 1;
        if (call === 1) {
          return new Promise((resolve) => {
            release = () => resolve({ sessionId: 's1', created: true });
          });
        }
        return Promise.resolve({ sessionId: 's1', created: true });
      },
    });
    const first = instance.handleEvent(event({ message_id: 'om_a' }));
    await vi.waitFor(() => expect(inject).toHaveBeenCalledTimes(1));
    const second = instance.handleEvent(event({ message_id: 'om_b' }));
    await until(async () => (await store.load()).seen['om_b'] !== undefined);
    instance.stop();
    release?.();
    await Promise.all([first, second]);
    expect(inject).toHaveBeenCalledTimes(1);
    const dropped = logger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((line) => line.includes('dropped 1 queued message'));
    expect(dropped).toContain('om_b@');
  });

  it('早于监听启动的消息被过滤', async () => {
    const { spawn } = consumer();
    const dir = await mkdtemp(path.join(tmpdir(), 'lark-bridge-events-'));
    const inject = vi.fn(async () => ({ sessionId: 's1', created: true }));
    const logger = { info: vi.fn(), warn: vi.fn() };
    const instance = new EventBridge({
      getCli: () => ({ spawn }) as never,
      getAuth: () => ready(),
      getWorkspaceReady: () => true,
      store: new StateStore(path.join(dir, 'state.json')),
      sessions: { inject } as never,
      logger,
    });
    instance.start();
    const old = String(Date.now() - 60_000);
    expect(await instance.handleEvent(event({ message_id: 'om_old', timestamp: old }))).toBe(false);
    expect(inject).not.toHaveBeenCalled();
    const filtered = logger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((line) => line.includes('filtered om_old'));
    expect(filtered).toMatch(/created=\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    expect(filtered).toMatch(/received=\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    instance.stop();
  });

  it('鉴权未就绪时记录丢弃', async () => {
    const { instance, inject, logger } = await bridge({
      ...ready(),
      ready: false,
      user: 'disconnected',
    });
    expect(await instance.handleEvent(event())).toBe(false);
    expect(inject).not.toHaveBeenCalled();
    expect(logger.warn.mock.calls.some((call) => String(call[0]).includes('auth not ready'))).toBe(
      true,
    );
  });

  it('工作区无效时注入失败并记录，不创建会话', async () => {
    const { instance, inject, logger } = await bridge(ready(), false, {
      injectImpl: async () => {
        throw new Error('workspace-unregistered');
      },
    });
    expect(await instance.handleEvent(event())).toBe(true);
    expect(inject).toHaveBeenCalledTimes(1);
    expect(
      logger.warn.mock.calls.some((call) => String(call[0]).includes('failed 1 message')),
    ).toBe(true);
  });

  it('忽略群聊、bot 消息与其他用户', async () => {
    const { instance, inject } = await bridge();
    expect(await instance.handleEvent(event({ chat_type: 'group' }))).toBe(false);
    expect(await instance.handleEvent(event({ sender_type: 'bot' }))).toBe(false);
    expect(await instance.handleEvent(event({ sender_id: 'ou_2' }))).toBe(false);
    expect(inject).not.toHaveBeenCalled();
  });

  it('缺少消息标识时丢弃', async () => {
    const { instance, inject } = await bridge();
    expect(await instance.handleEvent(event({ message_id: '', id: '' }))).toBe(false);
    expect(inject).not.toHaveBeenCalled();
  });

  it('引用回复读取被引消息后只注入一次', async () => {
    const { instance, inject, json } = await bridge(ready(), true, {
      json: async () => ({
        messages: [
          {
            message_id: 'om_old',
            msg_type: 'text',
            content: '被引原文',
            create_time: '2026-11-21 00:37',
            sender: { sender_type: 'user' },
          },
        ],
      }),
    });
    expect(await instance.handleEvent(event({ reply_to: 'om_old' }))).toBe(true);
    expect(inject).toHaveBeenCalledTimes(1);
    const block = inject.mock.calls[0]?.[0] ?? '';
    expect(block).toContain('<quote message_id="om_old" from="user"');
    expect(block).toContain('被引原文');
    expect(json.mock.calls[0]?.[0]).toContain('user');
  });

  it('同一批内的引用回复省略引用块', async () => {
    const { instance, inject } = await bridge(ready(), true, {
      json: async () => ({
        messages: [
          {
            message_id: 'om_forward',
            msg_type: 'merge_forward',
            content: '[Merged forward: 1 messages]',
            create_time: '2026-12-03 15:34',
            sender: { sender_type: 'user' },
          },
        ],
      }),
    });
    const base = Date.now() + 1_000;
    const forward = instance.handleEvent(
      event({
        message_id: 'om_forward',
        message_type: 'merge_forward',
        timestamp: String(base),
        content: '占位',
      }),
    );
    const comment = instance.handleEvent(
      event({
        message_id: 'om_comment',
        timestamp: String(base + 1_000),
        content: '先读评论',
        reply_to: 'om_forward',
        root_id: 'om_forward',
      }),
    );
    await Promise.all([forward, comment]);
    expect(inject).toHaveBeenCalledTimes(1);
    const text = String(inject.mock.calls[0]?.[0] ?? '');
    expect(inject.mock.calls[0]?.[1]).toEqual(['om_forward', 'om_comment']);
    expect(text.match(/<lark-message /g)).toHaveLength(2);
    expect(text).toContain('<forwarded_messages message_id="om_forward"/>');
    expect(text).toContain('reply_to="om_forward"');
    expect(text).toContain('先读评论');
    expect(text).not.toContain('<quote');
  });

  it('引用读取失败仍注入并记录警告', async () => {
    const { instance, inject, logger } = await bridge(ready(), true, {
      json: async () => {
        throw new Error('mget failed');
      },
    });
    expect(await instance.handleEvent(event({ reply_to: 'om_missing' }))).toBe(true);
    const block = inject.mock.calls[0]?.[0] ?? '';
    expect(block).toContain('[引用内容读取失败]');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('cannot read quoted message om_missing'),
    );
  });

  it('按 createdAt 相邻 3s 叠加切簇并透传时间范围给 SessionManager', async () => {
    const { instance, inject } = await bridge();
    const base = Date.now() + 60_000;
    const m1 = instance.handleEvent(
      event({ message_id: 'om_1', content: 'A', timestamp: String(base) }),
    );
    const m2 = instance.handleEvent(
      event({ message_id: 'om_2', content: 'B', timestamp: String(base + 2_000) }),
    );
    const m3 = instance.handleEvent(
      event({ message_id: 'om_3', content: 'C', timestamp: String(base + 4_500) }),
    );
    const m4 = instance.handleEvent(
      event({ message_id: 'om_4', content: 'D', timestamp: String(base + 10_000) }),
    );
    await Promise.all([m1, m2, m3, m4]);

    // m1(0s), m2(2s), m3(4.5s) 相邻间隔均 <= 3s -> 第一簇；m4(10s) 距 m3 5.5s > 3s -> 第二簇
    expect(inject).toHaveBeenCalledTimes(2);
    expect(inject.mock.calls[0]?.[1]).toEqual(['om_1', 'om_2', 'om_3']);
    expect(inject.mock.calls[0]?.[2]).toEqual({
      firstCreatedAt: base,
      lastCreatedAt: base + 4_500,
    });
    expect(inject.mock.calls[1]?.[1]).toEqual(['om_4']);
    expect(inject.mock.calls[1]?.[2]).toEqual({
      firstCreatedAt: base + 10_000,
      lastCreatedAt: base + 10_000,
    });
  });
});
