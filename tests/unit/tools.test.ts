// lark_notify 工具测试：100% Card 2.0、4 个正交字段、附件发送、Thread 路由、cardIndex 全量写入与权限隔离。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LarkCli } from '../../src/cli.ts';
import { BridgeError } from '../../src/errors.ts';
import { extractReportWorkerIds } from '../../src/index.ts';
import { CARD_BYTE_LIMIT } from '../../src/notify-card.ts';
import type { ResolvedTask } from '../../src/notify-tasks.ts';
import { buildNotifyTool, type NotifyDeps, sendNotification } from '../../src/tools.ts';
import type { Agent, ToolRunContext } from '../../src/types.ts';

interface CliCall {
  argv: string[];
  input?: string;
  cwd?: string;
}

/** 构造模拟 CLI 与发送调用记录。 */
function fakeCli(
  responses: Array<unknown | Error> = [{ message_id: 'om_1' }, { message_id: 'om_2' }],
) {
  const calls: CliCall[] = [];
  let cursor = 0;
  const cli = {
    json: vi.fn(async (argv: string[], options?: { input?: string; cwd?: string }) => {
      calls.push({
        argv,
        ...(options?.input === undefined ? {} : { input: options.input }),
        ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
      });
      const next = responses[Math.min(cursor, responses.length - 1)];
      cursor += 1;
      if (next instanceof Error) throw next;
      return next;
    }),
  } as unknown as LarkCli;
  return { cli, calls };
}

/** 便捷发送辅助函数。 */
function send(
  args: unknown,
  owner: string | null = 'ou_1',
  responses?: Array<unknown | Error>,
  extraDeps?: Partial<NotifyDeps>,
  workspace?: string,
) {
  const { cli, calls } = fakeCli(responses);
  const result = sendNotification(
    { getCli: () => cli, getOwner: () => (owner === null ? undefined : owner), ...extraDeps },
    args,
    workspace,
  );
  return { result, calls, cli };
}

