// 通知工具测试：参数校验、用户未知、分段与卡片发送、任务关联、部分发送失败与结果契约。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { LarkCli } from '../src/cli.ts';
import { BridgeError } from '../src/errors.ts';
import { buildNotifyTool, type NotifyDeps, sendNotification } from '../src/tools.ts';
import { assertLosslessJson } from './support/lossless-json.ts';

/** 记录调用并返回固定 JSON 的 CLI。 */
function makeCli(results: Array<{ ok: boolean }> = [{ ok: true }]) {
  const calls: Array<{ args: string[]; options: { input?: string } }> = [];
  let counter = 0;
  const runner = async (
    _command: unknown,
    args: readonly string[],
    options: { input?: string },
  ) => {
    calls.push({ args: [...args], options: { ...options } });
    const next = results.shift() ?? { ok: true };
    counter += 1;
    return {
      stdout: next.ok
        ? `{"ok":true,"data":{"message_id":"om_sent${counter}"}}`
        : '{"ok":false,"error":{"message":"permission denied"}}',
      stderr: '',
      code: next.ok ? 0 : 1,
    };
  };
  return { cli: new LarkCli(runner), calls };
}

const TASK = { id: 'task-1', title: '修复登录', sessionId: 'session-task-1' };

/** 调用发送。 */
function send(
  text: unknown,
  owner: string | undefined,
  results?: Array<{ ok: boolean }>,
  extra: Record<string, unknown> = {},
  resolveTask?: NotifyDeps['resolveTask'],
) {
  const { cli, calls } = makeCli(results);
  return {
    calls,
    result: sendNotification(
      { getCli: () => cli, getOwner: () => owner, ...(resolveTask ? { resolveTask } : {}) },
      typeof text === 'string' ? { text, ...extra } : text,
    ),
  };
}

describe('sendNotification', () => {
  it('向已绑定用户发送并只返回第一条消息标识', async () => {
    const { result, calls } = send('hello', 'ou_1');
    await expect(result).resolves.toEqual({ ok: true, messageId: 'om_sent1' });
    expect(calls[0]?.args).toEqual([
      'im',
      '+messages-send',
      '--as',
      'bot',
      '--user-id',
      'ou_1',
      '--markdown',
      '-',
      '--idempotency-key',
      expect.stringMatching(/^lark-notify-/),
    ]);
    expect(calls[0]?.options.input).toBe('hello');
  });

  it('正文只通过 stdin 传递 Unicode、换行和 shell 元字符', async () => {
    const text = '你好🌍\n第二行：$(whoami) `id` ; & | < > " \'';
    const { result, calls } = send(text, 'ou_1');
    await expect(result).resolves.toEqual({ ok: true, messageId: 'om_sent1' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options.input).toBe(text);
    const serializedArgs = calls[0]?.args.join(' ') ?? '';
    for (const fragment of ['你好', '🌍', '\n', '$', '`', ';', '&', '|', '<', '>', '"', "'"]) {
      expect(serializedArgs).not.toContain(fragment);
    }
  });

  it('空文本、非法参数与空调用返回错误', async () => {
    await expect(send('  ', 'ou_1').result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-args' },
    });
    await expect(send(42, 'ou_1').result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-args' },
    });
    await expect(send({ text: 42 }, 'ou_1').result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-text' },
    });
    await expect(send({}, 'ou_1').result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-args' },
    });
  });

  it('用户未知时不发送', async () => {
    const { result, calls } = send('hello', undefined);
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'owner-missing' } });
    expect(calls).toEqual([]);
  });

  it('发送失败返回错误而不抛出', async () => {
    const { result } = send('hello', 'ou_1', [{ ok: false }]);
    const value = await result;
    expect(value.ok).toBe(false);
    expect(value.error?.code).toBe('send-failed');
    expect(value.error?.sentCount).toBeUndefined();
  });

  it('带 reply_to 时用回复接口发送', async () => {
    const { result, calls } = send('收到', 'ou_1', undefined, { reply_to: 'om_1' });
    await expect(result).resolves.toEqual({ ok: true, messageId: 'om_sent1' });
    expect(calls[0]?.args).toEqual([
      'im',
      '+messages-reply',
      '--as',
      'bot',
      '--message-id',
      'om_1',
      '--markdown',
      '-',
      '--idempotency-key',
      expect.stringMatching(/^lark-notify-/),
    ]);
    expect(calls[0]?.options.input).toBe('收到');
  });

  it('回复失败返回错误且不回落为普通发送', async () => {
    const { result, calls } = send('收到', 'ou_1', [{ ok: false }], { reply_to: 'om_gone' });
    const value = await result;
    expect(value.ok).toBe(false);
    expect(value.error?.code).toBe('reply-failed');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[1]).toBe('+messages-reply');
  });

  it('reply_to 类型错误时拒绝发送', async () => {
    const { result, calls } = send('收到', 'ou_1', undefined, { reply_to: 42 });
    await expect(result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-reply-to' },
    });
    await expect(send('收到', 'ou_1', undefined, { reply_to: ' ' }).result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-reply-to' },
    });
    expect(calls).toEqual([]);
  });

  it('部分发送成功后失败时说明已发条数与第一条消息标识', async () => {
    const text = `${'段'.repeat(1000)}

`.repeat(60);
    const { result, calls } = send(text, 'ou_1', [{ ok: true }, { ok: false }], {
      mode: 'card',
      summary: '很长的报告',
    });
    const value = await result;
    expect(calls.length).toBeGreaterThan(1);
    expect(value.ok).toBe(false);
    expect(value.error).toMatchObject({
      code: 'send-failed',
      sentCount: 1,
      firstMessageId: 'om_sent1',
    });
    expect(value.error?.message).toMatch(/已发送 1\/\d+ 条/);
    expect(value.error?.message).toContain('om_sent1');
    expect(value.error?.message).toContain('不要重发整批');
  });
});

