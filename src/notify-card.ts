/**
 * 飞书通知卡片：100% 极简正交 Card 2.0 构建器。
 * - 4 个严格正交的呈现层字段：`title`（顶栏标题）、`status`（语义变色与单胶囊，省略即中性素白 default）、
 *   `text`（默认展开且支持看完一键收起的主正文）、`sections`（平铺无框折叠抽屉）；
 * - 顶栏极简：去掉冗余图标，无 title 且无 status 时无 header（紧凑 padding），仅 status 无 title 时不重复挂同名胶囊；
 * - 底部零 `<hr>`：遥测灰字 `notation` 与「执行详情」合体为无框可展开热区，异常橙字仍独立常显；
 * - 自动构造 `config.summary` 推送预览与本地卡片索引摘要，超过 28KB 上限时自动按块/段落边界分卡。
 * 导出 NOTIFY_STATUSES、NotifyStatus、isNotifyStatus、CARD_BYTE_LIMIT、CardSection、CardInput、
 * titleLine、cardIndexSummaryOf 与 buildCards。
 */
import { cleanTitleLine } from './markdown-slice.ts';
import type { NotifyMetricsBlock } from './turn-metrics.ts';

/** 单张卡片 JSON 的字节上限；飞书为 30 KB，留出转义膨胀的余量。 */
export const CARD_BYTE_LIMIT = 28_000;

/** 通知语义状态枚举（省略时默认中性素白 `default`）。 */
export const NOTIFY_STATUSES = ['progress', 'done', 'question', 'error'] as const;

/** 通知语义状态。 */
export type NotifyStatus = (typeof NOTIFY_STATUSES)[number];

/** 判断值是否为合法的通知语义状态。 */
export function isNotifyStatus(value: unknown): value is NotifyStatus {
  return typeof value === 'string' && (NOTIFY_STATUSES as readonly string[]).includes(value);
}

/** 顶层一键收起/展开全部内容面板的极简提示文案。 */
const ROOT_COLLAPSE_PANEL_TITLE = '收起 / 展开全部内容';

/** 标题单行化的最大字符数。 */
const TITLE_MAX_CHARS = 200;

/** 会话列表 / 推送预览 `config.summary` 的最大字符数。 */
const PREVIEW_MAX_CHARS = 100;

/** 无顶栏标题时从正文抽取推送预览的最大字符数。 */
const PREVIEW_BODY_FALLBACK_CHARS = 60;

/** 本地卡片索引摘要的最大字符数。 */
const INDEX_SUMMARY_MAX_CHARS = 200;

/** 底部「执行详情」折叠区编码后的最大字节数，防止超大遥测详情撑爆 28KB 分卡预算。 */
const DETAILS_MAX_BYTES = 6_000;

/** 底部「执行详情」超长截断提示尾缀。 */
const DETAILS_TRUNCATED_SUFFIX = '\n\n…（更多详情请见 Web GUI）';

/** 状态对应的 Card 2.0 视觉主题。 */
interface StatusTheme {
  readonly template: string;
  readonly tagText?: string;
  readonly tagColor?: string;
  readonly summaryPrefix?: string;
}

/** 未传 status 时的默认中性素白主题。 */
const DEFAULT_THEME: StatusTheme = {
  template: 'default',
};

/** 四种语义状态到飞书 Card 2.0 顶栏变色与单胶囊的确定性映射（无冗余图标）。 */
const STATUS_THEMES: Record<NotifyStatus, StatusTheme> = {
  progress: {
    template: 'blue',
    tagText: '进展',
    tagColor: 'blue',
    summaryPrefix: '[进展]',
  },
  done: {
    template: 'green',
    tagText: '已完成',
    tagColor: 'green',
    summaryPrefix: '[已完成]',
  },
  question: {
    template: 'orange',
    tagText: '待确认',
    tagColor: 'orange',
    summaryPrefix: '[待确认]',
  },
  error: {
    template: 'red',
    tagText: '异常',
    tagColor: 'red',
    summaryPrefix: '[异常]',
  },
};

/** 已归档 Worker 的终态灰色主题。 */
const ARCHIVED_THEME: StatusTheme = {
  template: 'grey',
  tagText: '已结束',
  tagColor: 'neutral',
  summaryPrefix: '[已结束]',
};

/** 单个平铺无框折叠抽屉。 */
export interface CardSection {
  /** 抽屉标题。 */
  readonly title: string;
  /** 抽屉内 Markdown 正文。 */
  readonly content: string;
  /** 是否默认展开，默认 false（收起）。 */
  readonly expanded?: boolean;
}

