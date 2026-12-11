// 卡片构造测试：极简 6 态顶栏、无 summary 规则、底部 taskLabel、统一折叠抽屉、体积上限与分卡序号。
import { describe, expect, it } from 'vitest';

import {
  buildCards,
  CARD_BYTE_LIMIT,
  EXECUTION_DETAILS_PANEL_TITLE,
  MASTER_PANEL_TITLE,
  titleLine,
} from '../src/notify-card.ts';

const bytes = (card: unknown) => Buffer.byteLength(JSON.stringify(card), 'utf8');

/** 取第一张卡片；没有时直接失败。 */
function firstCard(cards: Record<string, unknown>[]): Record<string, unknown> {
  const [card] = cards;
  if (card === undefined) throw new Error('expected at least one card');
  return card;
}

function markdownOf(card: Record<string, unknown>): string {
  const body = card.body as {
    elements: Array<{ elements?: Array<{ content: string }>; content?: string }>;
  };
  const first = body.elements[0];
  return first?.content ?? first?.elements?.[0]?.content ?? '';
}

describe('buildCards', () => {
  it('标准卡片正文默认折叠为平铺抽屉，summary 清洗残留 Markdown 符号', () => {
    const cards = buildCards({ summary: '## **任务已完成**', markdown: '全部通过' });
    expect(cards).toHaveLength(1);
    const card = firstCard(cards);
    expect(card).toMatchObject({ schema: '2.0' });
    expect((card.header as { title: { content: string } }).title.content).toBe('任务已完成');
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(elements).toHaveLength(1);
    expect(elements[0]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { content: '查看详情' } },
      elements: [{ tag: 'markdown', content: '全部通过' }],
    });
  });

  it('未传 summary 时绝不硬抠正文：纯 info 无 header，非 info/archived 仅以状态文案作精简标题', () => {
    const pureInfo = firstCard(buildCards({ markdown: '正文第一行\n\n正文第二行' }));
    expect(pureInfo.header).toBeUndefined();
    expect((pureInfo.config as { summary?: { content: string } }).summary?.content).toBe('通知');

    const doneNoSummary = firstCard(
      buildCards({ markdown: '改动详情', status: 'done', workerTitle: '重构' }),
    );
    expect(doneNoSummary.header).toMatchObject({
      title: { tag: 'plain_text', content: '已完成' },
      template: 'green',
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: '已完成' }, color: 'green' },
      ],
    });
    expect((doneNoSummary.config as { summary?: { content: string } }).summary?.content).toBe(
      '[已完成] · 重构',
    );

    const archivedNoSummary = firstCard(
      buildCards({ markdown: '收尾说明', workerTitle: '旧 Worker', workerArchived: true }),
    );
    expect(archivedNoSummary.header).toMatchObject({
      title: { tag: 'plain_text', content: '已结束' },
      template: 'grey',
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: '已结束' }, color: 'neutral' },
      ],
    });
    expect((archivedNoSummary.config as { summary?: { content: string } }).summary?.content).toBe(
      '[已结束] · 旧 Worker',
    );
  });

  it('6 态语义主题映射到对应顶栏颜色、图标、单胶囊与会话列表预览', () => {
    const done = firstCard(
      buildCards({
        summary: '登录重构完成',
        markdown: 'ok',
        status: 'done',
        workerTitle: '重构',
      }),
    );
    expect(done.header).toMatchObject({
      template: 'green',
      icon: { tag: 'standard_icon', token: 'done_outlined' },
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: '已完成' }, color: 'green' },
      ],
    });
    expect((done.config as { summary?: { content: string } }).summary?.content).toBe(
      '[已完成] 登录重构完成 · 重构',
    );

    const progress = firstCard(
      buildCards({ summary: '构建中', markdown: 'step 2', status: 'progress' }),
    );
    expect(progress.header).toMatchObject({
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'time_outlined' },
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: '进展' }, color: 'blue' },
      ],
    });

    const question = firstCard(
      buildCards({ summary: '确认方案', markdown: '选 A 还是 B？', status: 'question' }),
    );
    expect(question.header).toMatchObject({
      template: 'orange',
      icon: { tag: 'standard_icon', token: 'warning_outlined' },
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: '待确认' }, color: 'orange' },
      ],
    });

    const err = firstCard(buildCards({ summary: '构建失败', markdown: 'exit 1', status: 'error' }));
    expect(err.header).toMatchObject({
      template: 'red',
      icon: { tag: 'standard_icon', token: 'close_outlined' },
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: '异常' }, color: 'red' },
      ],
    });

    const info = firstCard(buildCards({ summary: '普通通知', markdown: 'hi', status: 'info' }));
    expect(info.header).toMatchObject({
      template: 'wathet',
      icon: { tag: 'standard_icon', token: 'info_outlined' },
    });
    expect((info.header as { text_tag_list?: unknown }).text_tag_list).toBeUndefined();
  });

  it('metrics 渲染在卡片底部：极简灰字脚注、异常高亮行与默认收起的「执行详情」抽屉', () => {
    const withMetrics = firstCard(
      buildCards({
        summary: '任务已归档',
        markdown: '全部完成',
        workerTitle: '优化卡片',
        metrics: {
          primaryLine: 'gemini-4-neon · 18.4k/1.2k · 86% cache · ¥0.30 · 14.2s',
          workerLine:
            'worker-20261211184000-a1b2 · 第 3 轮 · 6 steps · ctx 34% · 累计 ¥1.12 · 待命',
          anomalies: ['⚡ 本轮已触发上下文压缩'],
          detailsMarkdown: '- **耗时拆解**：LLM 9.8s · Tool 4.4s',
        },
      }),
    );
    expect((withMetrics.header as { subtitle?: unknown }).subtitle).toBeUndefined();
    const elements = (withMetrics.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(elements).toHaveLength(5);
    expect(elements[1]).toEqual({ tag: 'hr' });
    expect(elements[2]).toEqual({
      tag: 'markdown',
      content: "<font color='orange'>⚡ 本轮已触发上下文压缩</font>",
      text_size: 'notation',
    });
    expect(elements[3]).toEqual({
      tag: 'markdown',
      content:
        "<font color='grey'>gemini-4-neon · 18.4k/1.2k · 86% cache · ¥0.30 · 14.2s\nworker-20261211184000-a1b2 · 第 3 轮 · 6 steps · ctx 34% · 累计 ¥1.12 · 待命</font>",
      text_size: 'notation',
    });
    expect(elements[4]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { content: EXECUTION_DETAILS_PANEL_TITLE } },
      elements: [
        { tag: 'markdown', content: '- **耗时拆解**：LLM 9.8s · Tool 4.4s', text_size: 'notation' },
      ],
    });

    const without = firstCard(buildCards({ summary: 's', markdown: 'm' }));
    expect((without.body as { elements: Array<Record<string, unknown>> }).elements).toHaveLength(1);
  });

  it('多章节正文按最高级标题平铺拆成默认收起的抽屉，外层包一层默认展开的总折叠面板，metrics 位于最底部', () => {
    const card = firstCard(
      buildCards({
        summary: '优化完成',
        status: 'done',
        workerTitle: '重构',
        markdown: '导语段\n\n## 改动文件\n- a.ts\n\n## 测试结果\n全绿',
        metrics: {
          primaryLine: 'dispatch · gemini-4-neon · 2k/100 · ¥0.02 · 1.2s',
          anomalies: [],
        },
      }),
    );
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(elements).toHaveLength(3);
    expect(elements[0]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: true,
      header: { title: { content: MASTER_PANEL_TITLE } },
    });
    const inner = (elements[0] as { elements: Array<Record<string, unknown>> }).elements;
    expect(inner).toHaveLength(3);
    expect(inner[0]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { content: '概述' } },
    });
    expect(inner[1]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { content: '改动文件' } },
    });
    expect(inner[2]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { content: '测试结果' } },
    });
    expect(elements[1]).toEqual({ tag: 'hr' });
    expect(elements[2]).toEqual({
      tag: 'markdown',
      content: "<font color='grey'>dispatch · gemini-4-neon · 2k/100 · ¥0.02 · 1.2s</font>",
      text_size: 'notation',
    });
  });

  it('单章节正文不套冗余外层总折叠，保持单个默认收起抽屉', () => {
    const card = firstCard(buildCards({ summary: '简报', markdown: '只有一段正文，没有标题' }));
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(elements).toHaveLength(1);
    expect(elements[0]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { content: '查看详情' } },
    });
  });

  it('总结压成单行并限长', () => {
    const card = firstCard(buildCards({ summary: `第一行 ${'长'.repeat(300)}`, markdown: 'm' }));
    const title = (card.header as { title: { content: string } }).title.content;
    expect(title.includes('\n')).toBe(false);
    expect(title.length).toBeLessThanOrEqual(200);
  });

  it('超长内容在段落边界拆成多张，每张不超过上限，拼回后无损，标题带序号且仅末页附 metrics 脚注', () => {
    const paragraphs = Array.from({ length: 80 }, (_, i) => `段落${i}：${'内容'.repeat(300)}`);
    const markdown = paragraphs.join('\n\n');
    const cards = buildCards({
      summary: '报告',
      markdown,
      workerTitle: 'T',
      metrics: { primaryLine: 'gemini-4-neon · 10k/1k · ¥0.12 · 5.0s', anomalies: [] },
    });
    expect(cards.length).toBeGreaterThan(1);
    for (const [index, card] of cards.entries()) {
      expect(bytes(card)).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
      expect((card.header as { title: { content: string } }).title.content).toBe(
        `报告（${index + 1}/${cards.length}）`,
      );
      const els = (card.body as { elements: Array<Record<string, unknown>> }).elements;
      if (index === cards.length - 1) {
        expect(els[els.length - 1]).toEqual({
          tag: 'markdown',
          content: "<font color='grey'>gemini-4-neon · 10k/1k · ¥0.12 · 5.0s</font>",
          text_size: 'notation',
        });
      } else {
        expect(els).toHaveLength(1);
      }
    }
    expect(cards.map((card) => markdownOf(card)).join('\n\n')).toBe(markdown);
    for (const card of cards) {
      expect(markdownOf(card).startsWith('段落')).toBe(true);
    }
  });

  it('单个超长段落按行拆分，单行超长按字符拆分，内容不丢失', () => {
    const longLine = '字'.repeat(40_000);
    const cards = buildCards({ summary: 's', markdown: `${longLine}\nend` });
    for (const card of cards) expect(bytes(card)).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
    expect(
      cards
        .map((card) => markdownOf(card))
        .join('')
        .replaceAll('\n', ''),
    ).toBe(`${longLine}end`);
  });

  it('含引号与换行的内容按转义后体积计入上限', () => {
    const markdown = Array.from({ length: 2000 }, () => '"quoted"\\path\n').join('');
    const cards = buildCards({ summary: 's', markdown });
    for (const card of cards) expect(bytes(card)).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
  });

  it('plain 把正文直接铺开，不加折叠面板', () => {
    const card = firstCard(buildCards({ summary: 's', markdown: '# 结果', plain: true }));
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(elements).toEqual([{ tag: 'markdown', content: '# 结果' }]);
  });

  it('plain 超长时仍按段落边界拆成多张，标题带序号', () => {
    const paragraphs = Array.from({ length: 80 }, (_, i) => `段落${i}：${'内容'.repeat(300)}`);
    const markdown = paragraphs.join('\n\n');
    const cards = buildCards({ summary: '报告', markdown, plain: true });
    expect(cards.length).toBeGreaterThan(1);
    for (const [index, card] of cards.entries()) {
      expect(bytes(card)).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
      expect((card.header as { title: { content: string } }).title.content).toBe(
        `报告（${index + 1}/${cards.length}）`,
      );
    }
    expect(cards.map((card) => markdownOf(card)).join('\n\n')).toBe(markdown);
  });
});

describe('titleLine', () => {
  it('取第一个非空行并剥离前导标题标记与首尾空白', () => {
    expect(titleLine('\n\n  ## 结论  \n正文')).toBe('结论');
  });

  it('跳过空行与纯空白行', () => {
    expect(titleLine('   \n\t\n第一行')).toBe('第一行');
  });
});