describe('sendNotification 卡片模式', () => {
  it('card 模式发送 interactive 卡片，总结常显、正文放进默认收起的面板', async () => {
    const { result, calls } = send('# 标题\n\n正文', 'ou_1', undefined, {
      mode: 'card',
      summary: 'xxx 任务已完成',
    });
    await expect(result).resolves.toEqual({ ok: true, messageId: 'om_sent1' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual([
      'im',
      '+messages-send',
      '--as',
      'bot',
      '--user-id',
      'ou_1',
      '--msg-type',
      'interactive',
      '--content',
      '-',
      '--idempotency-key',
      expect.stringMatching(/^lark-notify-/),
    ]);
    const card = JSON.parse(calls[0]?.options.input ?? '{}');
    expect(card.schema).toBe('2.0');
    expect(card.header.title.content).toBe('xxx 任务已完成');
    expect(card.body.elements[0]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { content: '标题' } },
      elements: [{ tag: 'markdown', content: '正文' }],
    });
  });

  it('非 info status 自动以卡片发送，缺 summary 时仅显示状态标题且不硬抠正文', async () => {
    const { result, calls } = send('- 完成 P1/P2/P3\n- 请验收', 'ou_1', undefined, {
      status: 'done',
    });
    await expect(result).resolves.toEqual({ ok: true, messageId: 'om_sent1' });
    expect(calls[0]?.args).toContain('interactive');
    const card = JSON.parse(calls[0]?.options.input ?? '{}');
    expect(card.header.template).toBe('green');
    expect(card.header.title.content).toBe('已完成');
    expect(card.body.elements[0]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { content: '查看详情' } },
    });
  });

  it('status 非法时拒绝发送', async () => {
    const badStatus = send('正文', 'ou_1', undefined, { status: 'urgent' });
    await expect(badStatus.result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-status' },
    });
  });

  it('card 模式缺 summary 时纯 info 渲染无 header 极简卡，空白 summary 或非法 mode 时拒绝', async () => {
    const noSummary = send('## 核心结论\n\n详细内容', 'ou_1', undefined, { mode: 'card' });
    await expect(noSummary.result).resolves.toEqual({ ok: true, messageId: 'om_sent1' });
    const card = JSON.parse(noSummary.calls[0]?.options.input ?? '{}');
    expect(card.header).toBeUndefined();
    expect(card.body.elements[0]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { content: '核心结论' } },
    });

    const blank = send('正文', 'ou_1', undefined, { mode: 'card', summary: '  ' });
    await expect(blank.result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-summary' },
    });
    const bad = send('正文', 'ou_1', undefined, { mode: 'fancy' });
    await expect(bad.result).resolves.toMatchObject({ ok: false, error: { code: 'invalid-mode' } });
    expect(blank.calls.length + bad.calls.length).toBe(0);
  });

  it('mode 默认 auto：短纯文本走气泡，超 400 字/超 8 行/含代码块或表格/非 info 状态自动升格卡片', async () => {
    const shortPlain = send('已收到，马上处理', 'ou_1');
    await shortPlain.result;
    expect(shortPlain.calls[0]?.args).toContain('--markdown');

    const longText = send('长'.repeat(401), 'ou_1');
    await longText.result;
    expect(longText.calls[0]?.args).toContain('interactive');

    const manyLines = send(Array.from({ length: 9 }, (_, i) => `行 ${i}`).join('\n'), 'ou_1');
    await manyLines.result;
    expect(manyLines.calls[0]?.args).toContain('interactive');

    const withCode = send('```ts\nconst x = 1;\n```', 'ou_1');
    await withCode.result;
    expect(withCode.calls[0]?.args).toContain('interactive');

    const withStatus = send('已完成部署', 'ou_1', undefined, { status: 'done' });
    await withStatus.result;
    expect(withStatus.calls[0]?.args).toContain('interactive');
    expect(JSON.parse(withStatus.calls[0]?.options.input ?? '{}').header.template).toBe('green');
  });

  it('table 参数在 auto 下发送原生表格卡片，在 mode=text 下自动降级为 Markdown 管道表', async () => {
    const table = {
      columns: [
        { key: 'name', title: '项' },
        { key: 'state', title: '状态', type: 'tag' },
      ],
      rows: [{ name: 'P7', state: '完成' }],
    };
    const asCard = send({ table, summary: '验收表' }, 'ou_1');
    await expect(asCard.result).resolves.toEqual({ ok: true, messageId: 'om_sent1' });
    expect(asCard.calls[0]?.args).toContain('interactive');
    const card = JSON.parse(asCard.calls[0]?.options.input ?? '{}');
    expect(card.body.elements[0].tag).toBe('table');

    const asText = send({ mode: 'text', table }, 'ou_1');
    await expect(asText.result).resolves.toEqual({ ok: true, messageId: 'om_sent1' });
    expect(asText.calls[0]?.args).toContain('--markdown');
    expect(asText.calls[0]?.options.input).toContain('| 项 | 状态 |');

    const invalid = send({ table: { columns: [], rows: [] } }, 'ou_1');
    await expect(invalid.result).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid-table' },
    });
  });

  it('card 模式带 reply_to 时首张卡片用回复接口', async () => {
    const { calls, result } = send('正文', 'ou_1', undefined, {
      mode: 'card',
      summary: '总结',
      reply_to: 'om_1',
    });
    await result;
    expect(calls[0]?.args.slice(0, 7)).toEqual([
      'im',
      '+messages-reply',
      '--as',
      'bot',
      '--message-id',
      'om_1',
      '--msg-type',
    ]);
  });

  it('超长内容拆成多张卡片，标题带序号，部分失败时报告已发张数', async () => {
    const paragraph = `${'段'.repeat(1000)}\n\n`;
    const text = paragraph.repeat(60);
    const { result, calls } = send(text, 'ou_1', [{ ok: true }, { ok: false }], {
      mode: 'card',
      summary: '很长的报告',
    });
    const value = await result;
    expect(calls).toHaveLength(2);
    const first = JSON.parse(calls[0]?.options.input ?? '{}');
    expect(first.header.title.content).toMatch(/^很长的报告（1\/\d+）$/);
    expect(value.ok).toBe(false);
    expect(value.error).toMatchObject({ sentCount: 1, firstMessageId: 'om_sent1' });
  });
});

