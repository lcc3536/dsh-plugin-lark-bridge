/**
 * 飞书通知卡片：极简 Card 2.0 构建器。
 * - 支持 6 态配色与单胶囊（info / progress / done / question / error + archived）；
 * - summary 有就写、没有就不写（纯 info 且未归档时渲染无 header 极简卡片，非 info/archived 仅以状态文案作标题）；
 * - 底部支持纯逻辑采集的极简灰字运行脚注、异常高亮行与默认收起的「执行详情」抽屉；
 * - 正文按最高级标题平铺拆抽屉且默认收起；多章节时外层包一层默认展开的「全部内容」总折叠面板，方便看完后一键完全收起；
 *   超过单卡字节上限时按块/段落边界拆成多张。
 * 导出 NOTIFY_STATUSES、NotifyStatus、isNotifyStatus、CARD_BYTE_LIMIT、MASTER_PANEL_TITLE、EXECUTION_DETAILS_PANEL_TITLE、CardInput、titleLine 与 buildCards。
 */
import { cleanTitleLine, type MarkdownSection, sliceMarkdownForCard } from './markdown-slice.ts';
import type { NotifyMetricsBlock } from './turn-metrics.ts';

/** 单张卡片 JSON 的字节上限；飞书为 30 KB，留出转义膨胀的余量。 */
export const CARD_BYTE_LIMIT = 28_000;

/** 多章节卡片外层总折叠面板的标题（默认展开，看完后可一键完全收起整条内容）。 */
export const MASTER_PANEL_TITLE = '全部内容';

/** 卡片底部默认收起的执行详情抽屉标题。 */
export const EXECUTION_DETAILS_PANEL_TITLE = '执行详情';

/** 通知语义状态枚举。 */
export const NOTIFY_STATUSES = ['info', 'progress', 'done', 'question', 'error'] as const;

/** 通知语义状态。 */
export type NotifyStatus = (typeof NOTIFY_STATUSES)[number];

/** 判断值是否为合法的通知语义状态。 */
export function isNotifyStatus(value: unknown): value is NotifyStatus {
  return typeof value === 'string' && (NOTIFY_STATUSES as readonly string[]).includes(value);
}

/** 总结句的最大字符数。 */
const SUMMARY_MAX_CHARS = 200;

/** 会话列表 / 推送预览 `config.summary` 的最大字符数。 */
const PREVIEW_MAX_CHARS = 100;

/** 状态对应的 Card 2.0 视觉主题。 */
interface StatusTheme {
  readonly template: string;
  readonly icon: string;
  readonly tagText?: string;
  readonly tagColor?: string;
  readonly summaryPrefix?: string;
}

/** 五种语义状态到飞书 Card 2.0 主题、图标与单胶囊的确定性映射。 */
const STATUS_THEMES: Record<NotifyStatus, StatusTheme> = {
  info: {
    template: 'wathet',
    icon: 'info_outlined',
  },
  progress: {
    template: 'blue',
    icon: 'time_outlined',
    tagText: '进展',
    tagColor: 'blue',
    summaryPrefix: '[进展]',
  },
  done: {
    template: 'green',
    icon: 'done_outlined',
    tagText: '已完成',
    tagColor: 'green',
    summaryPrefix: '[已完成]',
  },
  question: {
    template: 'orange',
    icon: 'warning_outlined',
    tagText: '待确认',
    tagColor: 'orange',
    summaryPrefix: '[待确认]',
  },
  error: {
    template: 'red',
    icon: 'close_outlined',
    tagText: '异常',
    tagColor: 'red',
    summaryPrefix: '[异常]',
  },
};

/** 卡片输入。 */
export interface CardInput {
  /** 可选的一句总结，常显在顶栏标题；省略时不硬抠正文首行。 */
  readonly summary?: string;
  /** 完整 Markdown。 */
  readonly markdown: string;
  /** 通知语义状态；缺省按 info 处理。 */
  readonly status?: NotifyStatus;
  /** 关联 Worker 的纯名称（仅用于会话列表 / 推送预览 `config.summary`，不重复印在正文底部）。 */
  readonly workerTitle?: string;
  /** 关联 Worker 是否已归档；为 true 时接管为灰色终态主题并仅显示单个「已结束」胶囊。 */
  readonly workerArchived?: boolean;
  /** 正文直接铺开、不加折叠面板；默认走按标题级别平铺折叠（多章节外包一层总折叠）。 */
  readonly plain?: boolean;
  /** 可选的确定性运行指标脚注、异常高亮与可折叠执行详情抽屉。 */
  readonly metrics?: NotifyMetricsBlock;
}