/** 卡片输入（4 个正交呈现字段 + 可选确定性元信息）。 */
export interface CardInput {
  /** 可选顶栏标题文本；省略且无 status 且未归档时渲染无 header 极简卡片。 */
  readonly title?: string;
  /** 兼容旧字段名 summary；title 存在时优先取 title。 */
  readonly summary?: string;
  /** 默认展开且可一键收起的主正文 Markdown。 */
  readonly text?: string;
  /** 兼容旧字段名 markdown；text 存在时优先取 text。 */
  readonly markdown?: string;
  /** 可选折叠抽屉列表（Notion Toggle 风格平铺，无外层套娃与灰框）。 */
  readonly sections?: readonly CardSection[];
  /** 语义状态；省略时默认中性素白 default。 */
  readonly status?: NotifyStatus;
  /** 关联 Worker 的纯名称（用于会话列表 / 推送预览 `config.summary`）。 */
  readonly workerTitle?: string;
  /** 关联 Worker 是否已归档；为 true 时接管为灰色终态主题与「已结束」胶囊。 */
  readonly workerArchived?: boolean;
  /** 可选的确定性运行指标脚注、异常高亮与可展开执行详情。 */
  readonly metrics?: NotifyMetricsBlock;
}

/** 取第一个非空行并清洗前导 `#` / `>` / 成对加粗。 */
export function titleLine(markdown: string): string {
  return cleanTitleLine(markdown);
}