describe('sendNotification 超长文本模式', () => {
  it('显式 text 模式超过单条上限时改发正文铺开的卡片，未传 summary 不生成 header', async () => {
    const markdown = `## 长报告\n\n${'内容'.repeat(10_000)}`;
    const { result, calls } = send(markdown, 'ou_1', undefined, { mode: 'text' });
    await expect(result).resolves.toEqual({ ok: true, messageId: 'om_sent1' });
    expect(calls.length).toBeGreaterThan(1);
    expect(calls[0]?.args).toEqual([
      'im',
      '+messages-send',
      '--as',
      'bot',
      '--user-id',
      'ou_1',
      '--msg-type',
      'interactive',
      '--content',
      '-',
      '--idempotency-key',
      expect.stringMatching(/^lark-notify-/),
    ]);
    const card = JSON.parse(calls[0]?.options.input ?? '{}');
    expect(card.header).toBeUndefined();
    expect(card.body.elements[0].tag).toBe('markdown');
    expect(card.body.elements).toHaveLength(1);
    expect((card.body.elements[0] as { content: string }).content.startsWith('## 长报告')).toBe(
      true,
    );
  });

  it('显式传超长 summary 时单行化并截到 200 字符', async () => {
    const title = '标'.repeat(300);
    const markdown = `${'内容'.repeat(10_000)}`;
    const { calls, result } = send(markdown, 'ou_1', undefined, { summary: title });
    await result;
    const card = JSON.parse(calls[0]?.options.input ?? '{}');
    expect(card.header.title.content.startsWith('标')).toBe(true);
    expect(card.header.title.content.replace(/（\d+\/\d+）$/, '').length).toBeLessThanOrEqual(200);
    expect(card.header.title.content.includes('\n')).toBe(false);
  });

  it('带 task_id 的显式 text 超长正文把任务名放在底部灰色小字，首行仍在正文内', async () => {
    const resolveTask = async () => TASK;
    const markdown = `## 长报告\n\n${'内容'.repeat(10_000)}`;
    const { calls, result } = send(
      markdown,
      'ou_1',
      undefined,
      { mode: 'text', task_id: 'task-1' },
      resolveTask,
    );
    await result;
    const card = JSON.parse(calls[0]?.options.input ?? '{}');
    expect(card.header).toBeUndefined();
    expect(card.body.elements).toHaveLength(2);
    expect((card.body.elements[0] as { content: string }).content.startsWith('## 长报告')).toBe(
      true,
    );
    expect(card.body.elements[1]).toEqual({
      tag: 'markdown',
      content: "<font color='grey'>修复登录 (task-1)</font>",
      text_size: 'notation',
    });
  });

  it('带 reply_to 的超长正文用回复接口发首张卡片', async () => {
    const markdown = `${'内容'.repeat(10_000)}`;
    const { calls, result } = send(markdown, 'ou_1', undefined, { reply_to: 'om_1' });
    await result;
    expect(calls[0]?.args.slice(0, 7)).toEqual([
      'im',
      '+messages-reply',
      '--as',
      'bot',
      '--message-id',
      'om_1',
      '--msg-type',
    ]);
  });

  it('显式 text 模式正好等于单条上限仍发普通消息', async () => {
    const text = 'x'.repeat(15_000);
    const { calls, result } = send(text, 'ou_1', undefined, { mode: 'text' });
    await result;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toContain('--markdown');
    expect(calls[0]?.args).not.toContain('--msg-type');
  });
});

