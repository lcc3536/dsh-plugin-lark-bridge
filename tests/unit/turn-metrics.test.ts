import { describe, expect, it } from 'vitest';

import { PricingCatalog } from '../../src/pricing.ts';
import {
  buildExecutionDetailsMarkdown,
  detectAnomalies,
  formatDuration,
  formatMetricsBlock,
  formatTokenCount,
  mergeSpansMs,
  TurnMetricsCollector,
} from '../../src/turn-metrics.ts';

describe('turn-metrics helpers', () => {
  it('mergeSpansMs 合并重叠区间，正确去重并发工具耗时', () => {
    expect(mergeSpansMs([])).toBe(0);
    expect(mergeSpansMs([{ start: 100, end: 50 }])).toBe(0);
    expect(
      mergeSpansMs([
        { start: 100, end: 500 },
        { start: 200, end: 600 },
        { start: 250, end: 400 },
        { start: 800, end: 1_000 },
      ]),
    ).toBe(700);
  });

  it('formatTokenCount 与 formatDuration 格式化各量级', () => {
    expect(formatTokenCount(0)).toBe('0');
    expect(formatTokenCount(850)).toBe('850');
    expect(formatTokenCount(18_400)).toBe('18.4k');
    expect(formatTokenCount(20_000)).toBe('20k');
    expect(formatTokenCount(125_400)).toBe('125k');
    expect(formatTokenCount(1_250_000)).toBe('1.25M');

    expect(formatDuration(0)).toBe('0.0s');
    expect(formatDuration(450)).toBe('450ms');
    expect(formatDuration(14_200)).toBe('14.2s');
    expect(formatDuration(120_000)).toBe('2m');
    expect(formatDuration(135_000)).toBe('2m15s');
  });
});

