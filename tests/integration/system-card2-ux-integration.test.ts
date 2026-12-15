// 端到端系统集成测试（经由真实 apply(ctx) + 真实磁盘 state.json / TaskNoteStore + 模拟进程重启）：
// 1. Dispatch 与 Worker 的 reasoningEffort / turns / cumulativeCostCny 跨重启持久化与回填（零竞态、不串账）；
// 2. Dispatch 与 Worker 底部双行遥测 100% 同构、含 Web GUI 链接、彻底无底部压缩告警占幅；
// 3. 派单回执卡默认收起（中性灰底 + effort 元数据）；
// 4. 方案 A 可折叠标题条、无头短/长卡分流与多页无标题 status 卡 config.summary 去重。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EventBridge } from '../../src/bridge.ts';
import { LarkCli } from '../../src/cli.ts';
import { statePath } from '../../src/config.ts';
import { NOTIFY_TOOL_NAME } from '../../src/constants.ts';
import { apply } from '../../src/index.ts';
import { NotesStore, readTaskState } from '../../src/lark-super-agent/notes.ts';
import { buildCards } from '../../src/notify-card.ts';
import { StateStore } from '../../src/state.ts';
import { makeCtx, volatile } from '../helpers/index.ts';

interface CapturedCard {
  readonly argv: readonly string[];
  readonly card: Record<string, unknown>;
}

/** 轮询等待异步磁盘落盘条件满足。 */
async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(predicate()).toBe(true);
}