describe('sendNotification 任务关联', () => {
  const resolveTask = async (id: string) => {
    if (id !== TASK.id) throw new BridgeError('task-not-found', `任务不存在或已结束：${id}`);
    return TASK;
  };

  it('文本模式在首行补写「名称 (id)」并返回任务会话标识与任务名称', async () => {
    const { result, calls } = send(
      '进度 80%',
      'ou_1',
      undefined,
      { task_id: 'task-1' },
      resolveTask,
    );
    await expect(result).resolves.toEqual({
      ok: true,
      messageId: 'om_sent1',
      taskSessionId: 'session-task-1',
      taskTitle: '修复登录',
    });
    expect(calls[0]?.options.input).toBe('修复登录 (task-1)\n\n进度 80%');
  });

  it('卡片模式把任务名放在底部灰色小字，归档任务独占灰色终态与单个「已结束」胶囊', async () => {
    const archivedResolver = async () => ({ ...TASK, archived: true });
    const { calls, result } = send(
      '正文',
      'ou_1',
      undefined,
      { task_id: 'task-1', mode: 'card', summary: '修复登录已完成', status: 'done' },
      archivedResolver,
    );
    await expect(result).resolves.toMatchObject({
      ok: true,
      taskSessionId: 'session-task-1',
      taskTitle: '修复登录',
    });
    const card = JSON.parse(calls[0]?.options.input ?? '{}');
    expect(card.header.template).toBe('grey');
    expect(card.header.subtitle).toBeUndefined();
    expect(card.header.text_tag_list).toEqual([
      {
        tag: 'text_tag',
        text: { tag: 'plain_text', content: '已结束' },
        color: 'neutral',
      },
    ]);
    expect(card.config.summary.content).toBe('[已结束] 修复登录已完成 · 修复登录 (task-1)');
    expect(card.body.elements[0]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { content: '查看详情' } },
      elements: [{ tag: 'markdown', content: '正文' }],
    });
    expect(card.body.elements[1]).toEqual({
      tag: 'markdown',
      content: "<font color='grey'>修复登录 (task-1)</font>",
      text_size: 'notation',
    });
  });

  it('任务不存在或已结束时报错且不发送', async () => {
    const { result, calls } = send('x', 'ou_1', undefined, { task_id: 'task-gone' }, resolveTask);
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'task-not-found' } });
    expect(calls).toEqual([]);
  });

  it('台账不可读时带 task_id 报错，不带 task_id 照常发送', async () => {
    const broken = async () => {
      throw new BridgeError('task-ledger-unavailable', '任务台账校验失败，无法查找任务');
    };
    const withTask = send('x', 'ou_1', undefined, { task_id: 'task-1' }, broken);
    await expect(withTask.result).resolves.toMatchObject({
      ok: false,
      error: { code: 'task-ledger-unavailable' },
    });
    expect(withTask.calls).toEqual([]);
    const without = send('x', 'ou_1', undefined, {}, broken);
    await expect(without.result).resolves.toEqual({ ok: true, messageId: 'om_sent1' });
  });

  it('没有任务解析来源时带 task_id 报错', async () => {
    const { result, calls } = send('x', 'ou_1', undefined, { task_id: 'task-1' });
    await expect(result).resolves.toMatchObject({
      ok: false,
      error: { code: 'task-ledger-unavailable' },
    });
    expect(calls).toEqual([]);
  });

  it('task_id 为空串或非字符串时拒绝', async () => {
    const { result } = send('x', 'ou_1', undefined, { task_id: ' ' }, resolveTask);
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'invalid-task-id' } });
  });

  it('发送卡片时通过 onCardSent 记录本地索引，普通文本不触发，且索引异常不影响发送', async () => {
    const recorded: Array<{ messageId: string; meta: Record<string, unknown> }> = [];
    const { cli } = makeCli();
    const cardResult = await sendNotification(
      {
        getCli: () => cli,
        getOwner: () => 'ou_1',
        resolveTask,
        onCardSent: (messageId, meta) => {
          recorded.push({ messageId, meta });
        },
      },
      { text: '正文', task_id: 'task-1', mode: 'card', summary: '登录重构完成' },
    );
    expect(cardResult.ok).toBe(true);
    expect(recorded).toEqual([
      {
        messageId: 'om_sent1',
        meta: { summary: '登录重构完成', taskId: 'task-1', taskTitle: '修复登录' },
      },
    ]);

    const textRecorded: string[] = [];
    const { cli: cli2 } = makeCli();
    await sendNotification(
      {
        getCli: () => cli2,
        getOwner: () => 'ou_1',
        resolveTask,
        onCardSent: (messageId) => {
          textRecorded.push(messageId);
        },
      },
      { text: '短消息', mode: 'text', task_id: 'task-1' },
    );
    expect(textRecorded).toEqual([]);

    const { cli: cli3 } = makeCli();
    const resilient = await sendNotification(
      {
        getCli: () => cli3,
        getOwner: () => 'ou_1',
        onCardSent: async () => {
          throw new Error('disk full');
        },
      },
      { text: '正文', mode: 'card', summary: '卡片' },
    );
    expect(resilient).toMatchObject({ ok: true, messageId: 'om_sent1' });
  });

  it('任务带 rootMessageId 时默认自动在根消息 Thread 内回复（含附件）', async () => {
    const threadedTask = { ...TASK, rootMessageId: 'om_root_1' };
    const { cli, calls } = makeCli();
    const dir = await mkdtemp(join(tmpdir(), 'lark-tools-thread-'));
    const file = join(dir, 'note.txt');
    await writeFile(file, 'hello', 'utf8');
    try {
      const result = await sendNotification(
        {
          getCli: () => cli,
          getOwner: () => 'ou_1',
          resolveTask: async () => threadedTask,
        },
        { text: '进展更新', task_id: 'task-1', attachments: [file] },
      );
      expect(result).toMatchObject({ ok: true, messageId: 'om_sent1', attachmentCount: 1 });
      expect(calls).toHaveLength(2);
      expect(calls[0]?.args).toContain('+messages-reply');
      expect(calls[0]?.args).toContain('om_root_1');
      expect(calls[0]?.args).toContain('--reply-in-thread');
      expect(calls[1]?.args).toContain('+messages-reply');
      expect(calls[1]?.args).toContain('om_root_1');
      expect(calls[1]?.args).toContain('--reply-in-thread');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('根消息被撤回或删除（230011）时触发 onRootMessageGone 并返回 root-message-gone', async () => {
    const threadedTask = { ...TASK, rootMessageId: 'om_root_gone' };
    const onRootMessageGone = vi.fn();
    const cli = new LarkCli(async () => ({
      stdout: '{"ok":false,"error":{"message":"code 230011: message recalled"}}',
      stderr: '',
      code: 1,
    }));
    const result = await sendNotification(
      {
        getCli: () => cli,
        getOwner: () => 'ou_1',
        resolveTask: async () => threadedTask,
        onRootMessageGone,
      },
      { text: '进展更新', task_id: 'task-1' },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'root-message-gone' } });
    expect(onRootMessageGone).toHaveBeenCalledTimes(1);
    expect(onRootMessageGone).toHaveBeenCalledWith(
      'task-1',
      'session-task-1',
      expect.stringContaining('230011'),
    );
  });

  it('无 task_id 时传 reply_to + reply_in_thread: true 携带 --reply-in-thread', async () => {
    const { cli, calls } = makeCli();
    const result = await sendNotification(
      {
        getCli: () => cli,
        getOwner: () => 'ou_1',
      },
      { text: '请问在哪个工作区？', reply_to: 'om_user_1', reply_in_thread: true },
    );
    expect(result).toEqual({ ok: true, messageId: 'om_sent1' });
    expect(calls[0]?.args).toContain('+messages-reply');
    expect(calls[0]?.args).toContain('om_user_1');
    expect(calls[0]?.args).toContain('--reply-in-thread');
  });
});