describe('TurnMetricsCollector', () => {
  it('从完整 Worker session/event 序列折叠单轮与累计指标并渲染双行脚注与执行详情', () => {
    const pricing = new PricingCatalog();
    let clock = 1_000;
    const collector = new TurnMetricsCollector({
      pricing,
      isDispatchSession: (id) => id === 'sess-dispatch',
      now: () => clock,
    });

    // 非法事件静默忽略
    collector.recordEvent('sess-w1', null);
    collector.recordEvent('sess-w1', { type: '' });
    expect(collector.snapshot('sess-w1')).toBeUndefined();
    expect(collector.turnCount('sess-w1')).toBe(0);

    collector.recordEvent('sess-w1', {
      type: 'request/context',
      time: 1_000,
      data: { capacity: { contextWindow: 200_000 } },
    });
    collector.recordEvent('sess-w1', {
      type: 'request/header',
      time: 1_000,
      data: { header: { config: { model: 'gemini-4-neon', reasoningEffort: 'high' } } },
    });
    collector.recordEvent('sess-w1', { type: 'turn/start', time: 1_000, data: { turn: 1 } });
    collector.recordEvent('sess-w1', { type: 'step/start', time: 1_000, data: { step: 1 } });
    collector.recordEvent('sess-w1', {
      type: 'assistant/message',
      time: 4_000,
      data: {
        message: { source: { model: 'gemini-4-neon' } },
        usage: {
          inputTokens: 2_000,
          cacheReadTokens: 16_000,
          cacheWriteTokens: 0,
          outputTokens: 1_000,
        },
      },
    });
    // 并发工具调用（[4000, 6000] 与 [4500, 6500] → 并集 2500ms）+ edit/write 文件收集 + send_report 过滤
    collector.recordEvent('sess-w1', {
      type: 'tool/call',
      time: 4_000,
      data: { callId: 'c1', name: 'edit', arguments: { file_path: 'D:/repo/src/a.ts' } },
    });
    collector.recordEvent('sess-w1', {
      type: 'tool/call',
      time: 4_500,
      data: { callId: 'c2', name: 'write', arguments: { file_path: 'D:/repo/src/b.ts' } },
    });
    collector.recordEvent('sess-w1', {
      type: 'tool/call',
      time: 4_600,
      data: { callId: 'c3', name: 'subagent', arguments: {} },
    });
    collector.recordEvent('sess-w1', {
      type: 'tool/call',
      time: 4_700,
      data: { callId: 'c4', name: 'send_report', arguments: {} },
    });
    collector.recordEvent('sess-w1', {
      type: 'tool/result',
      time: 6_000,
      data: { callId: 'c1', isError: false },
    });
    collector.recordEvent('sess-w1', {
      type: 'tool/result',
      time: 6_500,
      data: { callId: 'c2', isError: false },
    });
    collector.recordEvent('sess-w1', {
      type: 'tool/result',
      time: 5_000,
      data: { callId: 'c3', isError: false },
    });
    collector.recordEvent('sess-w1', {
      type: 'tool/result',
      time: 5_100,
      data: { callId: 'c4', isError: false },
    });
    collector.recordEvent('sess-w1', {
      type: 'turn/end',
      time: 7_000,
      data: { reason: { kind: 'completed' } },
    });

    const snap = collector.snapshot('sess-w1');
    expect(snap).toBeDefined();
    expect(snap?.role).toBe('worker');
    expect(snap?.turn).toBe(1);
    expect(snap?.steps).toBe(1);
    expect(snap?.durationMs).toBe(6_000);
    expect(snap?.llmMs).toBe(3_000);
    expect(snap?.toolMs).toBe(2_500);
    expect(snap?.toolCallCount).toBe(3); // send_report excluded
    expect(snap?.subagentCount).toBe(1);
    expect(snap?.modifiedFiles).toEqual(['D:/repo/src/a.ts', 'D:/repo/src/b.ts']);
    expect(snap?.contextPercent).toBe(9);
    expect(collector.turnCount('sess-w1')).toBe(1);
    expect(collector.lastModel('sess-w1')).toBe('gemini-4-neon');
    expect(collector.lastReasoningEffort('sess-w1')).toBe('high');
    expect(collector.persistedMetrics('sess-w1')).toMatchObject({
      turns: 1,
      lastModel: 'gemini-4-neon',
      lastReasoningEffort: 'high',
    });

    const block = formatMetricsBlock(snap!, {
      workerId: 'worker-20261211184000-a1b2',
      workspaceId: 'custom',
      webGuiUrl: 'http://127.0.0.1:28888/?session=sess-w1',
    });
    expect(block.anomalies).toEqual([]);
    expect(block.primaryLine).toBe('gemini-4-neon(high) · 18k/1k · 89% cache · ¥0.16 · 6.0s');
    expect(block.workerLine).toBe(
      'worker-20261211184000-a1b2 · 第 1 轮 · 1 step · ctx 9% · 累计 ¥0.16',
    );
    expect(block.detailsMarkdown).not.toContain('模型与推理');
    expect(block.detailsMarkdown).not.toContain('耗时拆解');
    expect(block.detailsMarkdown).toContain('LLM 3.0s · Tool 2.5s · 3 tools · 1 subagents');
    expect(block.detailsMarkdown).toContain('`a.ts` · `b.ts`');
    expect(block.detailsMarkdown).toContain(
      '`custom` · [Web GUI](http://127.0.0.1:28888/?session=sess-w1)',
    );

    clock = 9_000;
    expect(collector.snapshot('sess-w1')?.durationMs).toBe(6_000);
  });

  it('Dispatch 与 Worker 统一双行同构脚注，并自动检测全部 7 类异常信号', () => {
    const pricing = new PricingCatalog();
    let clock = 10_000;
    const collector = new TurnMetricsCollector({
      pricing,
      isDispatchSession: (id) => id === 'sess-dispatch',
      now: () => clock,
    });

    // 无 turn/start 直接收到事件时自动初始化 active turn，并触发全部异常条件
    collector.recordEvent('sess-dispatch', {
      type: 'request/context',
      time: 10_000,
      data: { contextWindow: 150_000 },
    });
    collector.recordEvent('sess-dispatch', {
      type: 'turn/start',
      time: 10_000,
      data: { turn: 2 },
    });
    collector.recordEvent('sess-dispatch', { type: 'step/start', time: 10_000 });
    collector.recordEvent('sess-dispatch', {
      type: 'assistant/attempt',
      time: 10_500,
      data: { attempt: 2 },
    });
    collector.recordEvent('sess-dispatch', { type: 'assistant/error', time: 10_600 });
    collector.recordEvent('sess-dispatch', {
      type: 'assistant/message',
      time: 12_000,
      data: {
        message: { source: { model: 'claude-haiku-5.5' } },
        usage: {
          inputTokens: 110_000,
          cacheReadTokens: 15_000,
          cacheWriteTokens: 0,
          outputTokens: 500,
        },
      },
    });
    collector.recordEvent('sess-dispatch', {
      type: 'tool/call',
      time: 12_000,
      data: { callId: 't1', name: 'pwsh', arguments: {} },
    });
    collector.recordEvent('sess-dispatch', {
      type: 'tool/result',
      time: 12_500,
      data: { callId: 't1', isError: true },
    });
    // 仍在进行中的工具调用
    collector.recordEvent('sess-dispatch', {
      type: 'tool/call',
      time: 12_600,
      data: { callId: 't2', name: 'read', arguments: {} },
    });
    collector.recordEvent('sess-dispatch', { type: 'compaction/end', time: 12_700 });

    clock = 13_000;
    const liveSnap = collector.snapshot('sess-dispatch')!;
    expect(liveSnap.role).toBe('dispatch');
    expect(liveSnap.durationMs).toBe(3_000);
    expect(liveSnap.toolMs).toBe(900); // 500ms + 400ms open tool

    const dispatchBlock = formatMetricsBlock(liveSnap, {
      label: 'dispatch',
      webGuiUrl: 'http://127.0.0.1:28888/?session=sess-dispatch',
    });
    expect(dispatchBlock.primaryLine.startsWith('claude-haiku-5.5 · ')).toBe(true);
    expect(dispatchBlock.workerLine).toContain('dispatch · 第 2 轮 · 1 step · ctx 83% · 累计 ');
    expect(dispatchBlock.detailsMarkdown).toContain(
      '[Web GUI](http://127.0.0.1:28888/?session=sess-dispatch)',
    );
    expect(dispatchBlock.detailsMarkdown).toContain('compact ×1 (this turn)');
    expect(dispatchBlock.detailsMarkdown).toContain('long-ctx');
    expect(dispatchBlock.detailsMarkdown).not.toContain('上下文窗口');
    expect(dispatchBlock.detailsMarkdown).not.toContain('费用明细');
    expect(dispatchBlock.anomalies.some((a) => a.includes('上下文压缩'))).toBe(true);
    expect(dispatchBlock.anomalies.some((a) => a.includes('上下文占用 83%'))).toBe(true);
    expect(dispatchBlock.anomalies.some((a) => a.includes('长上下文阶梯价'))).toBe(true);
    expect(dispatchBlock.anomalies.some((a) => a.includes('pwsh×1'))).toBe(true);
    expect(dispatchBlock.anomalies.some((a) => a.includes('LLM 重试×2'))).toBe(true);
    expect(dispatchBlock.anomalies.some((a) => a.includes('缓存命中率偏低'))).toBe(true);

    // 结束为异常原因
    collector.recordEvent('sess-dispatch', {
      type: 'turn/end',
      time: 13_500,
      data: { reason: { kind: 'interrupted' } },
    });
    const endedSnap = collector.snapshot('sess-dispatch')!;
    const alerts = detectAnomalies(endedSnap);
    expect(alerts.some((a) => a.includes('非正常结束 (interrupted)'))).toBe(true);

    // 指标块含异常列表
    const endedBlock = formatMetricsBlock(endedSnap);
    expect(endedBlock.anomalies).toContain('⚡ 本轮已触发上下文压缩');

    // 超过 8 个修改文件时截断展示
    const manyFilesDetails = buildExecutionDetailsMarkdown({
      ...endedSnap,
      modifiedFiles: Array.from({ length: 10 }, (_, i) => `/repo/f${i}.ts`),
    });
    expect(manyFilesDetails).toContain('+2');

    // isRunning 随 turn/start 与 turn/end 切换
    expect(collector.isRunning('sess-unknown')).toBe(false);
    expect(collector.isRunning('sess-dispatch')).toBe(false);
    collector.recordEvent('sess-dispatch', { type: 'turn/start', time: 14_000, data: { turn: 3 } });
    expect(collector.isRunning('sess-dispatch')).toBe(true);
    collector.recordEvent('sess-dispatch', {
      type: 'turn/end',
      time: 14_500,
      data: { reason: { kind: 'completed' } },
    });
    expect(collector.isRunning('sess-dispatch')).toBe(false);
  });

  it('通过 model/selection 事件与 recordModelSelection 稳定捕获推理级别', () => {
    const collector = new TurnMetricsCollector({ pricing: new PricingCatalog() });
    collector.recordEvent('sess-m1', {
      type: 'model/selection',
      time: 1_000,
      data: { provider: 'kuro-gemini4', model: 'gemini-4-neon', reasoningEffort: 'low' },
    });
    expect(collector.lastModel('sess-m1')).toBe('gemini-4-neon');
    expect(collector.lastReasoningEffort('sess-m1')).toBe('low');

    // overwrite=false 不覆盖已有值
    collector.recordModelSelection(
      'sess-m1',
      { model: 'other-model', reasoningEffort: 'high' },
      false,
    );
    expect(collector.lastModel('sess-m1')).toBe('gemini-4-neon');
    expect(collector.lastReasoningEffort('sess-m1')).toBe('low');

    // overwrite=true（如 agent/pre-step.modelSelection）更新为最新有效选择
    collector.recordModelSelection('sess-m1', {
      model: 'gpt-6.2-astra',
      reasoningEffort: 'max',
    });
    expect(collector.lastModel('sess-m1')).toBe('gpt-6.2-astra');
    expect(collector.lastReasoningEffort('sess-m1')).toBe('max');
  });

  it('applyBackfill 与 live 增量合并防双算，并准确处理 +未定价 与 0ms 隐藏', () => {
    const pricing = new PricingCatalog();
    const collector = new TurnMetricsCollector({ pricing });

    // 先产生一轮 live 计费（¥2），再叠加权威 backfill（历史 ¥5 + 未定价标记）
    collector.recordEvent('sess-merge', { type: 'turn/start', time: 5_000 });
    collector.recordEvent('sess-merge', {
      type: 'assistant/message',
      time: 5_500,
      data: {
        message: { source: { model: 'deepseek-chat' } },
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      },
    });
    collector.recordEvent('sess-merge', { type: 'turn/end', time: 6_000 });

    // 先 hydrate 一个过时的台账基线（¥1），验证 applyBackfill 用权威历史值 + liveCost 覆盖而非叠加
    collector.hydrateSession('sess-merge', { turns: 2, cumulativeCostCny: 1 });
    collector.applyBackfill('sess-merge', {
      turns: 3,
      cumulativeCostCny: 5,
      hasCumulativeCost: true,
      hasUnpricedCumulative: true,
      compactionCount: 1,
      lastModel: 'deepseek-chat',
    });

    // 幂等：二次 applyBackfill 不会重复叠加
    collector.applyBackfill('sess-merge', {
      turns: 99,
      cumulativeCostCny: 999,
      hasCumulativeCost: true,
      hasUnpricedCumulative: false,
      compactionCount: 9,
    });

    const snap = collector.snapshot('sess-merge');
    expect(snap).toBeDefined();
    if (snap === undefined) throw new Error('expected snapshot');
    expect(snap.turn).toBe(4);
    expect(snap.cumulativeCostCny).toBeCloseTo(7, 6);
    expect(snap.hasUnpricedCumulative).toBe(true);

    const block = formatMetricsBlock(snap, { label: 'dispatch' });
    expect(block.workerLine).toContain('累计 ¥7.00+未定价');

    // steps === 0 && durationMs === 0 时不输出 0ms 占位
    const emptyBlock = formatMetricsBlock(
      {
        ...snap,
        steps: 0,
        durationMs: 0,
        llmDurationMs: 0,
        toolDurationMs: 0,
        toolCalls: 0,
        toolErrors: 0,
        topTools: [],
        costCny: undefined,
        hasUnpricedStep: true,
      },
      { label: 'worker-1' },
    );
    expect(emptyBlock.primaryLine).toContain('未定价');
    expect(emptyBlock.primaryLine).not.toContain('0ms');
  });

  it('subagent/catalog 实时滚存多层子代理费用并防范环路死循环', () => {
    const pricing = new PricingCatalog();
    const collector = new TurnMetricsCollector({ pricing });
    collector.recordEvent('root', { type: 'turn/start', time: 1_000 });
    collector.recordEvent('root', {
      type: 'subagent/catalog',
      time: 1_100,
      data: { childId: 'child' },
    });
    collector.recordEvent('child', {
      type: 'subagent/catalog',
      time: 1_150,
      data: { childId: 'root' }, // 故意制造环
    });
    collector.recordEvent('child', {
      type: 'assistant/message',
      time: 1_200,
      data: {
        message: { source: { model: 'deepseek-chat' } },
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      },
    });
    collector.recordEvent('root', { type: 'turn/end', time: 1_500 });

    expect(collector.persistedMetrics('root')?.cumulativeCostCny).toBeCloseTo(2, 6);
  });
});