describe('Card 2.0 UX 与跨重启遥测端到端集成测试', () => {
  let prevHome: string | undefined;
  let prevWebUrl: string | undefined;
  let tempRoot: string;

  beforeEach(() => {
    prevHome = process.env['DSH_HOME'];
    prevWebUrl = process.env['DSH_WEB_URL'];
    tempRoot = mkdtempSync(path.join(tmpdir(), 'lark-card2-ux-int-'));
    process.env['DSH_HOME'] = path.join(tempRoot, 'dsh-home');
    process.env['DSH_WEB_URL'] = 'http://127.0.0.1:28888';
    vi.spyOn(EventBridge.prototype, 'sync').mockImplementation(() => undefined);
    vi.spyOn(LarkCli.prototype, 'run').mockResolvedValue({ stdout: '1.0.0', stderr: '', code: 0 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevHome === undefined) delete process.env['DSH_HOME'];
    else process.env['DSH_HOME'] = prevHome;
    if (prevWebUrl === undefined) delete process.env['DSH_WEB_URL'];
    else process.env['DSH_WEB_URL'] = prevWebUrl;
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Windows 临时目录可能仍被异步日志/git 子进程短暂占用，忽略清理抖动。
    }
  });

  it('串联 apply(ctx) × 2 次重启：Dispatch/Worker 遥测与 effort 跨重启持久化、派单默认收起、双行同构且零底部告警占幅', async () => {
    const workspaceRoot = path.join(tempRoot, 'workspace');
    const dispatchSessionId = 'sess-dispatch-int';
    const workerSessionId = 'sess-worker-int';
    const workerId = 'worker-20261213220000-ab12';

    // 预置初始 state.json 与 Worker 台账
    const bootstrapStore = new StateStore(statePath());
    await bootstrapStore.patch({
      sessionId: dispatchSessionId,
      workspaceRoot,
      title: '调度主会话',
    });

    const noteStore = new NotesStore(workspaceRoot, { taskId: () => workerId });
    await noteStore.createTask({
      title: '登录重构',
      sessionId: workerSessionId,
      workspaceId: 'custom',
      cwd: workspaceRoot,
      rootMessageId: 'om_worker_root_1',
      message: {
        messageId: 'om_worker_root_1',
        text: '重构登录鉴权',
      },
    });

    const sentCards: CapturedCard[] = [];
    let msgSeq = 0;
    vi.spyOn(LarkCli.prototype, 'json').mockImplementation(async (argv, options) => {
      if (argv[0] === 'auth') {
        return {
          appId: 'cli_int',
          identities: {
            bot: { status: 'ready' },
            user: { status: 'ready', openId: 'ou_owner_int', userName: '测试用户' },
          },
        };
      }
      if (typeof options?.input === 'string' && argv.includes('interactive')) {
        msgSeq += 1;
        sentCards.push({
          argv,
          card: JSON.parse(options.input) as Record<string, unknown>,
        });
        return { message_id: `om_sent_${msgSeq}` };
      }
      return { ok: true };
    });

    const superAgentService = {
      managedTask: async (sid: string) => {
        const { tasks } = await readTaskState(workspaceRoot);
        return tasks.find((t) => t.sessionId === sid);
      },
      updateTask: async (input: Parameters<NotesStore['updateTask']>[0]) =>
        noteStore.updateTask(input),
      taskLogContext: async () => readTaskState(workspaceRoot),
    };

    // ==================== 实例 1：运行第 1 轮并落盘到 state.json 与台账 ====================
    const ctx1 = makeCtx({
      services: {
        larkSuperAgent: superAgentService,
        webServer: { url: 'http://127.0.0.1:28888', register: () => () => undefined },
      },
    });
    apply(ctx1 as never, { workspaceRoot: volatile(workspaceRoot) });

    const emitSessionEvent = (
      targetCtx: ReturnType<typeof makeCtx>,
      sessionId: string,
      event: Record<string, unknown>,
    ): void => {
      targetCtx._emit('session/event', { id: sessionId }, event);
    };

    // Dispatch 第 1 轮（含 reasoningEffort: high + 上下文压缩）
    emitSessionEvent(ctx1, dispatchSessionId, {
      type: 'request/context',
      time: 1_000,
      data: { contextWindow: 200_000 },
    });
    emitSessionEvent(ctx1, dispatchSessionId, {
      type: 'request/header',
      time: 1_000,
      data: { header: { config: { model: 'gemini-4-neon', reasoningEffort: 'high' } } },
    });
    emitSessionEvent(ctx1, dispatchSessionId, {
      type: 'turn/start',
      time: 1_000,
      data: { turn: 1 },
    });
    emitSessionEvent(ctx1, dispatchSessionId, { type: 'step/start', time: 1_000 });
    emitSessionEvent(ctx1, dispatchSessionId, {
      type: 'assistant/message',
      time: 3_000,
      data: {
        message: { source: { model: 'gemini-4-neon' } },
        usage: {
          inputTokens: 10_000,
          cacheReadTokens: 30_000,
          cacheWriteTokens: 0,
          outputTokens: 2_000,
        },
      },
    });
    emitSessionEvent(ctx1, dispatchSessionId, { type: 'compaction/end', time: 3_100 });
    emitSessionEvent(ctx1, dispatchSessionId, {
      type: 'turn/end',
      time: 3_500,
      data: { reason: { kind: 'completed' } },
    });

    // Worker 第 1 轮（含 reasoningEffort: medium）
    emitSessionEvent(ctx1, workerSessionId, {
      type: 'request/context',
      time: 4_000,
      data: { contextWindow: 200_000 },
    });
    emitSessionEvent(ctx1, workerSessionId, {
      type: 'request/header',
      time: 4_000,
      data: { header: { config: { model: 'claude-sonnet-5.5', reasoningEffort: 'medium' } } },
    });
    emitSessionEvent(ctx1, workerSessionId, {
      type: 'turn/start',
      time: 4_000,
      data: { turn: 1 },
    });
    emitSessionEvent(ctx1, workerSessionId, { type: 'step/start', time: 4_000 });
    emitSessionEvent(ctx1, workerSessionId, {
      type: 'assistant/message',
      time: 6_000,
      data: {
        message: { source: { model: 'claude-sonnet-5.5' } },
        usage: {
          inputTokens: 5_000,
          cacheReadTokens: 20_000,
          cacheWriteTokens: 0,
          outputTokens: 1_000,
        },
      },
    });
    emitSessionEvent(ctx1, workerSessionId, {
      type: 'turn/end',
      time: 6_500,
      data: { reason: { kind: 'completed' } },
    });

    // 等待异步持久化完成并校验真实磁盘文件
    await waitFor(() => {
      const raw = JSON.parse(readFileSync(statePath(), 'utf8')) as {
        dispatchMetrics?: { turns?: number; lastReasoningEffort?: string };
      };
      return (
        raw.dispatchMetrics?.turns === 1 && raw.dispatchMetrics?.lastReasoningEffort === 'high'
      );
    });
    const diskStateAfterRun1 = JSON.parse(readFileSync(statePath(), 'utf8')) as {
      dispatchMetrics: {
        turns: number;
        cumulativeCostCny: number;
        lastModel: string;
        lastReasoningEffort: string;
      };
    };
    expect(diskStateAfterRun1.dispatchMetrics.lastModel).toBe('gemini-4-neon');
    expect(diskStateAfterRun1.dispatchMetrics.lastReasoningEffort).toBe('high');
    expect(diskStateAfterRun1.dispatchMetrics.cumulativeCostCny).toBeGreaterThan(0);

    await waitFor(() => {
      const ledgerPath = path.join(workspaceRoot, 'message-task-status.json');
      try {
        return readFileSync(ledgerPath, 'utf8').includes('"lastReasoningEffort": "medium"');
      } catch {
        return false;
      }
    });
    const { tasks: tasksAfterRun1 } = await readTaskState(workspaceRoot);
    const persistedWorker = tasksAfterRun1.find((t) => t.id === workerId);
    expect(persistedWorker?.turns).toBe(1);
    expect(persistedWorker?.lastModel).toBe('claude-sonnet-5.5');
    expect(persistedWorker?.lastReasoningEffort).toBe('medium');

    ctx1._dispose();

    // ==================== 实例 2：模拟进程重启（全新内存 collector + 全新 StateStore） ====================
    const ctx2 = makeCtx({
      services: {
        larkSuperAgent: superAgentService,
        webServer: { url: 'http://127.0.0.1:28888', register: () => () => undefined },
      },
    });
    apply(ctx2 as never, { workspaceRoot: volatile(workspaceRoot) });

    // 等待 auth check 与启动 state.json hydration 完成
    await new Promise((resolve) => setTimeout(resolve, 60));

    // 1) 重启后 Dispatch 跑第 2 轮（刻意不发 request/header，验证从 state.json 恢复 model/effort/累计花费）
    emitSessionEvent(ctx2, dispatchSessionId, { type: 'turn/start', time: 10_000 });
    emitSessionEvent(ctx2, dispatchSessionId, { type: 'step/start', time: 10_000 });
    emitSessionEvent(ctx2, dispatchSessionId, {
      type: 'assistant/message',
      time: 12_000,
      data: {
        usage: {
          inputTokens: 4_000,
          cacheReadTokens: 16_000,
          cacheWriteTokens: 0,
          outputTokens: 800,
        },
      },
    });
    emitSessionEvent(ctx2, dispatchSessionId, { type: 'compaction/end', time: 12_100 });

    const notifyTool = ctx2._registeredTools.find((t) => t.name === NOTIFY_TOOL_NAME) as
      | { execute: (args: unknown, execCtx: unknown) => Promise<unknown> }
      | undefined;
    expect(notifyTool).toBeDefined();
    const dispatchExecCtx = {
      agent: { session: { id: dispatchSessionId, header: { cwd: workspaceRoot } } },
    };

    // 发送一条无 title/status 的短纯文本回复 → 方案 A 应轻盈裸出、双行同构且无底部压缩告警占幅
    await notifyTool!.execute({ text: '收到，已开始处理。' }, dispatchExecCtx);
    expect(sentCards).toHaveLength(1);
    const dispatchCard = sentCards[0]!.card as {
      header?: unknown;
      config: { width_mode: string };
      body: { padding: string; elements: Array<Record<string, unknown>> };
    };
    expect(dispatchCard.header).toBeUndefined();
    expect(dispatchCard.config.width_mode).toBe('fill');
    expect(dispatchCard.body.padding).toBe('10px 12px 10px 12px');
    expect(dispatchCard.body.elements[0]).toEqual({
      tag: 'markdown',
      content: '收到，已开始处理。',
    });
    // 彻底移除底部橙色压缩告警占幅
    expect(JSON.stringify(dispatchCard.body.elements)).not.toContain('本轮已触发上下文压缩');
    const dispatchFooter = dispatchCard.body.elements[1] as {
      tag: string;
      header: { title: { content: string } };
      elements: Array<{ content: string }>;
    };
    expect(dispatchFooter.tag).toBe('collapsible_panel');
    expect(dispatchFooter.header.title.content).toContain('gemini-4-neon(high)');
    expect(dispatchFooter.header.title.content).toContain('dispatch · 第 2 轮 · 1 step · 累计 ¥');
    expect(dispatchFooter.elements[0]?.content).toContain(
      `[Web GUI](http://127.0.0.1:28888/?session=${dispatchSessionId})`,
    );
    expect(dispatchFooter.elements[0]?.content).toContain('compact ×1 (this turn)');
    expect(dispatchFooter.elements[0]?.content).not.toContain('模型与推理');
    expect(dispatchFooter.elements[0]?.content).not.toContain('工作区与会话');

    // 2) 重启后 Dispatch 向已持久化 Worker 执行 worker_send → 触发默认收起的派单回执卡
    // 先通过 turn/start 触发 Worker hydration（与真实发卡/事件路径一致）
    emitSessionEvent(ctx2, workerSessionId, { type: 'turn/start', time: 13_000 });
    await new Promise((resolve) => setTimeout(resolve, 40));

    ctx2._emit(
      'tools/post-execute',
      {
        name: 'worker_send',
        arguments: { worker_id: workerId, text: '补充端到端测试并检查边界' },
        agent: { session: { id: dispatchSessionId } },
      },
      {
        isError: false,
        value: {
          workerId,
          sessionId: workerSessionId,
          title: '登录重构',
          workspaceId: 'custom',
        },
      },
      () => undefined,
    );

    await waitFor(() => sentCards.length >= 2);
    const receiptCard = sentCards[1]!.card as {
      header?: unknown;
      body: {
        padding: string;
        elements: Array<{
          tag: string;
          expanded: boolean;
          header: { background_color: string; title: { content: string } };
          elements: Array<{
            columns: Array<{
              elements: Array<{
                tag?: string;
                content?: string;
                header?: { title?: { content?: string } };
              }>;
            }>;
          }>;
        }>;
      };
    };
    expect(receiptCard.header).toBeUndefined();
    expect(receiptCard.body.padding).toBe('0px');
    const receiptPanel = receiptCard.body.elements[0]!;
    expect(receiptPanel.tag).toBe('collapsible_panel');
    expect(receiptPanel.expanded).toBe(false);
    expect(receiptPanel.header.background_color).toBe('grey-100');
    expect(receiptPanel.header.title.content).toContain('已转交 · 登录重构');
    const receiptInner = receiptPanel.elements[0]?.columns[0]?.elements ?? [];
    expect(receiptInner[0]?.content).toBe('补充端到端测试并检查边界');
    // 场景 4（派单回执）复用唯一双行尾部渲染分支，且归属发起派单的 Dispatch 会话
    expect(receiptInner[1]?.tag).toBe('collapsible_panel');
    const receiptFooterTitle = receiptInner[1]?.header?.title?.content ?? '';
    expect(receiptFooterTitle).toContain('gemini-4-neon(high)');
    expect(receiptFooterTitle).toContain('dispatch · 第 2 轮');

    // 3) 场景 1（Worker 上报转达，显式 from_worker: true）→ 语义绿底贴边标题条 + 归属 Worker 的双行脚注
    await notifyTool!.execute(
      {
        title: '登录重构完成',
        status: 'done',
        worker_id: workerId,
        from_worker: true,
        text: '全部重构与回归验证通过。',
      },
      dispatchExecCtx,
    );
    expect(sentCards).toHaveLength(3);
    const workerCard = sentCards[2]!.card as {
      header?: unknown;
      body: {
        padding: string;
        elements: Array<{
          tag: string;
          expanded: boolean;
          header: { background_color: string; title: { content: string } };
          elements: Array<{
            columns: Array<{
              elements: Array<{ header?: { title?: { content?: string } }; content?: string }>;
            }>;
          }>;
        }>;
      };
    };
    expect(workerCard.header).toBeUndefined();
    expect(workerCard.body.padding).toBe('0px');
    const workerPanel = workerCard.body.elements[0]!;
    expect(workerPanel.expanded).toBe(true);
    expect(workerPanel.header.background_color).toBe('green-50');
    expect(workerPanel.header.title.content).toBe(
      "**登录重构完成** <text_tag color='green'>已完成</text_tag>",
    );
    const workerInner = workerPanel.elements[0]?.columns[0]?.elements ?? [];
    const workerFooterTitle = workerInner[1]?.header?.title?.content ?? '';
    expect(workerFooterTitle).toContain('claude-sonnet-5.5(medium)');
    expect(workerFooterTitle).toContain(`${workerId} · 第 2 轮`);
    expect(workerFooterTitle).toContain('累计 ¥');

    // 4) 场景 2（Topic 内 Dispatch 直回：带 worker_id 路由但非 Worker 上报）→ 仍投递到该 Topic，但遥测归属 Dispatch！
    await notifyTool!.execute(
      {
        worker_id: workerId,
        text: '已收到你的补充问题，我先直接说明排查结论。',
      },
      dispatchExecCtx,
    );
    expect(sentCards).toHaveLength(4);
    const topicDirectCard = sentCards[3]!.card as {
      body: {
        elements: Array<{ header?: { title?: { content?: string } }; content?: string }>;
      };
    };
    const topicDirectFooter = topicDirectCard.body.elements[1]?.header?.title?.content ?? '';
    expect(topicDirectFooter).toContain('gemini-4-neon(high)');
    expect(topicDirectFooter).toContain('dispatch · 第 2 轮');

    ctx2._dispose();
  });

  it('StateStore 切换新会话自动清空旧 dispatchMetrics、清洗损坏字段，且多页仅 status 卡片预览不重复状态名', async () => {
    const file = path.join(tempRoot, 'state-edge.json');
    writeFileSync(
      file,
      JSON.stringify({
        sessionId: 'sess-old',
        workspaceRoot: null,
        title: '旧会话',
        seen: {},
        dispatchMetrics: {
          turns: 12,
          cumulativeCostCny: 3.5,
          lastModel: 'gemini-4-neon',
          lastReasoningEffort: 'high',
        },
        updatedAt: '2026-12-13T10:00:00.000Z',
      }),
      'utf8',
    );

    const store = new StateStore(file);
    const loaded = await store.load();
    expect(loaded.dispatchMetrics).toEqual({
      turns: 12,
      cumulativeCostCny: 3.5,
      lastModel: 'gemini-4-neon',
      lastReasoningEffort: 'high',
    });

    // 切换新 sessionId 时必须清空旧 dispatchMetrics，避免旧账单串到新会话
    const switched = await store.patch({ sessionId: 'sess-new', title: '新会话' });
    expect(switched.sessionId).toBe('sess-new');
    expect(switched.dispatchMetrics).toBeUndefined();

    // 损坏的 dispatchMetrics 字段在加载时安全清洗
    const corruptFile = path.join(tempRoot, 'state-corrupt.json');
    writeFileSync(
      corruptFile,
      JSON.stringify({
        sessionId: 'sess-c',
        workspaceRoot: null,
        title: null,
        seen: {},
        dispatchMetrics: {
          turns: -5,
          cumulativeCostCny: Number.NaN,
          lastModel: '   ',
          lastReasoningEffort: 'medium',
        },
        updatedAt: '2026-12-13T10:00:00.000Z',
      }),
      'utf8',
    );
    const corruptStore = new StateStore(corruptFile);
    const cleaned = await corruptStore.load();
    expect(cleaned.dispatchMetrics).toEqual({ lastReasoningEffort: 'medium' });

    // 多页仅 status 无 title 卡片：config.summary 不出现 "[已完成] 已完成（1/2）" 重复前缀
    const longBody = `核心变更摘要\n\n${'正文细节段落内容。'.repeat(2_000)}`;
    const cards = buildCards({ status: 'done', text: longBody }) as Array<{
      config: { summary: { content: string } };
    }>;
    expect(cards.length).toBeGreaterThan(1);
    expect(cards[0]?.config.summary.content).toMatch(/^\[已完成\] 核心变更摘要/);
    expect(cards[0]?.config.summary.content).not.toContain('[已完成] 已完成');
    expect(cards[0]?.config.summary.content).toContain(`（1/${cards.length}）`);
  });
});