/** 构造带桥接判定的工具。 */
function makeTool(isBridge: boolean, results?: Array<{ ok: boolean }>) {
  const { cli, calls } = makeCli(results);
  const tool = buildNotifyTool({
    getCli: () => cli,
    getOwner: () => 'ou_1',
    resolveTask: async () => TASK,
    isBridgeAgent: async () => isBridge,
  });
  return { tool, calls };
}

describe('buildNotifyTool', () => {
  it('声明是含 properties 与 required 的 JSON Schema', () => {
    const { tool } = makeTool(true);
    expect(tool.name).toBe('lark_notify');
    expect(tool.description).toContain('lark_notify');
    const parameters = tool.parameters as {
      type?: string;
      properties?: Record<string, { type?: string; enum?: string[] }>;
      required?: string[];
    };
    expect(parameters.type).toBe('object');
    expect(parameters.properties?.['text']).toMatchObject({ type: 'string' });
    expect(parameters.properties?.['attachments']).toMatchObject({
      type: 'array',
      items: { type: 'string' },
    });
    expect(parameters.properties?.['reply_to']).toMatchObject({ type: 'string' });
    expect(parameters.properties?.['summary']).toMatchObject({ type: 'string' });
    expect(parameters.properties?.['worker_id']).toMatchObject({ type: 'string' });
    expect(parameters.properties?.['task_id']).toBeUndefined();
    expect(parameters.properties?.['mode']).toMatchObject({ enum: ['auto', 'text', 'card'] });
    expect(parameters.properties?.['table']).toMatchObject({ type: 'object' });
    expect(parameters.required).toBeUndefined();
    expect(parameters).not.toHaveProperty('$schema');
    expect(Object.keys(parameters)).toEqual(['type', 'properties', 'additionalProperties']);
    expect(() => assertLosslessJson(parameters, 'lark_notify.parameters')).not.toThrow();
    expect(typeof tool.execute).toBe('function');
  });

  it('模型可见的成功结果只含消息标识，任务会话标识与名称只在展示元数据中', () => {
    const { tool } = makeTool(true);
    const value = {
      ok: true,
      messageId: 'om_9',
      taskSessionId: 'session-task-1',
      taskTitle: '修复登录',
    };
    expect(tool.output.render({}, value)).toEqual([
      { type: 'text', text: '已发送给用户（消息 om_9）' },
    ]);
    expect(JSON.stringify(tool.output.render({}, value))).not.toContain('session-task-1');
    expect(JSON.stringify(tool.output.render({}, value))).not.toContain('修复登录');
    expect(tool.output.presentationMeta?.({}, value)).toEqual({
      taskSessionId: 'session-task-1',
      taskTitle: '修复登录',
    });
    expect(
      tool.output.presentationMeta?.({}, { ok: true, taskSessionId: 'session-task-1' }),
    ).toEqual({ taskSessionId: 'session-task-1' });
    expect(tool.output.presentationMeta?.({}, { ok: true, messageId: 'om_9' })).toEqual({});
    expect(tool.output.presentationMeta?.({}, { ok: false, taskTitle: '修复登录' })).toEqual({});
    expect(tool.output.render({}, { ok: true })).toEqual([{ type: 'text', text: '已发送给用户' }]);
  });

  it('非桥接会话不可用时不调用 CLI', async () => {
    const { tool, calls } = makeTool(false);
    await expect(
      tool.execute({ text: 'hello' }, { agent: { session: { id: 's2' } } } as never),
    ).resolves.toEqual({
      ok: false,
      error: { code: 'not-bridge-session', message: 'lark_notify 只在桥接会话可用' },
    });
    expect(calls).toEqual([]);
  });

  it('缺少 agent 或判定异常时同样拒绝', async () => {
    const { cli, calls } = makeCli();
    const tool = buildNotifyTool({
      getCli: () => cli,
      getOwner: () => 'ou_1',
      isBridgeAgent: async () => {
        throw new Error('state unavailable');
      },
    });
    await expect(tool.execute({ text: 'hello' }, {} as never)).resolves.toMatchObject({
      ok: false,
      error: { code: 'not-bridge-session' },
    });
    await expect(
      tool.execute({ text: 'hello' }, { agent: { session: { id: 's1' } } } as never),
    ).resolves.toMatchObject({ ok: false, error: { code: 'not-bridge-session' } });
    expect(calls).toEqual([]);
  });

  it('桥接会话执行时按参数发送，结果不再含调用方会话标识', async () => {
    const { tool, calls } = makeTool(true);
    await expect(
      tool.execute({ text: 'hello' }, { agent: { session: { id: 's1' } } } as never),
    ).resolves.toEqual({ ok: true, messageId: 'om_sent1' });
    expect(calls[0]?.args.slice(0, 5)).toEqual([
      'im',
      '+messages-send',
      '--as',
      'bot',
      '--user-id',
    ]);
  });

  it('桥接会话带 task_id 执行时返回任务会话标识与任务名称', async () => {
    const { tool } = makeTool(true);
    await expect(
      tool.execute({ text: 'hello', task_id: 'task-1' }, {
        agent: { session: { id: 's1' } },
      } as never),
    ).resolves.toEqual({
      ok: true,
      messageId: 'om_sent1',
      taskSessionId: 'session-task-1',
      taskTitle: '修复登录',
    });
  });

  it('非桥接错误使用独立展示文案', () => {
    const { tool } = makeTool(true);
    expect(
      tool.output.render(
        {},
        { ok: false, error: { code: 'not-bridge-session', message: '只在桥接会话可用' } },
      ),
    ).toEqual([{ type: 'text', text: '只在桥接会话可用' }]);
  });
});

