import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { describe, expect, it, vi } from 'vitest';
import { LarkCli } from '../../src/cli.ts';
import {
  extractMessageIdsFromBlock,
  LARK_SOURCE,
  larkMessageIdOf,
  larkMessageIdsOf,
  larkSource,
  REMINDER_SOURCE,
} from '../../src/message.ts';
import {
  canTransition,
  createLarkReactionClient,
  extractMessageIdFromBlock,
  extractReactionId,
  MESSAGE_STATE_EMOJIS,
  MessageReactionTracker,
  type ReactionClient,
} from '../../src/reactions.ts';

function createFakeClient() {
  let seq = 0;
  const ops: string[] = [];
  const client: ReactionClient = {
    async addReaction(messageId, emojiType) {
      seq += 1;
      const reactionId = `r_${seq}`;
      ops.push(`add:${messageId}:${emojiType}:${reactionId}`);
      return reactionId;
    },
    async deleteReaction(messageId, reactionId) {
      ops.push(`del:${messageId}:${reactionId}`);
    },
  };
  return { client, ops };
}

describe('MESSAGE_STATE_EMOJIS & transition table', () => {
  it('maps all 8 states to the configured Feishu emoji types', () => {
    expect(MESSAGE_STATE_EMOJIS).toEqual({
      RECEIVED: 'Get',
      QUEUED: 'OneSecond',
      PROCESSING: 'Typing',
      DONE: 'DONE',
      DISPATCHED: 'GoGoGo',
      NO_REPLY: 'DONE',
      FAILED: 'CrossMark',
      CANCELLED: 'GeneralDoNotDisturb',
    });
  });

  it('enforces forward-only transitions and locks terminal states', () => {
    expect(canTransition('RECEIVED', 'QUEUED')).toBe(true);
    expect(canTransition('RECEIVED', 'PROCESSING')).toBe(true);
    expect(canTransition('QUEUED', 'PROCESSING')).toBe(true);
    expect(canTransition('PROCESSING', 'DONE')).toBe(true);
    expect(canTransition('PROCESSING', 'DISPATCHED')).toBe(true);
    expect(canTransition('PROCESSING', 'NO_REPLY')).toBe(true);
    expect(canTransition('PROCESSING', 'FAILED')).toBe(true);
    expect(canTransition('PROCESSING', 'CANCELLED')).toBe(true);

    expect(canTransition('QUEUED', 'RECEIVED')).toBe(false);
    expect(canTransition('PROCESSING', 'QUEUED')).toBe(false);
    expect(canTransition('DONE', 'DISPATCHED')).toBe(true);
    expect(canTransition('DISPATCHED', 'DONE')).toBe(false);
    expect(canTransition('NO_REPLY', 'DONE')).toBe(false);
    expect(canTransition('FAILED', 'PROCESSING')).toBe(false);
    expect(canTransition('CANCELLED', 'QUEUED')).toBe(false);
  });
});

