// 卡片构造测试：结构、体积上限、拆分边界与序号。
import { describe, expect, it } from 'vitest';

import { buildCards, CARD_BYTE_LIMIT, tableToMarkdown, titleLine } from '../src/notify-card.ts';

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
  it('短内容生成一张 Card 2.0：清洗标题后直接铺开，不加折叠面板', () => {
    const cards = buildCards({ summary: '任务已完成', markdown: '# 结果\n\n全部通过' });
    expect(cards).toHaveLength(1);
    const card = firstCard(cards);
    expect(card).toMatchObject({ schema: '2.0' });
    expect((card.header as { title: { content: string } }).title.content).toBe('任务已完成');
    const first = (card.body as { elements: Array<Record<string, unknown>> }).elements[0];
    expect(first).toEqual({ tag: 'markdown', content: '**结果**\n\n全部通过' });
  });

  it('语义状态映射到对应顶栏颜色、图标、状态标签与会话列表预览', () => {
    const done = firstCard(
      buildCards({
        summary: '登录重构完成',
        markdown: 'ok',
        status: 'done',
        taskLabel: '重构 (task-1)',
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
      '[已完成] 登录重构完成 · 重构 (task-1)',
    );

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
    });

    const info = firstCard(
      buildCards({ summary: '普通通知', markdown: 'hi', status: 'info', highlights: '核心提示' }),
    );
    expect(info.header).toMatchObject({
      template: 'wathet',
      icon: { tag: 'standard_icon', token: 'info_outlined' },
    });
    expect((info.header as { text_tag_list?: unknown }).text_tag_list).toBeUndefined();
    expect((info.body as { elements: Array<Record<string, unknown>> }).elements[0]).toMatchObject({
      tag: 'column_set',
      background_style: 'wathet-50',
    });
  });

  it('highlights 在顶部渲染为浅色常显高亮块，下方多章节长文按章节折叠', () => {
    const longA = '详情 A '.repeat(80);
    const longB = '详情 B '.repeat(80);
    const card = firstCard(
      buildCards({
        summary: '第一波优化完成',
        status: 'done',
        highlights: '- 已完成 P1/P2/P3\n- 单测全绿',
        markdown: `## 改动文件\n${longA}\n\n## 测试结果\n${longB}`,
      }),
    );
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(elements).toHaveLength(3);
    expect(elements[0]).toMatchObject({
      tag: 'column_set',
      background_style: 'green-50',
    });
    expect(elements[1]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { content: '改动文件' } },
    });
    expect(elements[2]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { content: '测试结果' } },
    });
  });

  it('仅传 highlights 且正文为空时只渲染顶部高亮块', () => {
    const card = firstCard(
      buildCards({
        summary: '请确认',
        status: 'question',
        highlights: '确认是否发布？',
        markdown: '',
      }),
    );
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(elements).toHaveLength(1);
    expect(elements[0]).toMatchObject({ tag: 'column_set', background_style: 'orange-50' });
  });

  it('taskArchived 为 true 时接管为灰色终态主题、独占单个「已结束」胶囊并重写预览前缀', () => {
    const card = firstCard(
      buildCards({
        summary: '任务已归档',
        markdown: '全部完成',
        highlights: '归档结论',
        status: 'done',
        taskLabel: '优化卡片 (task-1)',
        taskArchived: true,
      }),
    );
    expect(card.header).toMatchObject({
      template: 'grey',
      subtitle: { content: '优化卡片 (task-1)' },
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: '已结束' }, color: 'neutral' },
      ],
    });
    expect((card.config as { summary?: { content: string } }).summary?.content).toBe(
      '[已结束] 任务已归档 · 优化卡片 (task-1)',
    );
    expect((card.body as { elements: Array<Record<string, unknown>> }).elements[0]).toMatchObject({
      tag: 'column_set',
      background_style: 'grey-50',
    });
  });

  it('table 挂在 body 根节点、支持 tag 自动配色、≥4 列自动宽屏且超 28KB 按行拆卡', () => {
    const wideTable = {
      columns: [
        { key: 'id', title: '编号' },
        { key: 'name', title: '模块' },
        { key: 'count', title: '数量', type: 'number' as const },
        { key: 'state', title: '状态', type: 'tag' as const },
      ],
      rows: [
        { id: '1', name: 'P6', count: 3, state: '完成' },
        { id: '2', name: 'P4', count: 5, state: '失败' },
      ],
    };
    const card = firstCard(buildCards({ summary: '总览', markdown: '', table: wideTable }));
    expect((card.config as { width_mode?: string }).width_mode).toBe('fill');
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(elements[0]).toMatchObject({
      tag: 'table',
      page_size: 10,
      rows: [
        { id: '1', name: 'P6', count: 3, state: [{ text: '完成', color: 'green' }] },
        { id: '2', name: 'P4', count: 5, state: [{ text: '失败', color: 'red' }] },
      ],
    });

    const bigRows = Array.from({ length: 40 }, (_, i) => ({
      id: String(i),
      detail: '长单元格内容'.repeat(120),
    }));
    const cards = buildCards({
      summary: '超大表',
      markdown: '',
      table: {
        columns: [
          { key: 'id', title: 'ID' },
          { key: 'detail', title: '详情' },
        ],
        rows: bigRows,
      },
    });
    expect(cards.length).toBeGreaterThan(1);
    for (const c of cards) {
      expect(Buffer.byteLength(JSON.stringify(c), 'utf8')).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
    }
    const totalRows = cards.reduce(
      (sum, c) =>
        sum +
        ((c.body as { elements: Array<{ rows?: unknown[] }> }).elements[0]?.rows?.length ?? 0),
      0,
    );
    expect(totalRows).toBe(40);
  });

  it('tableToMarkdown 生成标准 Markdown 管道表并转义管道符与换行', () => {
    const md = tableToMarkdown({
      columns: [
        { key: 'k', title: '列A' },
        { key: 'v', title: '列B' },
      ],
      rows: [{ k: 'a|b', v: '行1\n行2' }],
    });
    expect(md).toBe('| 列A | 列B |\n| --- | --- |\n| a\\|b | 行1 行2 |');
  });

  it('带任务名时写进副标题，不带时没有副标题', () => {
    const withTask = firstCard(
      buildCards({ summary: 's', markdown: 'm', taskLabel: '修复 (task-1)' }),
    );
    expect((withTask.header as { subtitle?: { content: string } }).subtitle?.content).toBe(
      '修复 (task-1)',
    );
    const without = firstCard(buildCards({ summary: 's', markdown: 'm' }));
    expect((without.header as { subtitle?: unknown }).subtitle).toBeUndefined();
  });

  it('总结压成单行并限长', () => {
    const card = firstCard(
      buildCards({ summary: `第一行\n第二行 ${'长'.repeat(300)}`, markdown: 'm' }),
    );
    const title = (card.header as { title: { content: string } }).title.content;
    expect(title.includes('\n')).toBe(false);
    expect(title.length).toBeLessThanOrEqual(200);
  });

  it('超长内容在段落边界拆成多张，每张不超过上限，拼回后无损，标题带序号', () => {
    const paragraphs = Array.from({ length: 80 }, (_, i) => `段落${i}：${'内容'.repeat(300)}`);
    const markdown = paragraphs.join('\n\n');
    const cards = buildCards({ summary: '报告', markdown, taskLabel: 'T (task-1)' });
    expect(cards.length).toBeGreaterThan(1);
    for (const [index, card] of cards.entries()) {
      expect(bytes(card)).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
      expect((card.header as { title: { content: string } }).title.content).toBe(
        `报告（${index + 1}/${cards.length}）`,
      );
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