describe('sendNotification attachments', () => {
  /** 建临时工作目录并跑一段用例。 */
  async function withWorkspace<T>(run: (workspace: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), 'lark-notify-attach-'));
    try {
      return await run(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** 在工作目录里造文件。 */
  async function seed(workspace: string, names: readonly string[]): Promise<void> {
    for (const name of names) await writeFile(join(workspace, name), 'data');
  }

  /** 在指定工作目录里发送。 */
  function sendIn(
    workspace: string,
    args: unknown,
    results?: Array<{ ok: boolean }>,
    resolveTask?: NotifyDeps['resolveTask'],
    onCardSent?: NotifyDeps['onCardSent'],
  ) {
    const { cli, calls } = makeCli(results);
    return {
      calls,
      result: sendNotification(
        {
          getCli: () => cli,
          getOwner: () => 'ou_1',
          ...(resolveTask ? { resolveTask } : {}),
          ...(onCardSent ? { onCardSent } : {}),
        },
        args,
        workspace,
      ),
    };
  }

  it('正文之后按顺序各发一条图片与文件消息，附件统一回复正文消息并记录任务归属索引', async () => {
    await withWorkspace(async (workspace) => {
      await seed(workspace, ['pic.png', 'doc.pdf']);
      const indexed: Array<{
        messageId: string;
        meta: { summary: string; taskId?: string; taskTitle?: string };
      }> = [];
      const { result, calls } = sendIn(
        workspace,
        {
          text: 'hello',
          attachments: ['pic.png', 'doc.pdf'],
          task_id: 'task-1',
        },
        undefined,
        async () => TASK,
        (messageId, meta) => {
          indexed.push({ messageId, meta });
        },
      );
      await expect(result).resolves.toEqual({
        ok: true,
        messageId: 'om_sent1',
        messageIds: ['om_sent1', 'om_sent2', 'om_sent3'],
        attachmentCount: 2,
        taskSessionId: TASK.sessionId,
        taskTitle: TASK.title,
      });
      expect(calls).toHaveLength(3);
      expect(calls[0]?.args).toContain('+messages-send');
      expect(calls[0]?.args).toContain('--markdown');
      expect(calls[1]?.args).toContain('+messages-reply');
      expect(calls[1]?.args).toContain('--message-id');
      expect(calls[1]?.args).toContain('om_sent1');
      expect(calls[1]?.args).toContain('--image');
      expect(calls[1]?.args).toContain('pic.png');
      expect(calls[1]?.options.cwd).toBe(workspace);
      expect(calls[2]?.args).toContain('+messages-reply');
      expect(calls[2]?.args).toContain('--message-id');
      expect(calls[2]?.args).toContain('om_sent1');
      expect(calls[2]?.args).toContain('--file');
      expect(calls[2]?.args).toContain('doc.pdf');
      expect(calls[2]?.options.cwd).toBe(workspace);
      expect(indexed).toEqual([
        {
          messageId: 'om_sent2',
          meta: { summary: 'pic.png', taskId: TASK.id, taskTitle: TASK.title },
        },
        {
          messageId: 'om_sent3',
          meta: { summary: 'doc.pdf', taskId: TASK.id, taskTitle: TASK.title },
        },
      ]);
    });
  });

  it('只发附件时正文可省略，且保持原 reply_to 行为不变', async () => {
    await withWorkspace(async (workspace) => {
      await seed(workspace, ['only.pdf', 'second.png']);
      const plain = sendIn(workspace, { attachments: ['only.pdf'] });
      await expect(plain.result).resolves.toMatchObject({ ok: true, attachmentCount: 1 });
      expect(plain.calls).toHaveLength(1);
      expect(plain.calls[0]?.args).toContain('+messages-send');
      expect(plain.calls[0]?.args).toContain('--file');

      const replied = sendIn(workspace, {
        reply_to: 'om_user_1',
        attachments: ['only.pdf', 'second.png'],
      });
      await expect(replied.result).resolves.toMatchObject({ ok: true, attachmentCount: 2 });
      expect(replied.calls).toHaveLength(2);
      for (const call of replied.calls) {
        expect(call.args).toContain('+messages-reply');
        expect(call.args).toContain('om_user_1');
      }
    });
  });

  it('正文带 reply_to 且含附件时，正文回复原消息、附件统一回复正文消息', async () => {
    await withWorkspace(async (workspace) => {
      await seed(workspace, ['a.png', 'b.pdf']);
      const { result, calls } = sendIn(workspace, {
        text: 'see',
        reply_to: 'om_1',
        attachments: ['a.png', 'b.pdf'],
      });
      await expect(result).resolves.toMatchObject({ ok: true, attachmentCount: 2 });
      expect(calls).toHaveLength(3);
      expect(calls[0]?.args).toContain('+messages-reply');
      expect(calls[0]?.args).toContain('om_1');
      expect(calls[1]?.args).toContain('+messages-reply');
      expect(calls[1]?.args).toContain('om_sent1');
      expect(calls[2]?.args).toContain('+messages-reply');
      expect(calls[2]?.args).toContain('om_sent1');
    });
  });

  it('task_id 解析失败时不发出任何消息', async () => {
    await withWorkspace(async (workspace) => {
      await seed(workspace, ['a.png']);
      const { result, calls } = sendIn(
        workspace,
        { text: 'hi', attachments: ['a.png'], task_id: 'task-1' },
        undefined,
        async () => {
          throw new BridgeError('task-missing', '任务不存在');
        },
      );
      await expect(result).resolves.toMatchObject({
        ok: false,
        error: { code: 'task-missing' },
      });
      expect(calls).toEqual([]);
    });
  });

  it('附件不可用时整批拒发且不发出正文', async () => {
    await withWorkspace(async (workspace) => {
      const missing = sendIn(workspace, { text: 'hi', attachments: ['nope.pdf'] });
      await expect(missing.result).resolves.toMatchObject({
        ok: false,
        error: { code: 'attachment-not-found' },
      });
      expect(missing.calls).toEqual([]);

      await mkdir(join(workspace, 'folder'));
      const folder = sendIn(workspace, { attachments: ['folder'] });
      await expect(folder.result).resolves.toMatchObject({
        ok: false,
        error: { code: 'attachment-not-found' },
      });
      expect(folder.calls).toEqual([]);
    });
  });

  it('超过 10 个附件时整批拒发', async () => {
    await withWorkspace(async (workspace) => {
      const names = Array.from({ length: 11 }, (_, index) => `f${index}.pdf`);
      await seed(workspace, names);
      const { result, calls } = sendIn(workspace, { attachments: names });
      await expect(result).resolves.toMatchObject({
        ok: false,
        error: { code: 'too-many-attachments' },
      });
      expect(calls).toEqual([]);
    });
  });

  it('附件列表含非字符串时报 invalid-attachments', async () => {
    await withWorkspace(async (workspace) => {
      const { result, calls } = sendIn(workspace, { text: 'hi', attachments: ['a.pdf', 42] });
      await expect(result).resolves.toMatchObject({
        ok: false,
        error: { code: 'invalid-attachments' },
      });
      expect(calls).toEqual([]);
    });
  });

  it('正文发出后附件失败时返回已发条数与第一条消息标识', async () => {
    await withWorkspace(async (workspace) => {
      await seed(workspace, ['a.png']);
      const { result } = sendIn(workspace, { text: 'hi', attachments: ['a.png'] }, [
        { ok: true },
        { ok: false },
      ]);
      const value = await result;
      expect(value.ok).toBe(false);
      expect(value.error?.code).toBe('send-failed');
      expect(value.error?.sentCount).toBe(1);
      expect(value.error?.firstMessageId).toBe('om_sent1');
      expect(value.error?.message).toContain('已发送 1/2 条');
    });
  });

  it('优先使用 worker_id 解析关联任务，非字符串或空串时报 invalid-worker-id', async () => {
    const resolveTask = vi.fn(async (id: string) => ({
      id,
      title: '收权重构',
      sessionId: 'sess-w1',
      rootMessageId: 'om_root_w1',
    }));
    const calls: string[][] = [];
    const cli = {
      json: vi.fn(async (argv: string[]) => {
        calls.push(argv);
        return { message_id: 'om_ok_w1' };
      }),
    };
    const okResult = await sendNotification(
      { getCli: () => cli as never, getOwner: () => 'ou_1', resolveTask },
      { text: '已完成', worker_id: 'task-w1', task_id: 'task-legacy' },
    );
    expect(okResult).toMatchObject({
      ok: true,
      messageId: 'om_ok_w1',
      taskSessionId: 'sess-w1',
      taskTitle: '收权重构',
    });
    expect(resolveTask).toHaveBeenCalledWith('task-w1');
    expect(calls[0]).toContain('--reply-in-thread');
    expect(calls[0]).toContain('om_root_w1');

    const badResult = await sendNotification(
      { getCli: () => cli as never, getOwner: () => 'ou_1', resolveTask },
      { text: 'hi', worker_id: '   ' },
    );
    expect(badResult).toMatchObject({ ok: false, error: { code: 'invalid-worker-id' } });
  });
});