/** 取第一个非空行并清洗前导 `#` / `>` / 成对加粗。 */
export function titleLine(markdown: string): string {
  return cleanTitleLine(markdown);
}

/** 单行化并限制最大长度。 */
function oneLine(text: string, maxChars = SUMMARY_MAX_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

/** 构造飞书会话列表与系统推送预览文本。 */
function previewSummaryOf(
  headerTitle: string | undefined,
  workerTitle: string | undefined,
  theme: StatusTheme,
): string {
  const parts: string[] = [];
  if (theme.summaryPrefix !== undefined) parts.push(theme.summaryPrefix);
  if (headerTitle !== undefined && headerTitle !== theme.tagText) parts.push(headerTitle);
  const head = parts.join(' ');
  const cleanWorker = workerTitle?.trim() || undefined;
  if (head !== '' && cleanWorker !== undefined) {
    return oneLine(`${head} · ${cleanWorker}`, PREVIEW_MAX_CHARS);
  }
  return oneLine(head || cleanWorker || '通知', PREVIEW_MAX_CHARS);
}

/** 构造卡片底部确定性运行指标脚注、异常高亮与可折叠「执行详情」抽屉。 */
function metricsFooterElements(metrics: NotifyMetricsBlock | undefined): Record<string, unknown>[] {
  if (metrics === undefined) return [];
  const items: Record<string, unknown>[] = [{ tag: 'hr' }];
  if (metrics.anomalies.length > 0) {
    items.push({
      tag: 'markdown',
      content: `<font color='orange'>${metrics.anomalies.join(' · ')}</font>`,
      text_size: 'notation',
    });
  }
  const footerLines =
    metrics.workerLine === undefined
      ? metrics.primaryLine
      : `${metrics.primaryLine}\n${metrics.workerLine}`;
  items.push({
    tag: 'markdown',
    content: `<font color='grey'>${footerLines}</font>`,
    text_size: 'notation',
  });
  if (metrics.detailsMarkdown !== undefined) {
    items.push({
      tag: 'collapsible_panel',
      expanded: false,
      padding: '6px 10px 6px 10px',
      border: { color: 'grey', corner_radius: '6px' },
      header: { title: { tag: 'plain_text', content: EXECUTION_DETAILS_PANEL_TITLE } },
      elements: [{ tag: 'markdown', content: metrics.detailsMarkdown, text_size: 'notation' }],
    });
  }
  return items;
}

/** 构造单个命名折叠面板。 */
function panelOf(section: MarkdownSection): Record<string, unknown> {
  return {
    tag: 'collapsible_panel',
    expanded: section.expanded,
    padding: '8px 12px 8px 12px',
    border: { color: 'grey', corner_radius: '8px' },
    header: { title: { tag: 'plain_text', content: section.title } },
    elements: [{ tag: 'markdown', content: section.content }],
  };
}

/** 构造多章节外层总折叠面板（默认展开、无外框，方便看完后一键完全收起整条内容）。 */
function masterPanelOf(children: readonly Record<string, unknown>[]): Record<string, unknown> {
  return {
    tag: 'collapsible_panel',
    expanded: true,
    padding: '4px 0px 0px 0px',
    vertical_spacing: '8px',
    header: { title: { tag: 'plain_text', content: MASTER_PANEL_TITLE } },
    elements: [...children],
  };
}

/** 仅在多章节折叠卡片模式且单页含 2 个及以上子抽屉时，外包一层总折叠面板。 */
function wrapPageElements(
  pageElements: readonly Record<string, unknown>[],
  wrapMultiple: boolean,
): readonly Record<string, unknown>[] {
  return wrapMultiple && pageElements.length >= 2 ? [masterPanelOf(pageElements)] : pageElements;
}

/** 生成一张完整 Card 2.0 对象；`headerTitle` 为 undefined 时渲染无 `header` 极简卡片。 */
function cardWithElements(
  headerTitle: string | undefined,
  workerTitle: string | undefined,
  theme: StatusTheme,
  elements: readonly Record<string, unknown>[],
  metrics?: NotifyMetricsBlock,
): Record<string, unknown> {
  const tags: Array<Record<string, unknown>> = [];
  if (theme.tagText !== undefined) {
    tags.push({
      tag: 'text_tag',
      text: { tag: 'plain_text', content: theme.tagText },
      color: theme.tagColor,
    });
  }
  const footer = metricsFooterElements(metrics);
  const bodyElements = footer.length === 0 ? [...elements] : [...elements, ...footer];
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: { content: previewSummaryOf(headerTitle, workerTitle, theme) },
    },
    ...(headerTitle === undefined
      ? {}
      : {
          header: {
            title: { tag: 'plain_text', content: headerTitle },
            template: theme.template,
            icon: { tag: 'standard_icon', token: theme.icon },
            ...(tags.length === 0 ? {} : { text_tag_list: tags }),
          },
        }),
    body: {
      direction: 'vertical',
      padding: '12px 12px 20px 12px',
      vertical_spacing: '8px',
      elements: bodyElements,
    },
  };
}

