import { describe, expect, it, vi } from 'vitest';

import type { LarkCli } from '../../src/cli.ts';
import {
  buildDispatchReceiptCards,
  extractDispatchReceipt,
  receiptSummaryOf,
  sendDispatchReceipt,
} from '../../src/dispatch-receipt.ts';

describe('dispatch-receipt', () => {
  it('从 worker_create 与 worker_send 提取完整 prompt 与逻辑元数据', () => {
    expect(extractDispatchReceipt('worker_stop', {}, {})).toBeUndefined();
    expect(extractDispatchReceipt('worker_create', null, {})).toBeUndefined();
    expect(extractDispatchReceipt('worker_create', { prompt: 'x' }, {})).toBeUndefined();

    const created = extractDispatchReceipt(
      'worker_create',
      {
        title: '修复登录鉴权',
        prompt: '排查 src/auth.ts 的竞态问题并补齐测试',
        workspace_id: 'custom',
        message_id: 'om_root_1',
        model: 'gemini-4-neon',
      },
      {
        workerId: 'worker-20261211184500-a1b2',
        sessionId: 'sess-w1',
        workspaceId: 'custom',
        agentPreset: 'coding',
        title: '修复登录鉴权',
      },
    );
    expect(created).toEqual({
      kind: 'create',
      workerId: 'worker-20261211184500-a1b2',
      sessionId: 'sess-w1',
      title: '修复登录鉴权',
      prompt: '排查 src/auth.ts 的竞态问题并补齐测试',
      workspaceId: 'custom',
      model: 'gemini-4-neon',
      agentPreset: 'coding',
      turn: 1,
      replyTo: 'om_root_1',
    });
    expect(receiptSummaryOf(created!)).toBe('已派发 · 修复登录鉴权（第 1 轮）');

    const sent = extractDispatchReceipt(
      'worker_send',
      { worker_id: 'worker-1', text: '把单测也跑一下' },
      { workerId: 'worker-1', sessionId: 'sess-w1', title: '修复登录', restored: true },
      2,
      'claude-sonnet-5.5',
      false,
      'high',
    );
    expect(sent?.turn).toBe(3);
    expect(sent?.restored).toBe(true);
    expect(sent?.reasoningEffort).toBe('high');
    expect(receiptSummaryOf(sent!)).toBe('已恢复并转交 · 修复登录（第 3 轮）');

    const normalSend = extractDispatchReceipt(
      'worker_send',
      { worker_id: 'worker-2', text: '补充说明' },
      { workerId: 'worker-2', sessionId: 'sess-w2' },
      0,
    );
    expect(receiptSummaryOf(normalSend!)).toBe('已转交（第 1 轮）');

    // Worker 正在运行中收到 worker_send（steer 插入当前 Turn 下一步）时展示当前轮次而非 +1
    const runningSend = extractDispatchReceipt(
      'worker_send',
      { worker_id: 'worker-3', text: '顺便看下日志' },
      { workerId: 'worker-3', sessionId: 'sess-w3', title: '调研' },
      1,
      'gemini-4-neon',
      true,
    );
    expect(runningSend?.turn).toBe(1);

    const runningSendZero = extractDispatchReceipt(
      'worker_send',
      { worker_id: 'worker-4', text: '追问' },
      { workerId: 'worker-4', sessionId: 'sess-w4' },
      0,
      undefined,
      true,
    );
    expect(runningSendZero?.turn).toBe(1);

    // worker_send 即使传入来源 message_id（如跨话题联动），也不提取为 replyTo
    const crossTopicSend = extractDispatchReceipt(
      'worker_send',
      { worker_id: 'worker-b', text: '同步修改接口', message_id: 'om_from_topic_a' },
      { workerId: 'worker-b', sessionId: 'sess-wb', title: '后端修复' },
      1,
    );
    expect(crossTopicSend?.replyTo).toBeUndefined();
  });

  it('buildDispatchReceiptCards 默认收起完整 prompt，使用中性灰底标题条并在传入 metrics 时复用统一双行尾部', () => {
    const receipt = extractDispatchReceipt(
      'worker_create',
      { prompt: '## 步骤\n1. 读取配置\n2. 运行测试' },
      { workerId: 'worker-1', sessionId: 'sess-1', workspaceId: 'ws-a', title: '巡检' },
      0,
      'gemini-4-neon',
      false,
      'high',
    )!;
    const cardsWithoutMetrics = buildDispatchReceiptCards(receipt);
    expect(cardsWithoutMetrics).toHaveLength(1);
    expect(cardsWithoutMetrics[0]?.header).toBeUndefined();
    const body = cardsWithoutMetrics[0]?.body as {
      padding: string;
      elements: Array<Record<string, unknown>>;
    };
    expect(body.padding).toBe('0px');
    expect(body.elements).toHaveLength(1);
    const panel = body.elements[0] as {
      tag: string;
      expanded: boolean;
      header: { background_color: string; title: { content: string } };
      elements: Array<{
        tag: string;
        columns: Array<{ padding: string; elements: Array<Record<string, unknown>> }>;
      }>;
    };
    expect(panel.tag).toBe('collapsible_panel');
    expect(panel.expanded).toBe(false);
    expect(panel.header.background_color).toBe('grey-100');
    expect(panel.header.title.content).toBe('**已派发 · 巡检（第 1 轮）**');
    const inner = panel.elements[0]?.columns[0]?.elements ?? [];
    expect(inner).toEqual([{ tag: 'markdown', content: '## 步骤\n1. 读取配置\n2. 运行测试' }]);

    const cardsWithMetrics = buildDispatchReceiptCards(receipt, {
      primaryLine: 'gemini-4-neon(high) · 12k/800 · 80% cache · ¥0.12 · 2.1s',
      workerLine: 'dispatch · 第 3 轮 · 1 step · ctx 6% · 累计 ¥0.45',
      detailsMarkdown: 'LLM 2.1s · 1 tools',
      anomalies: [],
    });
    const bodyWithMetrics = cardsWithMetrics[0]?.body as
      | {
          elements: Array<{
            elements: Array<{ columns: Array<{ elements: Array<Record<string, unknown>> }> }>;
          }>;
        }
      | undefined;
    const innerWithMetrics = bodyWithMetrics?.elements[0]?.elements[0]?.columns[0]?.elements ?? [];
    expect(innerWithMetrics).toHaveLength(2);
    expect(innerWithMetrics[1]?.['tag']).toBe('collapsible_panel');
    const footerTitle = (innerWithMetrics[1] as { header?: { title?: { content?: string } } })
      .header?.title?.content;
    expect(footerTitle).toContain('gemini-4-neon(high)');
    expect(footerTitle).toContain('dispatch · 第 3 轮');
  });

  it('无来源的创建回执以首张外层卡为根，后续分片回复到该话题', async () => {
    const json = vi
      .fn()
      .mockResolvedValueOnce({ message_id: 'om_first' })
      .mockResolvedValue({ message_id: 'om_more' });
    const bindRoot = vi.fn();
    const deps = {
      getCli: () => ({ json }) as unknown as LarkCli,
      getOwner: () => 'ou_owner',
      bindRoot,
    };
    const receipt = {
      kind: 'create' as const,
      workerId: 'worker-a',
      sessionId: 'sess-a',
      prompt: '测试'.repeat(30000),
      turn: 1,
    };
    await sendDispatchReceipt(deps, receipt);
    expect(json.mock.calls[0]?.[0]).toContain('+messages-send');
    expect(bindRoot).toHaveBeenCalledExactlyOnceWith('worker-a', 'om_first');
    expect(json.mock.calls[1]?.[0]).toEqual(
      expect.arrayContaining(['+messages-reply', 'om_first', '--reply-in-thread']),
    );
    await sendDispatchReceipt(deps, { ...receipt, prompt: '正常创建', replyTo: 'om_new' });
    expect(json.mock.calls.at(-1)?.[0]).toContain('om_new');
    expect(bindRoot).toHaveBeenCalledTimes(1);
  });

  it('sendDispatchReceipt 优先回复到 Worker Thread 并写入卡片索引；缺少 owner 时直接返回 false', async () => {
    const jsonMock = vi.fn().mockResolvedValue({ message_id: 'om_receipt_1' });
    const cli = { json: jsonMock } as unknown as LarkCli;
    const onCardSent = vi.fn().mockRejectedValueOnce(new Error('index err'));

    const receipt = extractDispatchReceipt(
      'worker_send',
      { worker_id: 'worker-1', text: '继续执行' },
      { workerId: 'worker-1', sessionId: 'sess-1' },
      1,
    )!;

    expect(
      await sendDispatchReceipt({ getCli: () => cli, getOwner: () => undefined }, receipt),
    ).toBe(false);

    const ok = await sendDispatchReceipt(
      {
        getCli: () => cli,
        getOwner: () => 'ou_owner',
        resolveTask: async () => ({
          id: 'worker-1',
          title: '排查',
          sessionId: 'sess-1',
          workspaceId: 'ws-1',
          rootMessageId: 'om_root_1',
        }),
        onCardSent,
      },
      receipt,
    );
    expect(ok).toBe(true);
    expect(jsonMock).toHaveBeenCalledTimes(1);
    const argv = jsonMock.mock.calls[0]?.[0] as string[];
    expect(argv).toContain('+messages-reply');
    expect(argv).toContain('om_root_1');
    expect(argv).toContain('--reply-in-thread');
    expect(onCardSent).toHaveBeenCalledWith('om_receipt_1', {
      summary: '已转交 · 排查（第 2 轮）',
      taskId: 'worker-1',
      taskTitle: '排查',
    });

    // resolveTask 失败且无 replyTo 时直接发送给 owner
    jsonMock.mockClear();
    await sendDispatchReceipt(
      {
        getCli: () => cli,
        getOwner: () => 'ou_owner',
        resolveTask: async () => {
          throw new Error('ledger unavailable');
        },
      },
      receipt,
    );
    const directArgv = jsonMock.mock.calls[0]?.[0] as string[];
    expect(directArgv).toContain('+messages-send');
    expect(directArgv).toContain('ou_owner');

    // worker_send 即使 receipt 显式携带其他话题的 replyTo，也强制以目标 worker 绑定的 rootMessageId 为唯一投递目标
    jsonMock.mockClear();
    await sendDispatchReceipt(
      {
        getCli: () => cli,
        getOwner: () => 'ou_owner',
        resolveTask: async () => ({
          id: 'worker-b',
          title: '后端修复',
          sessionId: 'sess-wb',
          rootMessageId: 'om_root_b',
          threadId: 'omt_b',
        }),
      },
      {
        kind: 'send',
        workerId: 'worker-b',
        sessionId: 'sess-wb',
        prompt: '跨话题派发任务',
        turn: 2,
        replyTo: 'om_from_topic_a',
      },
    );
    const crossArgv = jsonMock.mock.calls[0]?.[0] as string[];
    expect(crossArgv).toContain('+messages-reply');
    expect(crossArgv).toContain('om_root_b');
    expect(crossArgv).toContain('--reply-in-thread');
    expect(crossArgv).not.toContain('om_from_topic_a');

    // worker_send 目标 worker 未绑定 rootMessageId 时，也绝不回退到外部 replyTo，而是直发给 owner
    jsonMock.mockClear();
    await sendDispatchReceipt(
      {
        getCli: () => cli,
        getOwner: () => 'ou_owner',
        resolveTask: async () => ({
          id: 'worker-unbound',
          title: '无话题任务',
          sessionId: 'sess-unbound',
        }),
      },
      {
        kind: 'send',
        workerId: 'worker-unbound',
        sessionId: 'sess-unbound',
        prompt: '无绑定话题派发',
        turn: 1,
        replyTo: 'om_from_topic_a',
      },
    );
    const unboundArgv = jsonMock.mock.calls[0]?.[0] as string[];
    expect(unboundArgv).toContain('+messages-send');
    expect(unboundArgv).toContain('ou_owner');
    expect(unboundArgv).not.toContain('om_from_topic_a');
  });
});
