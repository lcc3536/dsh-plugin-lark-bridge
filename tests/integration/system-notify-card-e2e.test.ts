// 端到端系统集成测试：串联 buildNotifyTool（Zod 校验 → sendNotification → buildCards → cardIndex → LarkCli）与 Web GUI / 可观测性衔接。
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CardIndexStore } from '../../src/card-index.ts';
import type { LarkCli } from '../../src/cli.ts';
import { parseNotifyArgs } from '../../src/client/notify-node.ts';
import { CARD_BYTE_LIMIT } from '../../src/notify-card.ts';
import { type LogEnvelope, ObservabilityLogger } from '../../src/observability.ts';
import { buildNotifyTool, type NotifyToolDeps } from '../../src/tools.ts';

interface SentCall {
  readonly argv: readonly string[];
  readonly input?: string;
  readonly cwd?: string;
}

describe('Card 2.0 极简正交构卡与发卡系统集成测试', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeHarness() {
    const dir = await mkdtemp(join(tmpdir(), 'lark-card2-e2e-'));
    dirs.push(dir);
    const cardIndex = new CardIndexStore(join(dir, 'card-index.json'));
    const logDir = join(dir, 'logs');
    const fixed = new Date(2026, 11, 13, 13, 30, 0);
    const obs = new ObservabilityLogger({
      logDir,
      now: () => fixed,
      isDispatchSession: (id) => id === 'sess_dispatch_e2e',
    });
    const calls: SentCall[] = [];
    let seq = 0;
    const cli = {
      json: vi.fn(async (argv: string[], options?: { input?: string; cwd?: string }) => {
        seq += 1;
        calls.push({
          argv,
          ...(options?.input === undefined ? {} : { input: options.input }),
          ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
        });
        return { message_id: `om_e2e_${seq}` };
      }),
    } as unknown as LarkCli;

    const deps: NotifyToolDeps = {
      getCli: () => cli,
      getOwner: () => 'ou_owner_e2e',
      isBridgeAgent: () => true,
      resolveTask: (id) => ({
        id,
        sessionId: `sess_${id}`,
        title: '重构验收 Worker',
        rootMessageId: 'om_root_e2e',
        archived: id === 'w_archived',
      }),
      resolveMetrics: () => ({
        primaryLine: 'gemini-4-neon · 12k/1.5k · 90% cache · ¥0.08 · 6.2s',
        workerLine: 'w_active · 第 2 轮 · 4 steps · ctx 22% · 累计 ¥0.16 · 待命',
        anomalies: ['⚡ 上下文已压缩'],
        detailsMarkdown: `- 改动明细：${'src/notify-card.ts '.repeat(1_500)}`,
      }),
      onCardSent: async (messageId, meta) => {
        await cardIndex.record(messageId, meta);
      },
    };

    const tool = buildNotifyTool(deps);
    const execCtx = {
      agent: {
        session: {
          id: 'sess_dispatch_e2e',
          header: { cwd: dir },
        },
      },
    } as unknown as Parameters<typeof tool.execute>[1];

    return { dir, logDir, cardIndex, obs, calls, tool, execCtx };
  }

  it('全要素正交卡片：端到端走通工具调用、超大遥测安全截断、CardIndex 写入、Web GUI 解析与可观测性记录', async () => {
    const { logDir, cardIndex, obs, calls, tool, execCtx } = await makeHarness();
    const args = {
      title: '完成 Card 2.0 重构',
      status: 'done',
      worker_id: 'w_active',
      text: '所有回复已统一为极简正交 Card 2.0，点击上方「正文」可整段收起。',
      sections: [
        { title: '改动清单', content: '- `src/notify-card.ts`\n- `src/tools.ts`' },
        { title: '验证结论', content: '73 个测试文件全绿', expanded: true },
      ],
    };

    const result = (await tool.execute(args, execCtx)) as { ok: boolean; messageId?: string };
    expect(result.ok).toBe(true);
    expect(result.messageId).toBe('om_e2e_1');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv).toEqual(
      expect.arrayContaining([
        'im',
        '+messages-reply',
        '--message-id',
        'om_root_e2e',
        '--reply-in-thread',
        '--msg-type',
        'interactive',
        '--content',
        '-',
      ]),
    );

    const rawCard = calls[0]!.input ?? '';
    expect(Buffer.byteLength(rawCard, 'utf8')).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
    const card = JSON.parse(rawCard) as {
      schema: string;
      config: { width_mode: string };
      header?: unknown;
      body: { padding: string; elements: Array<Record<string, unknown>> };
    };
    expect(card.schema).toBe('2.0');
    expect(card.config.width_mode).toBe('fill');
    expect(card.header).toBeUndefined();
    expect(card.body.padding).toBe('0px');
    expect(card.body.elements.some((el) => el['tag'] === 'hr')).toBe(false);
    // 顶层仅 1 个可折叠标题条面板，点击标题条直接收起正文 + 2 个抽屉 + 遥测详情（底部无额外橙色告警占幅）
    expect(card.body.elements).toHaveLength(1);
    const rootPanel = card.body.elements[0] as {
      tag?: string;
      expanded?: boolean;
      border?: unknown;
      header?: { background_color?: string; title?: { content?: string } };
      elements?: Array<{ columns?: Array<{ elements?: Array<Record<string, unknown>> }> }>;
    };
    expect(rootPanel.tag).toBe('collapsible_panel');
    expect(rootPanel.expanded).toBe(true);
    expect(rootPanel.border).toBeUndefined();
    expect(rootPanel.header?.background_color).toBe('green-50');
    expect(rootPanel.header?.title?.content).toContain('完成 Card 2.0 重构');
    expect(rootPanel.header?.title?.content).toContain("<text_tag color='green'>已完成</text_tag>");
    const innerElements = rootPanel.elements?.[0]?.columns?.[0]?.elements ?? [];
    expect(innerElements).toHaveLength(4);
    expect(innerElements[0]?.['tag']).toBe('markdown');
    const detailsPanel = innerElements[3] as { elements?: Array<{ content?: string }> };
    expect(detailsPanel.elements?.[0]?.content).toContain('…（更多详情请见 Web GUI）');

    // CardIndex 精准落盘
    const indexed = await cardIndex.lookup('om_e2e_1');
    expect(indexed?.summary).toBe('完成 Card 2.0 重构');
    expect(indexed?.taskId).toBe('w_active');

    // Web GUI 参数解析器与新字段完全衔接
    const guiArgs = parseNotifyArgs(JSON.stringify(args));
    expect(guiArgs.summary).toBe('完成 Card 2.0 重构');
    expect(guiArgs.taskId).toBe('w_active');
    expect(guiArgs.text).toContain('### 改动清单');

    // 可观测性同步记录新字段 title / worker_id / sectionsCount（tool/call + tool/result 合并落盘为 tool.exec）
    obs.recordSessionEvent('sess_dispatch_e2e', {
      type: 'tool/call',
      data: {
        callId: 'call_e2e_1',
        name: 'lark_notify',
        step: 1,
        turn: 1,
        arguments: JSON.stringify(args),
      },
    });
    obs.recordSessionEvent('sess_dispatch_e2e', {
      type: 'tool/result',
      data: {
        callId: 'call_e2e_1',
        name: 'lark_notify',
        result: JSON.stringify(result),
      },
    });
    const events = readFileSync(join(logDir, 'events-2026-12-13.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogEnvelope);
    const toolEndEvent = events.find((e) => e.event === 'tool.end');
    expect(toolEndEvent?.data?.['title']).toBe('完成 Card 2.0 重构');
    expect(toolEndEvent?.data?.['taskId']).toBe('w_active');
    expect(toolEndEvent?.data?.['sectionsCount']).toBe(2);
  });

  it('闭合边界：仅传 title + attachments 不丢标题；无 header 超长正文自动分卡附（1/N）并全量写入 CardIndex', async () => {
    const { dir, cardIndex, calls, tool, execCtx } = await makeHarness();
    const imgPath = join(dir, 'preview.png');
    await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    // 1) title + attachments：先发标题卡，再发图片附件
    const attachRes = (await tool.execute(
      { title: '最新渲染截图', attachments: [imgPath] },
      execCtx,
    )) as { ok: boolean; attachmentCount?: number; messageIds?: string[] };
    expect(attachRes.ok).toBe(true);
    expect(attachRes.attachmentCount).toBe(1);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.argv).toContain('--msg-type');
    expect(calls[1]!.argv).toContain('--image');

    // 2) 无 header 超 28KB 长正文自动拆成多张卡，全部附（1/N）序号且全部写入 CardIndex
    const startIdx = calls.length;
    const hugeRes = (await tool.execute({ text: '长'.repeat(12_000) }, execCtx)) as {
      ok: boolean;
    };
    expect(hugeRes.ok).toBe(true);
    const splitCalls = calls.slice(startIdx);
    expect(splitCalls.length).toBeGreaterThan(1);
    for (const [idx, call] of splitCalls.entries()) {
      expect(Buffer.byteLength(call.input ?? '', 'utf8')).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
      const card = JSON.parse(call.input ?? '{}') as {
        header?: unknown;
        config: { summary: { content: string } };
      };
      expect(card.header).toBeUndefined();
      expect(card.config.summary.content).toContain(`（${idx + 1}/${splitCalls.length}）`);
    }
    const lastIndexed = await cardIndex.lookup(`om_e2e_${calls.length}`);
    expect(lastIndexed?.summary).toContain('长');
  });
});
