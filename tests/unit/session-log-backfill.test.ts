import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { PricingCatalog } from '../../src/pricing.ts';
import {
  backfillSessionFromDisk,
  decompressZstdFrames,
  parseSessionEventLines,
} from '../../src/session-log-backfill.ts';
import { TurnMetricsCollector } from '../../src/turn-metrics.ts';

function jsonl(events: readonly Record<string, unknown>[]): string {
  return `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
}

describe('session-log-backfill', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeDshHome(): string {
    const dir = mkdtempSync(join(tmpdir(), 'lark-bridge-backfill-'));
    tempDirs.push(dir);
    return dir;
  }

  function writeZstdLog(
    dshHome: string,
    workspace: string,
    sessionId: string,
    content: Buffer,
  ): void {
    const dir = join(dshHome, 'sessions', workspace, sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), content);
  }

  it('decompressZstdFrames 支持单帧、多帧拼接，并在尾部崩溃截断帧时降级保留前序完整帧', async () => {
    const frame1 = zstdCompressSync(Buffer.from('{"type":"turn/start","time":1000}\n', 'utf8'));
    const frame2 = zstdCompressSync(Buffer.from('{"type":"turn/end","time":2000}\n', 'utf8'));
    const multi = Buffer.concat([frame1, frame2]);

    // 1. 完整多帧直接由 libzstd 原生解码
    const fullText = await decompressZstdFrames(multi);
    expect(parseSessionEventLines(fullText).map((e) => e.type)).toEqual(['turn/start', 'turn/end']);

    // 2. 尾部拼接截断的第三帧，降级逐帧恢复完整的前两帧
    const truncatedFrame3 = zstdCompressSync(
      Buffer.from('{"type":"turn/start","time":3000,"data":{"turn":2}}\n', 'utf8'),
    ).subarray(0, 12);
    const recoveredText = await decompressZstdFrames(Buffer.concat([multi, truncatedFrame3]));
    expect(parseSessionEventLines(recoveredText).map((e) => e.type)).toEqual([
      'turn/start',
      'turn/end',
    ]);
  });

  it('backfillSessionFromDisk 按 cutoffTimeMs 截断并保守处理头部缺失 time 的事件，防双算', async () => {
    const dshHome = makeDshHome();
    const pricing = new PricingCatalog();
    const events = [
      // 头部缺失 time 的事件不应被误判为 0 < cutoffTimeMs
      {
        type: 'assistant/message',
        data: {
          message: { source: { model: 'deepseek-chat' } },
          usage: { inputTokens: 1_000_000, outputTokens: 0 },
        },
      },
      { type: 'turn/start', time: 1_000, data: { turn: 1 } },
      {
        type: 'assistant/message',
        time: 1_500,
        data: {
          message: { source: { model: 'deepseek-chat' } },
          usage: { inputTokens: 1_000_000, outputTokens: 0 },
        },
      },
      { type: 'turn/end', time: 2_000 },
      // 等于或晚于 cutoffTimeMs (3_000) 的实时事件应被排除
      { type: 'turn/start', time: 3_000, data: { turn: 2 } },
      {
        type: 'assistant/message',
        time: 3_500,
        data: {
          message: { source: { model: 'deepseek-chat' } },
          usage: { inputTokens: 1_000_000, outputTokens: 0 },
        },
      },
      { type: 'turn/end', time: 4_000 },
    ];
    writeZstdLog(
      dshHome,
      'ws-main',
      'sess-cutoff',
      zstdCompressSync(Buffer.from(jsonl(events), 'utf8')),
    );

    const backfill = await backfillSessionFromDisk('sess-cutoff', {
      pricing,
      dshHome,
      cutoffTimeMs: 3_000,
    });
    expect(backfill).toBeDefined();
    expect(backfill?.turns).toBe(1);
    // deepseek-chat input=¥2/M，仅计入 time=1500 的那 1 次调用
    expect(backfill?.cumulativeCostCny).toBeCloseTo(2, 6);
  });

  it('递归归集多层子代理费用、防止环路死循环，并通过 subagentLinks 承接重启后存量子代理 live 费用', async () => {
    const dshHome = makeDshHome();
    const pricing = new PricingCatalog();

    // root -> child -> grandchild -> root (故意制造环)
    writeZstdLog(
      dshHome,
      'ws-main',
      'sess-root',
      zstdCompressSync(
        Buffer.from(
          jsonl([
            { type: 'turn/start', time: 1_000, data: { turn: 1 } },
            {
              type: 'assistant/message',
              time: 1_200,
              data: {
                message: { source: { model: 'deepseek-chat' } },
                usage: { inputTokens: 1_000_000, outputTokens: 0 },
              },
            },
            { type: 'subagent/catalog', time: 1_300, data: { childId: 'sess-child' } },
            { type: 'turn/end', time: 1_500 },
          ]),
          'utf8',
        ),
      ),
    );
    writeZstdLog(
      dshHome,
      'ws-main',
      'sess-child',
      zstdCompressSync(
        Buffer.from(
          jsonl([
            { type: 'turn/start', time: 1_310, data: { turn: 1 } },
            {
              type: 'assistant/message',
              time: 1_350,
              data: {
                message: { source: { model: 'deepseek-chat' } },
                usage: { inputTokens: 0, outputTokens: 1_000_000 },
              },
            },
            {
              type: 'subagent/catalog',
              time: 1_360,
              data: { agents: [{ sessionId: 'sess-grand' }, { sessionId: 'sess-root' }] },
            },
            { type: 'turn/end', time: 1_400 },
          ]),
          'utf8',
        ),
      ),
    );
    writeZstdLog(
      dshHome,
      'ws-main',
      'sess-grand',
      zstdCompressSync(
        Buffer.from(
          jsonl([
            { type: 'turn/start', time: 1_370, data: { turn: 1 } },
            {
              type: 'assistant/message',
              time: 1_380,
              data: {
                message: { source: { model: 'unpriced-custom-model' } },
                usage: { inputTokens: 500, outputTokens: 500 },
              },
            },
            { type: 'turn/end', time: 1_390 },
          ]),
          'utf8',
        ),
      ),
    );

    const backfill = await backfillSessionFromDisk('sess-root', { pricing, dshHome });
    expect(backfill).toBeDefined();
    // root ¥2 + child ¥3 = ¥5，grandchild 未定价触发 hasUnpricedCumulative=true
    expect(backfill?.cumulativeCostCny).toBeCloseTo(5, 6);
    expect(backfill?.hasUnpricedCumulative).toBe(true);
    expect(backfill?.subagentLinks).toEqual([
      { childId: 'sess-child', parentId: 'sess-root' },
      { childId: 'sess-grand', parentId: 'sess-child' },
    ]);

    // 验证重启后 applyBackfill 恢复 childToParent 拓扑，存量 grandchild 产生新费用可实时滚存到 root
    const collector = new TurnMetricsCollector({ pricing });
    if (backfill !== undefined) {
      collector.applyBackfill('sess-root', backfill);
    }
    collector.recordEvent('sess-grand', {
      type: 'assistant/message',
      time: 5_000,
      data: {
        message: { source: { model: 'deepseek-chat' } },
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      },
    });
    expect(collector.persistedMetrics('sess-root')?.cumulativeCostCny).toBeCloseTo(7, 6);
  });
});