describe('MessageReactionTracker', () => {
  it('rotates reactions mutually exclusively along RECEIVED -> QUEUED -> PROCESSING -> DONE', async () => {
    const { client, ops } = createFakeClient();
    const logger = { warn: vi.fn() };
    const tracker = new MessageReactionTracker({
      client,
      logger,
      retainTerminalMs: 0,
      queuedSyncDelayMs: 0,
    });

    tracker.onReceived('om_1');
    await tracker.flush();
    tracker.onQueued('om_1', 's1');
    await tracker.flush();
    tracker.onTurnStart('s1');
    tracker.onProcessing('om_1', 's1');
    await tracker.flush();
    tracker.onReplied('s1');
    // onReplied transitions to DONE immediately without waiting for turn/end
    expect(tracker.getState('om_1')).toBe('DONE');
    tracker.onTurnEnd('s1', 'completed');
    await tracker.flush();

    expect(tracker.getState('om_1')).toBe('DONE');
    expect(ops).toEqual([
      'add:om_1:Get:r_1',
      'add:om_1:OneSecond:r_2',
      'del:om_1:r_1',
      'add:om_1:Typing:r_3',
      'del:om_1:r_2',
      'add:om_1:DONE:r_4',
      'del:om_1:r_3',
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('settles as DISPATCHED when task dispatch occurs even if lark_notify also succeeded', async () => {
    const { client, ops } = createFakeClient();
    const tracker = new MessageReactionTracker({
      client,
      logger: { warn: vi.fn() },
      retainTerminalMs: 0,
      queuedSyncDelayMs: 0,
    });

    tracker.onReceived('om_2');
    await tracker.flush();
    tracker.onQueued('om_2', 's1');
    tracker.onTurnStart('s1');
    tracker.onProcessing('om_2', 's1');
    tracker.onReplied('s1');
    expect(tracker.getState('om_2')).toBe('DONE');
    tracker.onDispatched('s1');
    expect(tracker.getState('om_2')).toBe('DISPATCHED');
    tracker.onTurnEnd('s1', 'completed');
    await tracker.flush();

    expect(tracker.getState('om_2')).toBe('DISPATCHED');
    expect(ops).toEqual(['add:om_2:Get:r_1', 'add:om_2:GoGoGo:r_2', 'del:om_2:r_1']);
  });

  it('isolates dispatched/replied flags per message across steering and across turns', async () => {
    const { client } = createFakeClient();
    const infoLogs: string[] = [];
    const tracker = new MessageReactionTracker({
      client,
      logger: { info: (msg) => infoLogs.push(msg), warn: vi.fn() },
      retainTerminalMs: 0,
      queuedSyncDelayMs: 0,
    });

    // M1 enters turn and dispatches a task
    tracker.onReceived('om_m1');
    tracker.onQueued('om_m1', 's1');
    tracker.onTurnStart('s1');
    tracker.onProcessing('om_m1', 's1');
    tracker.onDispatched('s1');
    tracker.onReplied('s1');

    // M2 arrives later in the same turn, waits in QUEUED, then enters PROCESSING and only replies
    tracker.onReceived('om_m2');
    tracker.onQueued('om_m2', 's1');
    expect(tracker.getState('om_m2')).toBe('QUEUED');
    tracker.onProcessing('om_m2', 's1');
    tracker.onReplied('s1');

    // Turn ends: M1 is DISPATCHED, M2 is DONE (not polluted by M1)
    tracker.onTurnEnd('s1', 'completed');
    await tracker.flush();

    expect(tracker.getState('om_m1')).toBe('DISPATCHED');
    expect(tracker.getState('om_m2')).toBe('DONE');
    expect(infoLogs.some((line) => line.includes('message=om_m2 QUEUED->PROCESSING'))).toBe(true);

    // Next turn dispatches a task: must NOT upgrade previous turn's M2 (DONE) to DISPATCHED
    tracker.onReceived('om_m3');
    tracker.onQueued('om_m3', 's1');
    tracker.onTurnStart('s1');
    tracker.onProcessing('om_m3', 's1');
    tracker.onDispatched('s1');
    tracker.onTurnEnd('s1', 'completed');
    await tracker.flush();

    expect(tracker.getState('om_m2')).toBe('DONE');
    expect(tracker.getState('om_m3')).toBe('DISPATCHED');
  });

  it('skips OneSecond when PROCESSING starts within queuedSyncDelayMs and syncs it when waiting longer', async () => {
    vi.useFakeTimers();
    try {
      const { client, ops } = createFakeClient();
      const tracker = new MessageReactionTracker({
        client,
        logger: { warn: vi.fn() },
        retainTerminalMs: 0,
        queuedSyncDelayMs: 150,
      });

      // Fast path: QUEUED -> PROCESSING after 30ms skips OneSecond
      tracker.onReceived('om_fast');
      await tracker.flush();
      tracker.onQueued('om_fast', 's1');
      await vi.advanceTimersByTimeAsync(30);
      tracker.onProcessing('om_fast', 's1');
      await tracker.flush();
      expect(ops.filter((op) => op.startsWith('add:om_fast:'))).toEqual([
        'add:om_fast:Get:r_1',
        'add:om_fast:Typing:r_2',
      ]);

      // Busy path: stays QUEUED past 150ms syncs OneSecond
      tracker.onReceived('om_busy');
      await tracker.flush();
      tracker.onQueued('om_busy', 's1');
      await vi.advanceTimersByTimeAsync(160);
      await tracker.flush();
      expect(ops.filter((op) => op.startsWith('add:om_busy:'))).toEqual([
        'add:om_busy:Get:r_3',
        'add:om_busy:OneSecond:r_4',
      ]);

      tracker.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs addReaction and deleteReaction concurrently during a transition', async () => {
    let deleteStartedWhileAddPending = false;
    let releaseAdd!: () => void;
    let addCalls = 0;
    const client: ReactionClient = {
      async addReaction(_messageId, _emojiType) {
        addCalls += 1;
        if (addCalls === 2) {
          await new Promise<void>((resolve) => {
            releaseAdd = resolve;
          });
        }
        return `r_${addCalls}`;
      },
      async deleteReaction() {
        if (addCalls === 2) {
          deleteStartedWhileAddPending = true;
          releaseAdd();
        }
      },
    };
    const tracker = new MessageReactionTracker({
      client,
      logger: { warn: vi.fn() },
      retainTerminalMs: 0,
      queuedSyncDelayMs: 0,
    });

    tracker.onReceived('om_par');
    await tracker.flush();
    tracker.onProcessing('om_par', 's1');
    await tracker.flush();

    expect(deleteStartedWhileAddPending).toBe(true);
  });

  it('settles as NO_REPLY when completed without lark_notify or dispatch', async () => {
    const { client, ops } = createFakeClient();
    const tracker = new MessageReactionTracker({
      client,
      logger: { warn: vi.fn() },
      retainTerminalMs: 0,
    });

    tracker.onReceived('om_3');
    await tracker.flush();
    tracker.onTurnStart('s1');
    tracker.onProcessing('om_3', 's1');
    await tracker.flush();
    tracker.onTurnEnd('s1', 'completed');
    await tracker.flush();

    expect(tracker.getState('om_3')).toBe('NO_REPLY');
    expect(ops).toContain('add:om_3:DONE:r_3');
  });

  it('handles FAILED and CANCELLED paths including inject error, turn error, abort, and archive', async () => {
    const { client } = createFakeClient();
    const tracker = new MessageReactionTracker({
      client,
      logger: { warn: vi.fn() },
      retainTerminalMs: 0,
    });

    tracker.onReceived('om_fail_inject');
    tracker.onFailed('om_fail_inject');
    expect(tracker.getState('om_fail_inject')).toBe('FAILED');

    tracker.onReceived('om_cancel_stop');
    tracker.onCancelled('om_cancel_stop');
    expect(tracker.getState('om_cancel_stop')).toBe('CANCELLED');

    tracker.onReceived('om_turn_err');
    tracker.onQueued('om_turn_err', 's_err');
    tracker.onProcessing('om_turn_err', 's_err');
    tracker.onTurnEnd('s_err', 'error');
    expect(tracker.getState('om_turn_err')).toBe('FAILED');

    tracker.onReceived('om_turn_abort_proc');
    tracker.onQueued('om_turn_abort_proc', 's_abort');
    tracker.onProcessing('om_turn_abort_proc', 's_abort');
    tracker.onReceived('om_turn_abort_queued');
    tracker.onQueued('om_turn_abort_queued', 's_abort');
    tracker.onTurnEnd('s_abort', 'aborted');
    expect(tracker.getState('om_turn_abort_proc')).toBe('CANCELLED');
    expect(tracker.getState('om_turn_abort_queued')).toBe('CANCELLED');

    tracker.onReceived('om_archived');
    tracker.onQueued('om_archived', 's_arch');
    tracker.onSessionArchived('s_arch');
    expect(tracker.getState('om_archived')).toBe('CANCELLED');

    await tracker.flush();
  });

  it('coalesces rapid intermediate transitions while first API call is in flight', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const added: string[] = [];
    const deleted: string[] = [];
    let seq = 0;
    const client: ReactionClient = {
      async addReaction(_messageId, emojiType) {
        seq += 1;
        added.push(emojiType);
        if (seq === 1) await firstGate;
        return `r_${seq}`;
      },
      async deleteReaction(_messageId, reactionId) {
        deleted.push(reactionId);
      },
    };
    const tracker = new MessageReactionTracker({
      client,
      logger: { warn: vi.fn() },
      retainTerminalMs: 0,
    });

    tracker.onReceived('om_fast');
    await Promise.resolve();
    await Promise.resolve();
    tracker.onQueued('om_fast', 's1');
    tracker.onProcessing('om_fast', 's1');
    releaseFirst();
    await tracker.flush();

    expect(added).toEqual(['Get', 'Typing']);
    expect(deleted).toEqual(['r_1']);
  });

  it('logs warnings and keeps operating when Feishu reaction API fails', async () => {
    const logger = { warn: vi.fn() };
    const client: ReactionClient = {
      async addReaction(_messageId, emojiType) {
        if (emojiType === 'Get') throw new Error('network down');
        return 'r_ok';
      },
      async deleteReaction() {
        throw new Error('delete failed');
      },
    };
    const tracker = new MessageReactionTracker({ client, logger, retainTerminalMs: 0 });

    tracker.onReceived('om_flaky');
    await tracker.flush();
    tracker.onQueued('om_flaky', 's1');
    await tracker.flush();

    expect(tracker.getState('om_flaky')).toBe('QUEUED');
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('createLarkReactionClient & helpers', () => {
  it('calls lark-cli with Windows-safe flags and stdin JSON payloads', async () => {
    const calls: { args: readonly string[]; input?: string }[] = [];
    const cli = new LarkCli(
      async (_cmd, args, options) => {
        calls.push({ args, input: options.input });
        if (args.includes('create')) {
          return {
            stdout: JSON.stringify({ code: 0, data: { reaction_id: 'ZCaCIjUB=+/1' } }),
            stderr: '',
            code: 0,
          };
        }
        return { stdout: JSON.stringify({ code: 0, data: {} }), stderr: '', code: 0 };
      },
      { file: 'lark-cli', args: [] },
    );

    const client = createLarkReactionClient(() => cli);
    const id = await client.addReaction('om_abc123', 'Get');
    expect(id).toBe('ZCaCIjUB=+/1');
    await client.deleteReaction('om_abc123', 'ZCaCIjUB=+/1');

    expect(calls[0]).toEqual({
      args: [
        'im',
        'reactions',
        'create',
        '--as',
        'bot',
        '--message-id',
        'om_abc123',
        '--data',
        '-',
        '--json',
      ],
      input: JSON.stringify({ reaction_type: { emoji_type: 'Get' } }),
    });
    expect(calls[1]).toEqual({
      args: ['im', 'reactions', 'delete', '--as', 'bot', '--params', '-', '--json'],
      input: JSON.stringify({ message_id: 'om_abc123', reaction_id: 'ZCaCIjUB=+/1' }),
    });
  });

  it('extracts reaction_id and message_id helpers correctly', () => {
    expect(extractReactionId({ reaction_id: 'r1' })).toBe('r1');
    expect(extractReactionId({ data: { reaction_id: 'r2' } })).toBe('r2');
    expect(extractReactionId({})).toBeUndefined();
    expect(
      extractMessageIdFromBlock(
        '<lark-message message_id="om_999" time="12:00">\nhi\n</lark-message>',
      ),
    ).toBe('om_999');
    expect(
      extractMessageIdsFromBlock(
        [
          '<lark-message message_id="om_1" time="11:48">\n转发内容\n</lark-message>',
          '<lark-message message_id="om_2" reply_to="om_1" time="11:48">\n评论\n</lark-message>',
          '<lark-message message_id="om_1" time="11:48">\n重复ID\n</lark-message>',
        ].join('\n'),
      ),
    ).toEqual(['om_1', 'om_2']);
    expect(extractMessageIdsFromBlock('plain text without tags')).toEqual([]);
  });

  it('handles larkSource and larkMessageIdsOf for single, batch, legacy, and non-lark messages', () => {
    expect(larkSource()).toEqual({ kind: 'lark-bridge' });
    expect(larkSource('')).toEqual({ kind: 'lark-bridge' });
    expect(larkSource(' om_1 ')).toEqual({
      kind: 'lark-bridge',
      messageId: 'om_1',
      messageIds: ['om_1'],
    });
    expect(larkSource(['om_1', 'om_2', 'om_1', ''])).toEqual({
      kind: 'lark-bridge',
      messageIds: ['om_1', 'om_2'],
    });

    const batchMsg = createUserMessage({
      content: [{ type: 'text', text: 'merged' }],
      source: larkSource(['om_a', 'om_b']),
    });
    expect(larkMessageIdsOf(batchMsg)).toEqual(['om_a', 'om_b']);
    expect(larkMessageIdOf(batchMsg)).toBe('om_a');

    const legacySingleSourceMsg = createUserMessage({
      content: [{ type: 'text', text: 'legacy' }],
      source: { kind: 'lark-bridge', messageId: 'om_legacy' },
    });
    expect(larkMessageIdsOf(legacySingleSourceMsg)).toEqual(['om_legacy']);

    const xmlFallbackMsg = createUserMessage({
      content: [
        {
          type: 'text',
          text: [
            '<lark-message message_id="om_x1" time="11:48">\nfirst\n</lark-message>',
            '<lark-message message_id="om_x2" reply_to="om_x1" time="11:48">\nsecond\n</lark-message>',
          ].join('\n'),
        },
        {
          type: 'text',
          text: '<lark-message message_id="om_x2" time="11:48">\ndup\n</lark-message>',
        },
      ],
      source: LARK_SOURCE,
    });
    expect(larkMessageIdsOf(xmlFallbackMsg)).toEqual(['om_x1', 'om_x2']);

    const reminderMsg = createUserMessage({
      content: [{ type: 'text', text: '<lark-message message_id="om_ignored">x</lark-message>' }],
      source: REMINDER_SOURCE,
    });
    expect(larkMessageIdsOf(reminderMsg)).toEqual([]);
    expect(larkMessageIdOf(reminderMsg)).toBeUndefined();

    const nonLarkMsg = createUserMessage({
      content: [{ type: 'text', text: '<lark-message message_id="om_other">x</lark-message>' }],
      source: { kind: 'human' },
    });
    expect(larkMessageIdsOf(nonLarkMsg)).toEqual([]);
  });

  it('transitions every message in a multi-message batch without leaving any stuck in QUEUED', async () => {
    const { client } = createFakeClient();
    const tracker = new MessageReactionTracker({
      client,
      logger: { warn: vi.fn() },
      retainTerminalMs: 0,
      queuedSyncDelayMs: 0,
    });

    // 同批 2 条消息（复现转发 + 评论场景）
    tracker.onReceived('om_fwd');
    tracker.onReceived('om_cmt');
    tracker.onQueued('om_fwd', 's1');
    tracker.onQueued('om_cmt', 's1');
    tracker.onTurnStart('s1');

    const merged = createUserMessage({
      content: [
        {
          type: 'text',
          text: [
            '<lark-message message_id="om_fwd" time="11:48">\nsentry\n</lark-message>',
            '<lark-message message_id="om_cmt" reply_to="om_fwd" time="11:48">\n看看这两个\n</lark-message>',
          ].join('\n'),
        },
      ],
      source: larkSource(['om_fwd', 'om_cmt']),
    });
    for (const id of larkMessageIdsOf(merged)) {
      tracker.onProcessing(id, 's1');
    }
    expect(tracker.getState('om_fwd')).toBe('PROCESSING');
    expect(tracker.getState('om_cmt')).toBe('PROCESSING');

    // 派发 + 回复 + 结束轮次：两条都同步进入 DISPATCHED
    tracker.onDispatched('s1');
    tracker.onReplied('s1');
    tracker.onTurnEnd('s1', 'completed');
    await tracker.flush();

    expect(tracker.getState('om_fwd')).toBe('DISPATCHED');
    expect(tracker.getState('om_cmt')).toBe('DISPATCHED');

    // 批次 A 处理期间，批次 B 排队等待下一轮：批次 A 正常结束不应误伤批次 B 的 QUEUED
    tracker.onReceived('om_a1');
    tracker.onReceived('om_a2');
    tracker.onQueued('om_a1', 's2');
    tracker.onQueued('om_a2', 's2');
    tracker.onProcessing('om_a1', 's2');
    tracker.onProcessing('om_a2', 's2');

    tracker.onReceived('om_b1');
    tracker.onReceived('om_b2');
    tracker.onQueued('om_b1', 's2');
    tracker.onQueued('om_b2', 's2');

    tracker.onReplied('s2');
    tracker.onTurnEnd('s2', 'completed');
    await tracker.flush();

    expect(tracker.getState('om_a1')).toBe('DONE');
    expect(tracker.getState('om_a2')).toBe('DONE');
    expect(tracker.getState('om_b1')).toBe('QUEUED');
    expect(tracker.getState('om_b2')).toBe('QUEUED');

    // 下一轮消费批次 B 并异常结束 -> 批次 B 全部进入 FAILED
    tracker.onTurnStart('s2');
    tracker.onProcessing('om_b1', 's2');
    tracker.onProcessing('om_b2', 's2');
    tracker.onTurnEnd('s2', 'error');
    await tracker.flush();

    expect(tracker.getState('om_b1')).toBe('FAILED');
    expect(tracker.getState('om_b2')).toBe('FAILED');
  });
});