/** 解析调用 stdin 中的 Card 2.0 对象。 */
function parseCard(call: CliCall | undefined): Record<string, unknown> {
  return JSON.parse(call?.input ?? '{}') as Record<string, unknown>;
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lark-tools-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('sendNotification', () => {
  it('100% 以 Card 2.0 发送给已绑定用户，通过 stdin 透传 Unicode、换行与 shell 元字符', async () => {
    const body = '第一行\n第二行 `echo $HOME` & | > "引号" 🚀';
    const { result, calls } = send({ text: body }, 'ou_owner', [{ message_id: 'om_first' }]);
    await expect(result).resolves.toEqual({ ok: true, messageId: 'om_first' });
    expect(calls).toHaveLength(1);
    const argv = calls[0]!.argv;
    expect(argv.slice(0, 10)).toEqual([
      'im',
      '+messages-send',
      '--as',
      'bot',
      '--user-id',
      'ou_owner',
      '--msg-type',
      'interactive',
      '--content',
      '-',
    ]);
    expect(argv[10]).toBe('--idempotency-key');
    const card = parseCard(calls[0]);
    expect(card['schema']).toBe('2.0');
    expect(card['header']).toBeUndefined();
    expect(
      (card['body'] as { elements: Array<{ tag: string; content: string }> }).elements[0],
    ).toEqual({ tag: 'markdown', content: body });
  });

  it('4 个正交字段任意组合：title / status / text / sections 均按独立语义渲染，并兼容旧 summary', async () => {
    // 1. 仅 title + text（中性灰底可折叠标题条，无胶囊）
    const onlyTitle = send({ title: '结构化小结', text: '正文直接展开' });
    await expect(onlyTitle.result).resolves.toEqual({ ok: true, messageId: 'om_1' });
    const card1 = parseCard(onlyTitle.calls[0]);
    expect(card1['header']).toBeUndefined();
    const panel1 = (card1['body'] as { elements: Array<Record<string, unknown>> }).elements[0] as {
      header: { background_color: string; title: { content: string } };
    };
    expect(panel1.header.background_color).toBe('grey-100');
    expect(panel1.header.title.content).toBe('**结构化小结**');

    // 2. 仅 status + text（语义变色标题条，无重复胶囊）
    const onlyStatus = send({ status: 'question', text: '请拍板 A 还是 B？' });
    await expect(onlyStatus.result).resolves.toEqual({ ok: true, messageId: 'om_1' });
    const card2 = parseCard(onlyStatus.calls[0]);
    expect(card2['header']).toBeUndefined();
    const panel2 = (card2['body'] as { elements: Array<Record<string, unknown>> }).elements[0] as {
      header: { background_color: string; title: { content: string } };
    };
    expect(panel2.header.background_color).toBe('orange-50');
    expect(panel2.header.title.content).toBe('**待确认**');

    // 3. title + status + text + sections（语义变色标题条 + 内联单胶囊 + 直出正文 + 平铺无框抽屉）
    const full = send({
      title: '完成登录重构',
      status: 'done',
      text: '已修复鉴权竞态并通过全部单测。',
      sections: [
        { title: '改动文件', content: '- `src/auth.ts`' },
        { title: '测试输出', content: '100% pass', expanded: true },
      ],
    });
    await expect(full.result).resolves.toEqual({ ok: true, messageId: 'om_1' });
    const card3 = parseCard(full.calls[0]);
    expect(card3['header']).toBeUndefined();
    const rootElements3 = (card3['body'] as { elements: Array<Record<string, unknown>> }).elements;
    expect(rootElements3).toHaveLength(1);
    const panel3 = rootElements3[0] as {
      tag: string;
      expanded: boolean;
      header: { background_color: string; title: { content: string } };
      elements: Array<{ columns: Array<{ elements: Array<Record<string, unknown>> }> }>;
    };
    expect(panel3.tag).toBe('collapsible_panel');
    expect(panel3.expanded).toBe(true);
    expect(panel3.header.background_color).toBe('green-50');
    expect(panel3.header.title.content).toContain("<text_tag color='green'>已完成</text_tag>");
    const elements3 = panel3.elements[0]?.columns[0]?.elements ?? [];
    expect(elements3).toHaveLength(3);
    expect(elements3[0]).toEqual({ tag: 'markdown', content: '已修复鉴权竞态并通过全部单测。' });
    expect(elements3[1]?.['tag']).toBe('collapsible_panel');
    expect(elements3[1]?.['expanded']).toBe(false);
    expect(elements3[1]?.['border']).toBeUndefined();
    expect(elements3[2]?.['expanded']).toBe(true);

    // 4. 仅 sections 不传 text 也可发送，并兼容旧 summary 字段
    const sectionsOnly = send({
      summary: '兼容旧标题',
      sections: [{ title: '详情', content: '详细日志' }],
    });
    await expect(sectionsOnly.result).resolves.toEqual({ ok: true, messageId: 'om_1' });
    const card4 = parseCard(sectionsOnly.calls[0]);
    const panel4 = (card4['body'] as { elements: Array<Record<string, unknown>> }).elements[0] as {
      header: { title: { content: string } };
    };
    expect(panel4.header.title.content).toBe('**兼容旧标题**');
  });

  it('校验非法参数：空调用、非法 text/title/summary/status/sections/reply_to/reply_in_thread 均拒发', async () => {
    await expect(send(null).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-args' },
    });
    await expect(send([]).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-args' },
    });
    await expect(send({}).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-args' },
    });
    await expect(send({ text: '   ' }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-args' },
    });
    await expect(send({ text: 123 }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-text' },
    });
    await expect(send({ text: 'ok', title: '  ' }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-title' },
    });
    await expect(send({ text: 'ok', summary: '  ' }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-summary' },
    });
    await expect(send({ text: 'ok', status: 'info' }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-status' },
    });
    await expect(send({ text: 'ok', status: 'unknown' }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-status' },
    });
    await expect(send({ sections: 'not-array' }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-sections' },
    });
    await expect(send({ sections: [null] }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-sections' },
    });
    await expect(send({ sections: [{ title: ' ', content: 'x' }] }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-sections' },
    });
    await expect(send({ sections: [{ title: 't', content: 1 }] }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-sections' },
    });
    await expect(
      send({ sections: [{ title: 't', content: 'c', expanded: 'yes' }] }).result,
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-sections' },
    });
    await expect(send({ text: 'ok', reply_to: '' }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-reply-to' },
    });
    await expect(send({ text: 'ok', reply_in_thread: 'yes' }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-reply-in-thread' },
    });
  });

  it('用户未知时不发送；发送/回复失败返回对应错误码', async () => {
    const missing = send({ text: 'hi' }, null);
    await expect(missing.result).resolves.toMatchObject({
      ok: false,
      error: { code: 'owner-missing' },
    });
    expect(missing.calls).toHaveLength(0);

    const failed = send({ text: 'hi' }, 'ou_1', [new Error('network down')]);
    await expect(failed.result).resolves.toMatchObject({
      ok: false,
      error: { code: 'send-failed', message: 'network down' },
    });

    const replyFailed = send({ text: 'hi', reply_to: 'om_root' }, 'ou_1', [
      new Error('reply boom'),
    ]);
    await expect(replyFailed.result).resolves.toMatchObject({
      ok: false,
      error: { code: 'reply-failed', message: 'reply boom' },
    });
  });

  it('带 reply_to 与 reply_in_thread 时使用回复接口，并支持超长内容拆卡与部分失败上报', async () => {
    const replied = send({ text: '收到', reply_to: 'om_user', reply_in_thread: true });
    await expect(replied.result).resolves.toEqual({ ok: true, messageId: 'om_1' });
    expect(replied.calls[0]?.argv).toContain('+messages-reply');
    expect(replied.calls[0]?.argv).toContain('om_user');
    expect(replied.calls[0]?.argv).toContain('--reply-in-thread');

    const longBody = Array.from({ length: 40 }, (_, i) => `段落 ${i}：${'内容'.repeat(250)}`).join(
      '\n\n',
    );
    const paged = send({ title: '长文', text: longBody }, 'ou_1', [
      { message_id: 'om_p1' },
      new Error('second card failed'),
    ]);
    await expect(paged.result).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'send-failed',
        sentCount: 1,
        firstMessageId: 'om_p1',
      },
    });
    expect(Buffer.byteLength(paged.calls[0]?.input ?? '', 'utf8')).toBeLessThanOrEqual(
      CARD_BYTE_LIMIT,
    );
  });

  it('全量卡片均写入 onCardSent 本地索引（含无顶栏短卡片），且索引异常不影响发送', async () => {
    const onCardSent = vi
      .fn()
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValue(undefined);

    const shortCard = send({ text: '好的，马上处理' }, 'ou_1', [{ message_id: 'om_short' }], {
      onCardSent,
    });
    await expect(shortCard.result).resolves.toEqual({ ok: true, messageId: 'om_short' });
    expect(onCardSent).toHaveBeenCalledWith('om_short', { summary: '好的，马上处理' });

    const titledCard = send(
      { title: '登录重构完成', text: '正文', worker_id: 'w-1' },
      'ou_1',
      [{ message_id: 'om_titled' }],
      {
        resolveTask: async () => ({ id: 'w-1', title: '登录重构', sessionId: 'sess-1' }),
        onCardSent,
      },
    );
    await expect(titledCard.result).resolves.toEqual({
      ok: true,
      messageId: 'om_titled',
      taskSessionId: 'sess-1',
      taskTitle: '登录重构',
    });
    expect(onCardSent).toHaveBeenCalledWith('om_titled', {
      summary: '登录重构完成',
      taskId: 'w-1',
      taskTitle: '登录重构',
    });
  });

  it('归档 Worker 独占灰色终态与单胶囊，根消息撤回时触发 onRootMessageGone', async () => {
    const archivedTask: ResolvedTask = {
      id: 'w-old',
      title: '历史重构',
      sessionId: 'sess-old',
      rootMessageId: 'om_root_old',
      archived: true,
    };
    const archivedRes = send(
      { title: '回顾', text: '归档内容', status: 'done', worker_id: 'w-old' },
      'ou_1',
      [{ message_id: 'om_arch' }],
      { resolveTask: async () => archivedTask },
    );
    await expect(archivedRes.result).resolves.toEqual({
      ok: true,
      messageId: 'om_arch',
      taskSessionId: 'sess-old',
      taskTitle: '历史重构',
    });
    const archivedCard = parseCard(archivedRes.calls[0]);
    expect(archivedCard['header']).toBeUndefined();
    const archivedPanel = (archivedCard['body'] as { elements: Array<Record<string, unknown>> })
      .elements[0] as { header: { background_color: string; title: { content: string } } };
    expect(archivedPanel.header.background_color).toBe('grey-100');
    expect(archivedPanel.header.title.content).toContain(
      "<text_tag color='neutral'>已结束</text_tag>",
    );
    expect(archivedRes.calls[0]?.argv).toContain('--reply-in-thread');

    const onRootMessageGone = vi.fn();
    const goneRes = send(
      { text: '进展', worker_id: 'w-active' },
      'ou_1',
      [new Error('230011 message has been deleted')],
      {
        resolveTask: async () => ({
          id: 'w-active',
          title: '活跃任务',
          sessionId: 'sess-a',
          rootMessageId: 'om_gone',
        }),
        onRootMessageGone,
      },
    );
    await expect(goneRes.result).resolves.toMatchObject({
      ok: false,
      error: { code: 'root-message-gone' },
    });
    expect(onRootMessageGone).toHaveBeenCalledWith(
      'w-active',
      'sess-a',
      '230011 message has been deleted',
    );
  });

  it('worker_id 与旧 task_id 校验与解析错误处理', async () => {
    await expect(send({ text: 'ok', worker_id: '' }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-worker-id' },
    });
    await expect(send({ text: 'ok', task_id: '' }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-task-id' },
    });
    await expect(send({ text: 'ok', worker_id: 'w-1' }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'task-ledger-unavailable' },
    });
    await expect(
      send({ text: 'ok', task_id: 'w-1' }, 'ou_1', undefined, {
        resolveTask: async () => {
          throw new BridgeError('task-not-found', '找不到任务');
        },
      }).result,
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'task-not-found' },
    });
  });

  it('支持本地图片与文件附件：先发卡片再按序发附件，支持纯附件发送与错误拦截', async () => {
    const dir = makeTempDir();
    const imgPath = join(dir, 'shot.png');
    const docPath = join(dir, 'report.txt');
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(docPath, 'hello report');

    const onCardSent = vi.fn();
    const withBody = send(
      { text: '请查收附件', attachments: ['shot.png', 'report.txt'], worker_id: 'w-1' },
      'ou_1',
      [{ message_id: 'om_card' }, { message_id: 'om_img' }, { message_id: 'om_doc' }],
      {
        resolveTask: async () => ({ id: 'w-1', title: '报告', sessionId: 's-1' }),
        onCardSent,
      },
      dir,
    );
    await expect(withBody.result).resolves.toEqual({
      ok: true,
      messageId: 'om_card',
      messageIds: ['om_card', 'om_img', 'om_doc'],
      attachmentCount: 2,
      taskSessionId: 's-1',
      taskTitle: '报告',
    });
    expect(withBody.calls[0]?.argv).toContain('interactive');
    expect(withBody.calls[1]?.argv).toContain('--image');
    expect(withBody.calls[1]?.argv).toContain('om_card');
    expect(withBody.calls[2]?.argv).toContain('--file');
    expect(onCardSent).toHaveBeenCalledTimes(3);

    const onlyAttachment = send(
      { attachments: ['shot.png'], reply_to: 'om_u' },
      'ou_1',
      [{ message_id: 'om_only_img' }],
      undefined,
      dir,
    );
    await expect(onlyAttachment.result).resolves.toEqual({
      ok: true,
      messageId: 'om_only_img',
      messageIds: ['om_only_img'],
      attachmentCount: 1,
    });

    await expect(
      send({ attachments: ['not-exist.txt'] }, 'ou_1', undefined, undefined, dir).result,
    ).resolves.toMatchObject({ ok: false });

    await expect(
      send({ attachments: [123] }, 'ou_1', undefined, undefined, dir).result,
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-attachments' },
    });
    await expect(
      send({ sections: [{ title: '空抽屉', content: '   ' }] }, 'ou_1', undefined, undefined, dir)
        .result,
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-sections' },
    });

    const titleOnlyRun = send({ title: '构建已完成', status: 'done' }, 'ou_1');
    await expect(titleOnlyRun.result).resolves.toMatchObject({ ok: true });
    const titleOnlyCard = JSON.parse(titleOnlyRun.calls[0]?.input ?? '{}') as {
      body: {
        elements: Array<{ header: { background_color: string; title: { content: string } } }>;
      };
    };
    expect(titleOnlyCard.body.elements[0]?.header.background_color).toBe('green-50');
    expect(titleOnlyCard.body.elements[0]?.header.title.content).toContain('构建已完成');
  });
});