/** 计算序列化后的 UTF-8 字节数。 */
function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** 一段文本放进 JSON 字符串后占用的字节数（不含引号）。 */
function encodedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), 'utf8') - 2;
}

/** 按码点切分一段文本，使每片编码后不超过预算。 */
function splitByBudget(text: string, budget: number): string[] {
  const pieces: string[] = [];
  let current = '';
  for (const char of text) {
    if (current !== '' && encodedBytes(current + char) > budget) {
      pieces.push(current);
      current = '';
    }
    current += char;
  }
  if (current !== '') pieces.push(current);
  return pieces;
}

/** 把超过预算的段落先按行、再按字符切成不超预算的片。 */
function splitParagraph(paragraph: string, budget: number): string[] {
  const pieces: string[] = [];
  let current = '';
  for (const line of paragraph.split('\n')) {
    const candidate = current === '' ? line : `${current}\n${line}`;
    if (encodedBytes(candidate) <= budget) {
      current = candidate;
      continue;
    }
    if (current !== '') pieces.push(current);
    if (encodedBytes(line) <= budget) {
      current = line;
    } else {
      const parts = splitByBudget(line, budget);
      current = parts.pop() ?? '';
      pieces.push(...parts);
    }
  }
  if (current !== '') pieces.push(current);
  return pieces;
}

/** 在段落边界贪心装箱，返回每片不超过预算的 Markdown。 */
function pack(markdown: string, budget: number): string[] {
  const paragraphs = markdown
    .split(/\n{2,}/)
    .flatMap((paragraph) =>
      encodedBytes(paragraph) <= budget ? [paragraph] : splitParagraph(paragraph, budget),
    );
  const chunks: string[] = [];
  let current = '';
  for (const paragraph of paragraphs) {
    const candidate = current === '' ? paragraph : `${current}\n\n${paragraph}`;
    if (current !== '' && encodedBytes(candidate) > budget) {
      chunks.push(current);
      current = paragraph;
    } else {
      current = candidate;
    }
  }
  if (current !== '') chunks.push(current);
  return chunks.length === 0 ? [''] : chunks;
}

/** 把超预算的单个大块（直出/折叠段）拆成若干不超预算的小块。 */
function splitOversizedElement(
  element: Record<string, unknown>,
  shellBytes: number,
): Record<string, unknown>[] {
  const tag = element['tag'];
  if (tag === 'markdown' && typeof element['content'] === 'string') {
    const overhead = jsonBytes({ tag: 'markdown', content: '' });
    const budget = Math.max(1000, CARD_BYTE_LIMIT - shellBytes - overhead);
    return pack(element['content'], budget).map((chunk) => ({ tag: 'markdown', content: chunk }));
  }
  if (tag === 'collapsible_panel') {
    const header = element['header'] as { title?: { content?: string } } | undefined;
    const title = header?.title?.content ?? '';
    const expanded = element['expanded'] === true;
    const inner =
      (element['elements'] as Array<{ content?: string }> | undefined)?.[0]?.content ?? '';
    const overhead = jsonBytes(panelOf({ title, content: '', expanded }));
    const budget = Math.max(1000, CARD_BYTE_LIMIT - shellBytes - overhead);
    return pack(inner, budget).map((chunk) => panelOf({ title, content: chunk, expanded }));
  }
  return [element];
}

