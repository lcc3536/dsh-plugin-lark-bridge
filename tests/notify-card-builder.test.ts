// 极简正交 Card 2.0 构建器测试：4 个正交字段任意组合、所有非空 text 统一默认展开可收起、无冗余图标、无 <hr> 遥测合体、推送预览与 28KB 分卡。
import { describe, expect, it } from 'vitest';

import {
  buildCards,
  CARD_BYTE_LIMIT,
  cardIndexSummaryOf,
  isNotifyStatus,
  NOTIFY_STATUSES,
  titleLine,
} from '../src/notify-card.ts';

interface CardHeader {
  title: { tag: string; content: string };
  template: string;
  icon?: unknown;
  text_tag_list?: Array<{ tag: string; text: { content: string }; color: string }>;
}

interface CardBody {
  padding: string;
  vertical_spacing: string;
  elements: Array<Record<string, unknown>>;
}

interface BuiltCard {
  schema: string;
  config: { summary: { content: string } };
  header?: CardHeader;
  body: CardBody;
}

/** 构造预期的顶层一键完全收起/展开面板结构。 */
function expectedRootPanel(
  innerElements: readonly Record<string, unknown>[],
  pageSuffix = '',
): Record<string, unknown> {
  return {
    tag: 'collapsible_panel',
    expanded: true,
    padding: '2px 0px 2px 0px',
    header: {
      padding: '2px 0px 2px 0px',
      title: {
        tag: 'markdown',
        content: `<font color='grey'>收起 / 展开全部内容${pageSuffix}</font>`,
        text_size: 'notation',
      },
    },
    elements: [...innerElements],
  };
}

/** 读取顶层总控收起面板内部元素列表。 */
function rootInnerElements(card: BuiltCard | undefined): Array<Record<string, unknown>> {
  expect(card?.body.elements).toHaveLength(1);
  const root = card?.body.elements[0] as {
    tag?: string;
    expanded?: boolean;
    border?: unknown;
    elements?: Array<Record<string, unknown>>;
  };
  expect(root.tag).toBe('collapsible_panel');
  expect(root.expanded).toBe(true);
  expect(root.border).toBeUndefined();
  return root.elements ?? [];
}