describe('buildNotifyTool', () => {
  it('声明仅包含 4 个正交呈现字段 + 附件/路由字段，不再包含 mode 与 summary', () => {
    const { cli } = fakeCli();
    const tool = buildNotifyTool({
      getCli: () => cli,
      getOwner: () => 'ou_1',
      isBridgeAgent: async () => true,
    });
    const props = (tool.parameters as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(props).sort()).toEqual([
      'attachments',
      'from_worker',
      'reply_in_thread',
      'reply_to',
      'sections',
      'status',
      'text',
      'title',
      'worker_id',
    ]);
    expect(props['mode']).toBeUndefined();
    expect(props['summary']).toBeUndefined();
  });

  it('权限隔离、onDelivered 回调、presentationMeta 与 render 均正常工作', async () => {
    const { cli } = fakeCli([{ message_id: 'om_ok' }]);
    const onDelivered = vi.fn();
    const tool = buildNotifyTool({
      getCli: () => cli,
      getOwner: () => 'ou_1',
      resolveTask: async () => ({ id: 'w-1', title: '任务一', sessionId: 'sess-w1' }),
      isBridgeAgent: async (agent) => agent.session.id === 'sess-bridge',
      onDelivered,
    });

    const denied = await tool.execute({ text: 'hi' }, {
      agent: { session: { id: 'sess-local' } } as Agent,
    } as ToolRunContext);
    expect(denied).toMatchObject({ ok: false, error: { code: 'not-bridge-session' } });
    expect(tool.output?.render?.({}, denied as never)).toEqual([
      { type: 'text', text: 'lark_notify 只在桥接会话可用' },
    ]);

    const ok = await tool.execute({ text: 'hi', worker_id: 'w-1' }, {
      agent: { session: { id: 'sess-bridge', header: { cwd: process.cwd() } } } as Agent,
    } as ToolRunContext);
    expect(ok).toEqual({
      ok: true,
      messageId: 'om_ok',
      taskSessionId: 'sess-w1',
      taskTitle: '任务一',
    });
    expect(onDelivered).toHaveBeenCalledWith('sess-bridge');
    expect(tool.output?.presentationMeta?.({}, ok as never)).toEqual({
      taskSessionId: 'sess-w1',
      taskTitle: '任务一',
    });
    expect(tool.output?.render?.({}, ok as never)).toEqual([
      { type: 'text', text: '已发送给用户（消息 om_ok）' },
    ]);
    expect(tool.output?.presentationMeta?.({}, { ok: false } as never)).toEqual({});
  });

  it('from_worker 三态正确透传给 resolveMetrics，且 extractReportWorkerIds 兼容 taskid/task_id/worker_id', async () => {
    const observed: Array<boolean | undefined> = [];
    const resolveMetrics = vi.fn(async (params: { readonly fromWorker?: boolean }) => {
      observed.push(params.fromWorker);
      return {
        primaryLine: 'deepseek-chat · 1k/100 · ¥0.01 · 1.2s',
        anomalies: [],
      };
    });

    const caseTrue = send(
      { text: 'worker report', worker_id: 'w-1', from_worker: true },
      'ou_1',
      [{ message_id: 'om_1' }],
      { resolveTask: async () => ({ id: 'w-1', title: 'T', sessionId: 's-1' }), resolveMetrics },
    );
    await expect(caseTrue.result).resolves.toMatchObject({ ok: true });

    const caseFalse = send(
      { text: 'dispatch reply', worker_id: 'w-1', from_worker: false },
      'ou_1',
      [{ message_id: 'om_2' }],
      { resolveTask: async () => ({ id: 'w-1', title: 'T', sessionId: 's-1' }), resolveMetrics },
    );
    await expect(caseFalse.result).resolves.toMatchObject({ ok: true });

    const caseOmitted = send(
      { text: 'auto detect', worker_id: 'w-1' },
      'ou_1',
      [{ message_id: 'om_3' }],
      { resolveTask: async () => ({ id: 'w-1', title: 'T', sessionId: 's-1' }), resolveMetrics },
    );
    await expect(caseOmitted.result).resolves.toMatchObject({ ok: true });

    expect(observed).toEqual([true, false, undefined]);

    // 回归锁定 P0-1：blocks.ts 真实输出的 taskid="..." 以及历史别名 task_id / worker_id 均能提取
    expect(
      extractReportWorkerIds({
        content:
          '<task_session_message sessionid="s-1" reportid="r-1" taskid="worker-real-1" kind="progress" origin="send_report">\n</task_session_message>',
      }),
    ).toEqual(['worker-real-1']);
    expect(
      extractReportWorkerIds({
        content: [
          {
            type: 'text',
            text: '<task_session_message task_id="worker-alias-2"></task_session_message><task_session_message worker_id="worker-alias-3"></task_session_message>',
          },
        ],
      }),
    ).toEqual(['worker-alias-2', 'worker-alias-3']);
  });
});