/** 按元素边界贪心分卡，确保每张卡片序列化后都不超过 CARD_BYTE_LIMIT。 */
function paginateElements(
  headerTitle: string | undefined,
  workerTitle: string | undefined,
  theme: StatusTheme,
  elements: readonly Record<string, unknown>[],
  wrapMultiple: boolean,
  metrics?: NotifyMetricsBlock,
): Record<string, unknown>[] {
  // 优先尝试单张卡片直接装下（绝大多数正常通知走此快路径）。
  const single = cardWithElements(
    headerTitle,
    workerTitle,
    theme,
    wrapPageElements(elements, wrapMultiple),
    metrics,
  );
  if (jsonBytes(single) <= CARD_BYTE_LIMIT) return [single];

  const numberedTitle = headerTitle === undefined ? undefined : `${headerTitle}（999/999）`;
  const shellBytes = jsonBytes(
    cardWithElements(
      numberedTitle,
      workerTitle,
      theme,
      wrapMultiple ? [masterPanelOf([])] : [],
      metrics,
    ),
  );
  const normalized = elements.flatMap((element) =>
    shellBytes + jsonBytes(element) <= CARD_BYTE_LIMIT
      ? [element]
      : splitOversizedElement(element, shellBytes),
  );

  const pages: Record<string, unknown>[][] = [];
  let current: Record<string, unknown>[] = [];
  for (const element of normalized) {
    const candidate = [...current, element];
    if (
      current.length > 0 &&
      jsonBytes(
        cardWithElements(
          numberedTitle,
          workerTitle,
          theme,
          wrapPageElements(candidate, wrapMultiple),
          metrics,
        ),
      ) > CARD_BYTE_LIMIT
    ) {
      pages.push(current);
      current = [element];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) pages.push(current);

  return pages.map((pageElements, index) =>
    cardWithElements(
      headerTitle === undefined
        ? undefined
        : pages.length === 1
          ? headerTitle
          : `${headerTitle}（${index + 1}/${pages.length}）`,
      workerTitle,
      theme,
      wrapPageElements(pageElements, wrapMultiple),
      index === pages.length - 1 ? metrics : undefined,
    ),
  );
}

/**
 * 生成通知卡片；内容超过单张上限时在块/段落边界拆成多张，有标题时附序号。
 * @param input - 可选总结句、完整 Markdown、可选语义状态、Worker 元信息与运行指标。
 * @returns 按发送顺序排列的卡片对象，每张编码后不超过 CARD_BYTE_LIMIT。
 */
export function buildCards(input: CardInput): Record<string, unknown>[] {
  const baseTheme = STATUS_THEMES[input.status ?? 'info'];
  const theme: StatusTheme =
    input.workerArchived === true
      ? {
          ...baseTheme,
          template: 'grey',
          tagText: '已结束',
          tagColor: 'neutral',
          summaryPrefix: '[已结束]',
        }
      : baseTheme;

  // summary 有就写（清洗残留 Markdown 符号）；没有就不写：
  // 纯 info 且未归档 → 无 header 极简卡片；非 info 或 archived → 顶栏仅以状态文案作精简标题。
  const cleanedSummary =
    input.summary !== undefined && input.summary.trim() !== ''
      ? oneLine(cleanTitleLine(input.summary))
      : '';
  const headerTitle: string | undefined = cleanedSummary !== '' ? cleanedSummary : theme.tagText;

  const plain = input.plain === true;

  // plain 模式（超长文本兜底）：正文按段落原样铺开，不做折叠切片。
  if (plain) {
    const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: input.markdown }];
    return paginateElements(headerTitle, input.workerTitle, theme, elements, false, input.metrics);
  }

  // 极简卡片模式：正文按最高级标题平铺拆抽屉且默认收起；≥2 节时外包一层默认展开的「全部内容」总折叠面板。
  const elements: Record<string, unknown>[] = [];
  if (input.markdown.trim() !== '') {
    const sliced = sliceMarkdownForCard(input.markdown);
    for (const section of sliced.sections) {
      elements.push(panelOf(section));
    }
  }

  if (elements.length === 0) {
    elements.push({ tag: 'markdown', content: '' });
  }

  return paginateElements(headerTitle, input.workerTitle, theme, elements, true, input.metrics);
}