describe('buildCards', () => {
  it('无 title 且无 status：无 header 紧凑极简卡，内容包入顶层一键收起面板，config.summary 自动提取首句', () => {
    const cards = buildCards({
      text: '## 核心结论\n\n已修复竞态，[详情](https://example.com) 见日志。',
    }) as unknown as BuiltCard[];
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.schema).toBe('2.0');
    expect(card.header).toBeUndefined();
    expect(card.body.padding).toBe('10px 12px 10px 12px');
    expect(card.body.vertical_spacing).toBe('6px');
    expect(card.body.elements).toEqual([
      expectedRootPanel([
        {
          tag: 'markdown',
          content: '## 核心结论\n\n已修复竞态，[详情](https://example.com) 见日志。',
        },
      ]),
    ]);
    expect(card.config.summary.content).toBe('核心结论 已修复竞态，详情 见日志。');
  });

  it('仅 title 无 status：中性素白 default 顶栏、无图标、无胶囊，清洗 title 残留 Markdown 符号', () => {
    const cards = buildCards({
      title: '## **发布就绪**\n第二行',
      text: '全部单测已通过。',
    }) as unknown as BuiltCard[];
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.header).toEqual({
      title: { tag: 'plain_text', content: '发布就绪' },
      template: 'default',
    });
    expect(card.header?.icon).toBeUndefined();
    expect(card.header?.text_tag_list).toBeUndefined();
    expect(card.body.padding).toBe('12px 12px 12px 12px');
    expect(card.config.summary.content).toBe('发布就绪');
  });

  it('仅 status 无 title：以状态文案作标题并语义变色，不重复挂同名胶囊，config.summary 附正文首句', () => {
    const cards = buildCards({
      status: 'done',
      text: '已完成重构与测试。',
    }) as unknown as BuiltCard[];
    const card = cards[0]!;
    expect(card.header).toEqual({
      title: { tag: 'plain_text', content: '已完成' },
      template: 'green',
    });
    expect(card.header?.icon).toBeUndefined();
    expect(card.header?.text_tag_list).toBeUndefined();
    expect(card.config.summary.content).toBe('[已完成] 已完成重构与测试。');
  });

  it('title + status（4 种语义状态 + archived 终态）：语义变色顶栏 + 单胶囊 + 零冗余图标', () => {
    const cases: Array<{
      input: Parameters<typeof buildCards>[0];
      template: string;
      tagText: string;
      tagColor: string;
      preview: string;
    }> = [
      {
        input: { title: '正在构建', text: '进度 50%', status: 'progress' },
        template: 'blue',
        tagText: '进展',
        tagColor: 'blue',
        preview: '[进展] 正在构建',
      },
      {
        input: { title: '编译通过', text: '全部通过', status: 'done', workerTitle: '登录重构' },
        template: 'green',
        tagText: '已完成',
        tagColor: 'green',
        preview: '[已完成] 编译通过 · 登录重构',
      },
      {
        input: { title: '是否覆盖线上配置', text: '请确认', status: 'question' },
        template: 'orange',
        tagText: '待确认',
        tagColor: 'orange',
        preview: '[待确认] 是否覆盖线上配置',
      },
      {
        input: { title: '单测失败', text: '报错详情', status: 'error' },
        template: 'red',
        tagText: '异常',
        tagColor: 'red',
        preview: '[异常] 单测失败',
      },
      {
        input: {
          title: '任务已结束',
          text: '归档回顾',
          status: 'done',
          workerTitle: '登录重构',
          workerArchived: true,
        },
        template: 'grey',
        tagText: '已结束',
        tagColor: 'neutral',
        preview: '[已结束] 任务已结束 · 登录重构',
      },
    ];

    for (const item of cases) {
      const [card] = buildCards(item.input) as unknown as BuiltCard[];
      expect(card?.header?.template).toBe(item.template);
      expect(card?.header?.icon).toBeUndefined();
      expect(card?.header?.text_tag_list).toEqual([
        {
          tag: 'text_tag',
          text: { tag: 'plain_text', content: item.tagText },
          color: item.tagColor,
        },
      ]);
      expect(card?.config.summary.content).toBe(item.preview);
    }

    // 显式 title 与状态文案同名时不重复挂胶囊
    const [deduped] = buildCards({
      title: '已完成',
      status: 'done',
      text: 'ok',
    }) as unknown as BuiltCard[];
    expect(deduped?.header?.text_tag_list).toBeUndefined();
  });

  it('顶层一键完全收起面板内直接铺开正文与无灰框 Notion Toggle 抽屉，可自由组合', () => {
    const [card] = buildCards({
      text: '先说结论：一切正常。',
      sections: [
        { title: '## 改动清单', content: '- `src/a.ts`' },
        { title: '日志片段', content: '```ts\nconsole.log(1)\n```', expanded: true },
      ],
    }) as unknown as BuiltCard[];

    const inner = rootInnerElements(card);
    expect(inner).toHaveLength(3);
    expect(inner[0]).toEqual({ tag: 'markdown', content: '先说结论：一切正常。' });
    const firstPanel = inner[1] as Record<string, unknown>;
    expect(firstPanel['tag']).toBe('collapsible_panel');
    expect(firstPanel['expanded']).toBe(false);
    expect(firstPanel['border']).toBeUndefined();
    expect(firstPanel['header']).toEqual({
      padding: '4px 2px 4px 2px',
      title: { tag: 'plain_text', content: '改动清单' },
    });
    const secondPanel = inner[2] as Record<string, unknown>;
    expect(secondPanel['expanded']).toBe(true);
    expect(secondPanel['border']).toBeUndefined();

    // 仅传 sections 不传 text 也能正常渲染且 config.summary 兜底取抽屉标题
    const [sectionsOnly] = buildCards({
      sections: [{ title: '排查记录', content: '详细内容' }],
    }) as unknown as BuiltCard[];
    expect(rootInnerElements(sectionsOnly)).toHaveLength(1);
    expect(sectionsOnly?.config.summary.content).toBe('排查记录');

    // 空标题/空内容兜底分支
    const [emptyCard] = buildCards({}) as unknown as BuiltCard[];
    expect(emptyCard?.body.elements).toEqual([{ tag: 'markdown', content: '' }]);
    expect(emptyCard?.config.summary.content).toBe('通知');
  });

  it('无论短文还是长文，整张卡片全部内容统一包入顶层默认展开一键收起面板（零魔法阈值）', () => {
    for (const sample of ['好', '收到，马上处理。', '字'.repeat(500)]) {
      const [card] = buildCards({ text: sample }) as unknown as BuiltCard[];
      expect(card?.body.elements).toEqual([
        expectedRootPanel([{ tag: 'markdown', content: sample }]),
      ]);
      expect(card?.body.elements[0]?.['border']).toBeUndefined();
    }
  });

  it('底部零 <hr>：异常橙字与遥测详情均在顶层总控收起面板内，收起后只剩卡片标题', () => {
    const [withDetails] = buildCards({
      title: '完成登录重构',
      text: '已修复竞态',
      status: 'done',
      metrics: {
        primaryLine: 'gemini-4-neon · 18.4k/2.1k · 92% cache · ¥0.12 · 14.2s',
        workerLine: 'worker-1 · 第 2 轮 · 6 steps · ctx 34% · 累计 ¥0.48 · 待命',
        anomalies: ['⚡ 本轮已触发上下文压缩'],
        detailsMarkdown: '- **耗时拆分**：LLM 10s · Tool 4.2s',
      },
    }) as unknown as BuiltCard[];

    const els = rootInnerElements(withDetails);
    expect(els.some((el) => el['tag'] === 'hr')).toBe(false);
    expect(els).toHaveLength(3);
    expect(els[0]).toEqual({ tag: 'markdown', content: '已修复竞态' });
    expect(els[1]).toEqual({
      tag: 'markdown',
      content: "<font color='orange'>⚡ 本轮已触发上下文压缩</font>",
      text_size: 'notation',
    });
    expect(els[2]).toEqual({
      tag: 'collapsible_panel',
      expanded: false,
      padding: '2px 0px 0px 0px',
      header: {
        padding: '2px 0px 2px 0px',
        title: {
          tag: 'markdown',
          content:
            "<font color='grey'>gemini-4-neon · 18.4k/2.1k · 92% cache · ¥0.12 · 14.2s\nworker-1 · 第 2 轮 · 6 steps · ctx 34% · 累计 ¥0.48 · 待命</font>",
          text_size: 'notation',
        },
      },
      elements: [
        {
          tag: 'markdown',
          content: '- **耗时拆分**：LLM 10s · Tool 4.2s',
          text_size: 'notation',
        },
      ],
    });

    // 无 detailsMarkdown 时退化为纯灰字 notation（同样包在顶层总控面板内且无 <hr>）
    const [plainMetrics] = buildCards({
      text: '收到',
      metrics: {
        primaryLine: 'dispatch · gemini-4-neon · 1.2s',
        anomalies: [],
      },
    }) as unknown as BuiltCard[];
    expect(plainMetrics!.body.elements).toEqual([
      expectedRootPanel([
        { tag: 'markdown', content: '收到' },
        {
          tag: 'markdown',
          content: "<font color='grey'>dispatch · gemini-4-neon · 1.2s</font>",
          text_size: 'notation',
        },
      ]),
    ]);
  });

  it('标题压成单行并限长，兼容旧字段 summary 与 markdown', () => {
    const [card] = buildCards({
      summary: `${'标'.repeat(250)}`,
      markdown: '旧正文',
    }) as unknown as BuiltCard[];
    expect(card?.header?.title.content.length).toBe(200);
    expect(card?.header?.title.content.endsWith('…')).toBe(true);
    expect(rootInnerElements(card)).toEqual([{ tag: 'markdown', content: '旧正文' }]);
  });

  it('cardIndexSummaryOf 优先取显式标题，其次取正文/抽屉摘要，再其次取状态标签或兜底', () => {
    expect(cardIndexSummaryOf({ title: '发布报告', text: '正文' })).toBe('发布报告');
    expect(cardIndexSummaryOf({ text: '```ts\nconst a = 1\n```\n**已完成**检查' })).toBe(
      'const a = 1 已完成检查',
    );
    expect(cardIndexSummaryOf({ sections: [{ title: ' ', content: '抽屉正文' }] })).toBe(
      '抽屉正文',
    );
    expect(cardIndexSummaryOf({ status: 'question' })).toBe('待确认');
    expect(cardIndexSummaryOf({})).toBe('通知');
  });

  it('超长正文与超长抽屉自动在段落/行/字符边界拆成多张，每张不超过 28KB，仅末页附 metrics', () => {
    const paragraph = '这是一段足够长的说明文字，用来触发超过卡片体积上限后的自动拆卡。'.repeat(20);
    const longText = Array.from({ length: 40 }, (_, i) => `第${i + 1}段：${paragraph}`).join(
      '\n\n',
    );
    const metrics = {
      primaryLine: 'gemini-4-neon · 10k/2k · ¥0.05 · 3.0s',
      anomalies: [] as string[],
    };
    const cards = buildCards({
      title: '长报告',
      text: longText,
      metrics,
    }) as unknown as BuiltCard[];
    expect(cards.length).toBeGreaterThan(1);
    for (const [index, card] of cards.entries()) {
      expect(Buffer.byteLength(JSON.stringify(card), 'utf8')).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
      expect(card.header?.title.content).toBe(`长报告（${index + 1}/${cards.length}）`);
      const hasMetrics = JSON.stringify(card.body.elements).includes(metrics.primaryLine);
      expect(hasMetrics).toBe(index === cards.length - 1);
    }

    // 超长抽屉（无 header）拆成多页时保持不超过上限，且在总控面板与 config.summary 附带（1/N）分页序号
    const hugeSectionCards = buildCards({
      sections: [{ title: '超长日志', content: `${'A'.repeat(20_000)}\n${'B'.repeat(20_000)}` }],
    }) as unknown as BuiltCard[];
    expect(hugeSectionCards.length).toBeGreaterThan(1);
    for (const [index, card] of hugeSectionCards.entries()) {
      expect(card.header).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(card), 'utf8')).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
      expect(card.config.summary.content).toContain(`（${index + 1}/${hugeSectionCards.length}）`);
      const firstHeader = card.body.elements[0]?.['header'] as
        | { title?: { content?: string } }
        | undefined;
      expect(firstHeader?.title?.content).toBe(
        `<font color='grey'>收起 / 展开全部内容（${index + 1}/${hugeSectionCards.length}）</font>`,
      );
    }

    // 极端超大 metrics.detailsMarkdown 安全截断，确保末页依然不超 28KB 上限
    const hugeDetailsCards = buildCards({
      title: '超大遥测详情验证',
      text: '字'.repeat(12_000),
      metrics: {
        primaryLine: 'gemini-4-neon · 10k/2k · ¥0.05 · 3.0s',
        anomalies: [],
        detailsMarkdown: `- 文件：${'src/long-path.ts '.repeat(2_000)}`,
      },
    }) as unknown as BuiltCard[];
    expect(hugeDetailsCards.length).toBeGreaterThan(1);
    for (const card of hugeDetailsCards) {
      expect(Buffer.byteLength(JSON.stringify(card), 'utf8')).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
    }
    const lastElements = rootInnerElements(hugeDetailsCards.at(-1));
    const detailsPanel = lastElements.at(-1) as {
      elements?: Array<{ content?: string }>;
    };
    expect(detailsPanel.elements?.[0]?.content).toContain('…（更多详情请见 Web GUI）');

    // 单行无换行超长字符拆分 + 引号换行转义膨胀计入上限
    const singleLongLine = '字'.repeat(12_000);
    const charSplitCards = buildCards({ text: singleLongLine }) as unknown as BuiltCard[];
    expect(charSplitCards.length).toBeGreaterThan(1);
    const rejoined = charSplitCards
      .flatMap((c) =>
        c.body.elements.map((e) => {
          const inner = (e['elements'] as Array<{ content?: string }> | undefined)?.[0]?.content;
          return String(inner ?? e['content'] ?? '');
        }),
      )
      .join('');
    expect(rejoined).toBe(singleLongLine);

    const escapedCards = buildCards({ text: '"\n'.repeat(10_000) }) as unknown as BuiltCard[];
    expect(escapedCards.length).toBeGreaterThan(1);
    for (const card of escapedCards) {
      expect(Buffer.byteLength(JSON.stringify(card), 'utf8')).toBeLessThanOrEqual(CARD_BYTE_LIMIT);
    }
  });

  it('isNotifyStatus 与 NOTIFY_STATUSES 精确对应 4 种语义状态', () => {
    expect(NOTIFY_STATUSES).toEqual(['progress', 'done', 'question', 'error']);
    expect(isNotifyStatus('done')).toBe(true);
    expect(isNotifyStatus('info')).toBe(false);
    expect(isNotifyStatus(123)).toBe(false);
  });
});

describe('titleLine', () => {
  it('取第一个非空行并剥离前导标题标记与首尾空白', () => {
    expect(titleLine('  \n\n## **核心结论**\n正文')).toBe('核心结论');
    expect(titleLine('   \n  \t  ')).toBe('');
  });
});
