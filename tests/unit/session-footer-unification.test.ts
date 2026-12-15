import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { PricingCatalog } from '../../src/pricing.ts';
import {
  backfillSessionFromDisk,
  decompressZstdFrames,
  parseSessionEventLines,
} from '../../src/session-log-backfill.ts';
import { formatMetricsBlock, TurnMetricsCollector } from '../../src/turn-metrics.ts';

describe('卡片尾部单分支归一与 4 项数据准确度根因修复', () => {
  it('多帧 Zstd 日志权威回填 + subagent/catalog 子代理费用递归归集 + 崩溃截断帧容错', async () => {
    const tempHome = mkdtempSync(path.join(tmpdir(), 'lark-backfill-'));
    try {
      const wsDir = path.join(tempHome, 'sessions', 'ws-main');
      const rootDir = path.join(wsDir, 'sess-root');
      const childDir = path.join(wsDir, 'sess-child-1');
      mkdirSync(rootDir, { recursive: true });
      mkdirSync(childDir, { recursive: true });

      const rootFrame1 = [
        JSON.stringify({
          type: 'request/header',
          time: 1_000,
          data: { header: { config: { model: 'deepseek-chat', reasoningEffort: 'high' } } },
        }),
        JSON.stringify({ type: 'turn/start', time: 1_000, data: { turn: 1 } }),
        JSON.stringify({ type: 'step/start', time: 1_000 }),
        JSON.stringify({
          type: 'assistant/message',
          time: 3_000,
          data: {
            message: { source: { model: 'deepseek-chat' } },
            usage: {
              inputTokens: 100_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 10_000,
            },
          },
        }),
        JSON.stringify({
          type: 'subagent/catalog',
          time: 3_100,
          data: { agents: [{ sessionId: 'sess-child-1', name: 'reviewer' }] },
        }),
      ].join('\n');

      const rootFrame2 = [
        '',
        JSON.stringify({ type: 'turn/end', time: 4_500, data: { reason: { kind: 'completed' } } }),
      ].join('\n');

      // 拼接两帧合法 Zstd + 尾部损坏帧（模拟崩溃瞬间未刷盘）
      const corruptedTail = Buffer.concat([
        Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
        Buffer.from([0xff, 0x00, 0xde, 0xad]),
      ]);
      const multiFrameBuf = Buffer.concat([
        zstdCompressSync(Buffer.from(rootFrame1, 'utf8')),
        zstdCompressSync(Buffer.from(rootFrame2, 'utf8')),
        corruptedTail,
      ]);
      writeFileSync(path.join(rootDir, 'session.v4.jsonl.zstd'), multiFrameBuf);

      // 子代理日志（使用 deepseek-reasoner，费用应归集进父会话累计费用）
      const childLines = [
        JSON.stringify({ type: 'turn/start', time: 3_200, data: { turn: 1 } }),
        JSON.stringify({ type: 'step/start', time: 3_200 }),
        JSON.stringify({
          type: 'assistant/message',
          time: 4_000,
          data: {
            message: { source: { model: 'deepseek-reasoner' } },
            usage: {
              inputTokens: 200_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 20_000,
            },
          },
        }),
        JSON.stringify({ type: 'turn/end', time: 4_200, data: { reason: { kind: 'completed' } } }),
      ].join('\n');
      writeFileSync(
        path.join(childDir, 'session.v4.jsonl.zstd'),
        zstdCompressSync(Buffer.from(childLines, 'utf8')),
      );

      const decompressed = await decompressZstdFrames(multiFrameBuf);
      expect(parseSessionEventLines(decompressed)).toHaveLength(6);

      const pricing = new PricingCatalog();
      const backfill = await backfillSessionFromDisk('sess-root', {
        pricing,
        isDispatch: false,
        dshHome: tempHome,
      });

      expect(backfill).toBeDefined();
      expect(backfill?.turns).toBe(1);
      expect(backfill?.lastModel).toBe('deepseek-chat');
      expect(backfill?.lastReasoningEffort).toBe('high');
      expect(backfill?.lastCompleted?.durationMs).toBe(3_500);
      // root: 100k*2/1M + 10k*3/1M = 0.23 元；child: 200k*2/1M + 20k*3/1M = 0.46 元；合计 0.69 元
      expect(backfill?.cumulativeCostCny).toBeCloseTo(0.69, 4);
      expect(backfill?.lastCompleted?.cumulativeCostCny).toBeCloseTo(0.69, 4);

      // 将回填基线叠加到已有实时事件的 collector：历史 + 实时精确求和，不双算、不覆盖、无 0ms 假占位
      const collector = new TurnMetricsCollector({ pricing });
      collector.applyBackfill('sess-root', backfill!);
      const snap = collector.snapshot('sess-root');
      expect(snap?.durationMs).toBe(3_500);
      expect(snap?.cumulativeCostCny).toBeCloseTo(0.69, 4);

      const block = formatMetricsBlock(snap!, { label: 'worker-1', workspaceId: 'ws-main' });
      expect(block.primaryLine).toContain('deepseek-chat(high)');
      expect(block.primaryLine).toContain('3.5s');
      expect(block.primaryLine).not.toContain('0ms');
      expect(block.workerLine).toBe('worker-1 · 第 1 轮 · 1 step · 累计 ¥0.69');
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('实时 subagent/catalog 子代理费用归集 + 未定价模型显式标注「未定价」+ 零 0ms 假占位 + onAssistantMessage 回调', () => {
    const pricing = new PricingCatalog();
    const onAssistantMessage = vi.fn();
    const clock = 10_000;
    const collector = new TurnMetricsCollector({
      pricing,
      now: () => clock,
      onAssistantMessage,
    });

    // 1) 未定价模型：单轮与累计均显式标注「未定价」，绝不静默显示 ¥0
    collector.recordEvent('sess-unpriced', { type: 'turn/start', time: 10_000, data: { turn: 1 } });
    collector.recordEvent('sess-unpriced', { type: 'step/start', time: 10_000 });
    collector.recordEvent('sess-unpriced', {
      type: 'assistant/message',
      time: 12_000,
      data: {
        message: { source: { model: 'mystery-custom-llm-v9' } },
        usage: { inputTokens: 10_000, outputTokens: 2_000 },
      },
    });
    collector.recordEvent('sess-unpriced', {
      type: 'turn/end',
      time: 12_500,
      data: { reason: { kind: 'completed' } },
    });
    expect(onAssistantMessage).toHaveBeenCalledWith('sess-unpriced');

    const unpricedBlock = formatMetricsBlock(collector.snapshot('sess-unpriced')!, {
      label: 'worker-x',
    });
    expect(unpricedBlock.primaryLine).toContain('mystery-custom-llm-v9');
    expect(unpricedBlock.primaryLine).toContain('未定价');
    expect(unpricedBlock.primaryLine).not.toContain('¥0');
    expect(unpricedBlock.workerLine).toContain('累计 未定价');

    // 2) 实时 subagent/catalog 归集：子代理费用实时累加到父会话，且触发父会话防抖落盘回调
    collector.recordEvent('sess-parent', { type: 'turn/start', time: 20_000, data: { turn: 1 } });
    collector.recordEvent('sess-parent', { type: 'step/start', time: 20_000 });
    collector.recordEvent('sess-parent', {
      type: 'assistant/message',
      time: 21_000,
      data: {
        message: { source: { model: 'deepseek-chat' } },
        usage: { inputTokens: 100_000, outputTokens: 0 }, // 0.20 元
      },
    });
    collector.recordEvent('sess-parent', {
      type: 'subagent/catalog',
      time: 21_100,
      data: { agents: [{ sessionId: 'sess-sub-a' }] },
    });
    collector.recordEvent('sess-sub-a', { type: 'turn/start', time: 21_200 });
    collector.recordEvent('sess-sub-a', {
      type: 'assistant/message',
      time: 22_000,
      data: {
        message: { source: { model: 'deepseek-chat' } },
        usage: { inputTokens: 50_000, outputTokens: 0 }, // 0.10 元
      },
    });
    expect(onAssistantMessage).toHaveBeenCalledWith('sess-parent');
    const parentSnap = collector.snapshot('sess-parent');
    expect(parentSnap?.cumulativeCostCny).toBeCloseTo(0.3, 4);

    // 3) 仅有 hydrate 基线、尚无当前轮事件时，绝不渲染误导性的 0ms 假占位
    collector.hydrateSession('sess-hydrated-only', {
      turns: 5,
      cumulativeCostCny: 1.25,
      lastModel: 'deepseek-chat',
      lastReasoningEffort: 'medium',
    });
    const hydratedSnap = collector.snapshot('sess-hydrated-only');
    expect(hydratedSnap).toBeDefined();
    const hydratedBlock = formatMetricsBlock(hydratedSnap!, { label: 'dispatch' });
    expect(hydratedBlock.primaryLine).toBe('deepseek-chat(medium)');
    expect(hydratedBlock.primaryLine).not.toContain('0ms');
    expect(hydratedBlock.workerLine).toBe('dispatch · 第 5 轮 · 累计 ¥1.25');
  });

  it('firstLiveEventTime 截断防双算：本进程 live 轮次已落盘后触发历史回填，绝不重复叠加费用与轮次', async () => {
    const tempHome = mkdtempSync(path.join(tmpdir(), 'lark-backfill-cutoff-'));
    try {
      const sessDir = path.join(tempHome, 'sessions', 'ws-main', 'sess-resumed');
      mkdirSync(sessDir, { recursive: true });

      // 磁盘上同时存在：历史第 1 轮（t=1000..2000，0.20元）与本进程刚跑完的第 2 轮（t=5000..6000，0.40元）
      const diskLines = [
        JSON.stringify({ type: 'turn/start', time: 1_000, data: { turn: 1 } }),
        JSON.stringify({ type: 'step/start', time: 1_000 }),
        JSON.stringify({
          type: 'assistant/message',
          time: 1_500,
          data: {
            message: { source: { model: 'deepseek-chat' } },
            usage: { inputTokens: 100_000, outputTokens: 0 }, // 0.20 元
          },
        }),
        JSON.stringify({ type: 'turn/end', time: 2_000, data: { reason: { kind: 'completed' } } }),
        JSON.stringify({ type: 'turn/start', time: 5_000, data: { turn: 2 } }),
        JSON.stringify({ type: 'step/start', time: 5_000 }),
        JSON.stringify({
          type: 'assistant/message',
          time: 5_500,
          data: {
            message: { source: { model: 'deepseek-chat' } },
            usage: { inputTokens: 200_000, outputTokens: 0 }, // 0.40 元
          },
        }),
        JSON.stringify({ type: 'turn/end', time: 6_000, data: { reason: { kind: 'completed' } } }),
      ].join('\n');
      writeFileSync(
        path.join(sessDir, 'session.v4.jsonl.zstd'),
        zstdCompressSync(Buffer.from(diskLines, 'utf8')),
      );

      const pricing = new PricingCatalog();
      const collector = new TurnMetricsCollector({ pricing });
      // 本进程仅实时观测到第 2 轮（t=5000..6000）
      collector.recordEvent('sess-resumed', { type: 'turn/start', time: 5_000, data: { turn: 2 } });
      collector.recordEvent('sess-resumed', { type: 'step/start', time: 5_000 });
      collector.recordEvent('sess-resumed', {
        type: 'assistant/message',
        time: 5_500,
        data: {
          message: { source: { model: 'deepseek-chat' } },
          usage: { inputTokens: 200_000, outputTokens: 0 },
        },
      });
      collector.recordEvent('sess-resumed', {
        type: 'turn/end',
        time: 6_000,
        data: { reason: { kind: 'completed' } },
      });

      const cutoffTimeMs = collector.firstLiveEventTime('sess-resumed');
      expect(cutoffTimeMs).toBe(5_000);

      const backfill = await backfillSessionFromDisk('sess-resumed', {
        pricing,
        isDispatch: false,
        dshHome: tempHome,
        cutoffTimeMs,
      });
      expect(backfill?.turns).toBe(1);
      expect(backfill?.cumulativeCostCny).toBeCloseTo(0.2, 4);

      collector.applyBackfill('sess-resumed', backfill!);
      const snap = collector.snapshot('sess-resumed');
      // 历史 0.20 + 本进程 live 0.40 = 精确 0.60（而非 0.60 + 0.40 = 1.00 双算！）
      expect(snap?.turn).toBe(2);
      expect(snap?.cumulativeCostCny).toBeCloseTo(0.6, 4);
      expect(snap?.costCny).toBeCloseTo(0.4, 4);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