/** 单行化并限制最大长度。 */
function oneLine(text: string, maxChars = TITLE_MAX_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

/** 从 Markdown 正文抽取清洗后的单行纯文本摘要，用于推送预览与本地索引兜底。 */
function plainBodyExcerpt(markdown: string, maxChars: number): string {
  const stripped = markdown
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1')
    .replace(/~~~[^\n]*\n?([\s\S]*?)~~~/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1');
  return oneLine(stripped, maxChars);
}

/** 从正文或首个抽屉提取兜底文本摘要。 */
function fallbackExcerptOf(
  bodyText: string,
  sections: readonly CardSection[],
  maxChars: number,
): string {
  const fromText = plainBodyExcerpt(bodyText, maxChars);
  if (fromText !== '') return fromText;
  for (const section of sections) {
    const fromTitle = oneLine(cleanTitleLine(section.title), maxChars);
    if (fromTitle !== '') return fromTitle;
    const fromContent = plainBodyExcerpt(section.content, maxChars);
    if (fromContent !== '') return fromContent;
  }
  return '';
}

/** 解析归一化后的顶栏标题与主题。 */
function resolveHeaderAndTheme(input: CardInput): {
  readonly theme: StatusTheme;
  readonly headerTitle: string | undefined;
  readonly explicitTitle: string;
} {
  const theme: StatusTheme =
    input.workerArchived === true
      ? ARCHIVED_THEME
      : input.status !== undefined
        ? STATUS_THEMES[input.status]
        : DEFAULT_THEME;
  const rawTitle = input.title ?? input.summary;
  const explicitTitle =
    rawTitle !== undefined && rawTitle.trim() !== '' ? oneLine(cleanTitleLine(rawTitle)) : '';
  const headerTitle: string | undefined = explicitTitle !== '' ? explicitTitle : theme.tagText;
  return { theme, headerTitle, explicitTitle };
}

/** 构造飞书会话列表与系统推送预览文本（无顶栏标题时自动取正文首句前 ~60 字）。 */
function previewSummaryOf(
  headerTitle: string | undefined,
  bodyFallback: string,
  workerTitle: string | undefined,
  theme: StatusTheme,
): string {
  const parts: string[] = [];
  if (theme.summaryPrefix !== undefined) parts.push(theme.summaryPrefix);
  if (headerTitle !== undefined && headerTitle !== theme.tagText) {
    parts.push(headerTitle);
  } else if (bodyFallback !== '') {
    parts.push(bodyFallback);
  }
  const head = parts.join(' ');
  const cleanWorker = workerTitle?.trim() || undefined;
  if (head !== '' && cleanWorker !== undefined) {
    return oneLine(`${head} · ${cleanWorker}`, PREVIEW_MAX_CHARS);
  }
  return oneLine(head || cleanWorker || '通知', PREVIEW_MAX_CHARS);
}

/** 计算本地卡片索引摘要：优先显式标题，其次正文/抽屉前 200 字纯文本，保障引用任意短卡片都可还原。 */
export function cardIndexSummaryOf(input: CardInput): string {
  const { explicitTitle, theme } = resolveHeaderAndTheme(input);
  if (explicitTitle !== '') return oneLine(explicitTitle, INDEX_SUMMARY_MAX_CHARS);
  const bodyText = input.text ?? input.markdown ?? '';
  const sections = input.sections ?? [];
  const excerpt = fallbackExcerptOf(bodyText, sections, INDEX_SUMMARY_MAX_CHARS);
  if (excerpt !== '') return excerpt;
  return theme.tagText ?? '通知';
}

/** 按字节预算安全截断底部执行详情 Markdown，保证分卡壳体永远留有充足余量。 */
function clampDetailsMarkdown(details: string): string {
  if (encodedBytes(details) <= DETAILS_MAX_BYTES) return details;
  const suffixBytes = encodedBytes(DETAILS_TRUNCATED_SUFFIX);
  const budget = Math.max(200, DETAILS_MAX_BYTES - suffixBytes);
  const [first] = splitByBudget(details, budget);
  return `${(first ?? '').trimEnd()}${DETAILS_TRUNCATED_SUFFIX}`;
}

/** 构造卡片底部极简遥测区（无 `<hr>`，有执行详情时遥测灰字本身即无框可展开热区，异常橙字常显）。 */
function metricsFooterElements(metrics: NotifyMetricsBlock | undefined): Record<string, unknown>[] {
  if (metrics === undefined) return [];
  const items: Record<string, unknown>[] = [];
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
  if (metrics.detailsMarkdown !== undefined) {
    items.push({
      tag: 'collapsible_panel',
      expanded: false,
      padding: '2px 0px 0px 0px',
      header: {
        padding: '2px 0px 2px 0px',
        title: {
          tag: 'markdown',
          content: `<font color='grey'>${footerLines}</font>`,
          text_size: 'notation',
        },
      },
      elements: [
        {
          tag: 'markdown',
          content: clampDetailsMarkdown(metrics.detailsMarkdown),
          text_size: 'notation',
        },
      ],
    });
  } else {
    items.push({
      tag: 'markdown',
      content: `<font color='grey'>${footerLines}</font>`,
      text_size: 'notation',
    });
  }
  return items;
}

/** 构造单个 Notion Toggle 风格的平铺无框折叠面板。 */
function panelOf(section: CardSection): Record<string, unknown> {
  const title = oneLine(cleanTitleLine(section.title)) || '详情';
  return {
    tag: 'collapsible_panel',
    expanded: section.expanded === true,
    padding: '4px 2px 4px 2px',
    header: {
      padding: '4px 2px 4px 2px',
      title: { tag: 'plain_text', content: title },
    },
    elements: [{ tag: 'markdown', content: section.content }],
  };
}

/** 构造顶层一键完全收起/展开全部内容的无灰框容器（默认展开，点击一次即可收起全部正文/抽屉/遥测，只剩卡片标题）。 */
function rootCollapsiblePanelOf(
  innerElements: readonly Record<string, unknown>[],
  pageSuffix = '',
): Record<string, unknown> {
  const titleText =
    pageSuffix === '' ? ROOT_COLLAPSE_PANEL_TITLE : `${ROOT_COLLAPSE_PANEL_TITLE}${pageSuffix}`;
  return {
    tag: 'collapsible_panel',
    expanded: true,
    padding: '2px 0px 2px 0px',
    header: {
      padding: '2px 0px 2px 0px',
      title: {
        tag: 'markdown',
        content: `<font color='grey'>${titleText}</font>`,
        text_size: 'notation',
      },
    },
    elements: [...innerElements],
  };
}

/** 生成一张完整 Card 2.0 对象；`headerTitle` 为 undefined 时渲染无 `header` 紧凑卡片。 */
function cardWithElements(
  headerTitle: string | undefined,
  explicitTitle: string,
  previewFallback: string,
  workerTitle: string | undefined,
  theme: StatusTheme,
  elements: readonly Record<string, unknown>[],
  metrics?: NotifyMetricsBlock,
  rootPageSuffix = '',
): Record<string, unknown> {
  // 仅当既有显式标题又有语义状态标签（且二者不重名）时才挂右侧单胶囊，避免“已完成 [已完成]”重复。
  const showTag =
    theme.tagText !== undefined && explicitTitle !== '' && explicitTitle !== theme.tagText;
  const tags: Array<Record<string, unknown>> = showTag
    ? [
        {
          tag: 'text_tag',
          text: { tag: 'plain_text', content: theme.tagText },
          color: theme.tagColor,
        },
      ]
    : [];
  const footer = metricsFooterElements(metrics);
  const innerElements = footer.length === 0 ? [...elements] : [...elements, ...footer];
  const bodyElements =
    innerElements.length === 0
      ? [{ tag: 'markdown', content: '' }]
      : [rootCollapsiblePanelOf(innerElements, rootPageSuffix)];
  const hasHeader = headerTitle !== undefined;
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: { content: previewSummaryOf(headerTitle, previewFallback, workerTitle, theme) },
    },
    ...(hasHeader
      ? {
          header: {
            title: { tag: 'plain_text', content: headerTitle },
            template: theme.template,
            ...(tags.length === 0 ? {} : { text_tag_list: tags }),
          },
        }
      : {}),
    body: {
      direction: 'vertical',
      padding: hasHeader ? '12px 12px 12px 12px' : '10px 12px 10px 12px',
      vertical_spacing: hasHeader ? '8px' : '6px',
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

/** 把超预算的单个大块（正文 markdown 或折叠抽屉）拆成若干不超预算的小块。 */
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
  explicitTitle: string,
  previewFallback: string,
  workerTitle: string | undefined,
  theme: StatusTheme,
  elements: readonly Record<string, unknown>[],
  metrics?: NotifyMetricsBlock,
): Record<string, unknown>[] {
  const single = cardWithElements(
    headerTitle,
    explicitTitle,
    previewFallback,
    workerTitle,
    theme,
    elements,
    metrics,
  );
  if (jsonBytes(single) <= CARD_BYTE_LIMIT) return [single];

  const numberedTitle = headerTitle === undefined ? undefined : `${headerTitle}（999/999）`;
  const numberedPreview =
    headerTitle === undefined ? `${previewFallback || '通知'}（999/999）` : previewFallback;
  const numberedRootSuffix = headerTitle === undefined ? '（999/999）' : '';
  const shellBytes = jsonBytes(
    cardWithElements(
      numberedTitle,
      explicitTitle,
      numberedPreview,
      workerTitle,
      theme,
      [{ tag: 'markdown', content: '' }],
      metrics,
      numberedRootSuffix,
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
          explicitTitle,
          numberedPreview,
          workerTitle,
          theme,
          candidate,
          metrics,
          numberedRootSuffix,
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

  return pages.map((pageElements, index) => {
    const pageSuffix = `（${index + 1}/${pages.length}）`;
    const isMultiNoHeader = headerTitle === undefined && pages.length > 1;
    const effectivePreview = isMultiNoHeader
      ? `${previewFallback || '通知'}${pageSuffix}`
      : previewFallback;
    return cardWithElements(
      headerTitle === undefined
        ? undefined
        : pages.length === 1
          ? headerTitle
          : `${headerTitle}${pageSuffix}`,
      explicitTitle,
      effectivePreview,
      workerTitle,
      theme,
      pageElements,
      index === pages.length - 1 ? metrics : undefined,
      isMultiNoHeader ? pageSuffix : '',
    );
  });
}

/**
 * 生成极简正交 Card 2.0 通知卡片；超过单卡 28KB 上限时自动按块/段落边界分卡并附序号。
 * - 整张卡片的全部内容（正文 `text`、`sections` 折叠抽屉、橙色异常与底部遥测）统一包入顶层无灰框、
 *   默认展开（`expanded: true`）的总控收起面板，点击一次即可彻底收起全部内容，只剩卡片标题。
 * @param input - 4 个正交呈现字段（`title`/`status`/`text`/`sections`）与可选 Worker/指标元信息。
 * @returns 按发送顺序排列的卡片对象，每张编码后不超过 CARD_BYTE_LIMIT。
 */
export function buildCards(input: CardInput): Record<string, unknown>[] {
  const { theme, headerTitle, explicitTitle } = resolveHeaderAndTheme(input);
  const bodyText = input.text ?? input.markdown ?? '';
  const sections = input.sections ?? [];
  const previewFallback = fallbackExcerptOf(bodyText, sections, PREVIEW_BODY_FALLBACK_CHARS);

  const elements: Record<string, unknown>[] = [];
  if (bodyText.trim() !== '') {
    elements.push({ tag: 'markdown', content: bodyText });
  }
  for (const section of sections) {
    elements.push(panelOf(section));
  }

  return paginateElements(
    headerTitle,
    explicitTitle,
    previewFallback,
    input.workerTitle,
    theme,
    elements,
    input.metrics,
  );
}
