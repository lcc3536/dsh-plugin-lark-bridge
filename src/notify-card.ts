/**
 * 飞书通知卡片：100% 极简正交 Card 2.0 构建器。
 * - 4 个严格正交的呈现层字段：`title`（标题条）、`status`（语义底色与单胶囊，省略即中性灰底）、
 *   `text`（主正文）、`sections`（平铺无框折叠抽屉）；
 * - 标题条原生可点击收起/展开：去掉静态外层 `card.header`，由贴边顶层 `collapsible_panel.header`
 *   直接充当卡片标题条（语义底色 + `<text_tag>` 胶囊 + 右侧旋转箭头），无多余「收起/展开」占位行；
 * - 无 title 且无 status 时：短回复（≤200 字且无抽屉）轻盈裸放不包折叠；长回复自动取首行前 ~24 字作为可点击标题条；
 * - 底部零 `<hr>`、零额外告警占幅：仅保留极简双行灰字 `notation`，点击直接展开「执行详情」；
 * - 自动构造 `config.summary` 推送预览与本地卡片索引摘要，超过 28KB 上限时自动按块/段落边界分卡。
 * 导出 NOTIFY_STATUSES、NotifyStatus、isNotifyStatus、CARD_BYTE_LIMIT、CardSection、CardInput、
 * titleLine、cardIndexSummaryOf 与 buildCards。
 */
import { cleanTitleLine } from './markdown-slice.ts';
import type { NotifyMetricsBlock } from './turn-metrics.ts';

/** 单张卡片 JSON 的字节上限；飞书为 30 KB，留出转义膨胀的余量。 */
export const CARD_BYTE_LIMIT = 28_000;

/** 通知语义状态枚举（省略时默认中性灰底 `grey-100`）。 */
export const NOTIFY_STATUSES = ['progress', 'done', 'question', 'error'] as const;

/** 通知语义状态。 */
export type NotifyStatus = (typeof NOTIFY_STATUSES)[number];

/** 判断值是否为合法的通知语义状态。 */
export function isNotifyStatus(value: unknown): value is NotifyStatus {
  return typeof value === 'string' && (NOTIFY_STATUSES as readonly string[]).includes(value);
}

/** 无 title 且无 status 时，低于等于此字数且无抽屉的正文按极简短卡直接渲染，不包折叠面板。 */
const SHORT_PLAIN_TEXT_MAX_CHARS = 200;

/** 无 title 且无 status 的长回复自动截取首行作为标题条的最大字符数。 */
const AUTO_TITLE_MAX_CHARS = 24;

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
  readonly headerBgColor: string;
  readonly tagText?: string;
  readonly tagColor?: string;
  readonly summaryPrefix?: string;
}

/** 未传 status 时的默认中性灰底主题。 */
const DEFAULT_THEME: StatusTheme = {
  headerBgColor: 'grey-100',
};

/** 四种语义状态到飞书 Card 2.0 标题条底色与单胶囊的确定性映射。 */
const STATUS_THEMES: Record<NotifyStatus, StatusTheme> = {
  progress: {
    headerBgColor: 'blue-50',
    tagText: '进展',
    tagColor: 'blue',
    summaryPrefix: '[进展]',
  },
  done: {
    headerBgColor: 'green-50',
    tagText: '已完成',
    tagColor: 'green',
    summaryPrefix: '[已完成]',
  },
  question: {
    headerBgColor: 'orange-50',
    tagText: '待确认',
    tagColor: 'orange',
    summaryPrefix: '[待确认]',
  },
  error: {
    headerBgColor: 'red-50',
    tagText: '异常',
    tagColor: 'red',
    summaryPrefix: '[异常]',
  },
};

/** 已归档 Worker 的终态灰色主题。 */
const ARCHIVED_THEME: StatusTheme = {
  headerBgColor: 'grey-100',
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
  /** 可选标题条文本；省略且无 status 且未归档时，短正文渲染轻盈无标题卡片，长正文自动取首行前 ~24 字。 */
  readonly title?: string;
  /** 兼容旧字段名 summary；title 存在时优先取 title。 */
  readonly summary?: string;
  /** 主正文 Markdown。 */
  readonly text?: string;
  /** 兼容旧字段名 markdown；text 存在时优先取 text。 */
  readonly markdown?: string;
  /** 可选折叠抽屉列表（Notion Toggle 风格平铺，无外层套娃与灰框）。 */
  readonly sections?: readonly CardSection[];
  /** 语义状态；省略时默认中性灰底。 */
  readonly status?: NotifyStatus;
  /** 关联 Worker 的纯名称（用于会话列表 / 推送预览 `config.summary`）。 */
  readonly workerTitle?: string;
  /** 关联 Worker 是否已归档；为 true 时接管为灰色终态主题与「已结束」胶囊。 */
  readonly workerArchived?: boolean;
  /** 顶层可折叠标题条是否默认展开；默认 true，派单回执传 false。 */
  readonly defaultExpanded?: boolean;
  /** 可选的确定性运行指标脚注与可展开执行详情。 */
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

/** 解析归一化后的标题条文案与主题（无 title/status 时：短正文不包折叠，长正文自动取首行前 ~24 字）。 */
function resolveHeaderAndTheme(
  input: CardInput,
  bodyText = '',
  sections: readonly CardSection[] = [],
): {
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
  if (explicitTitle !== '') {
    return { theme, headerTitle: explicitTitle, explicitTitle };
  }
  if (theme.tagText !== undefined) {
    return { theme, headerTitle: theme.tagText, explicitTitle };
  }
  const trimmedBody = bodyText.trim();
  const isShortPlain = sections.length === 0 && trimmedBody.length <= SHORT_PLAIN_TEXT_MAX_CHARS;
  if (isShortPlain) {
    return { theme, headerTitle: undefined, explicitTitle };
  }
  const autoTitle =
    oneLine(cleanTitleLine(trimmedBody), AUTO_TITLE_MAX_CHARS) ||
    fallbackExcerptOf(trimmedBody, sections, AUTO_TITLE_MAX_CHARS) ||
    '详情';
  return { theme, headerTitle: autoTitle, explicitTitle };
}

/** 构造飞书会话列表与系统推送预览文本（无顶栏标题时自动取正文首句前 ~60 字，并去重 Worker 名与同名状态标题）。 */
function previewSummaryOf(
  headerTitle: string | undefined,
  explicitTitle: string,
  bodyFallback: string,
  workerTitle: string | undefined,
  theme: StatusTheme,
): string {
  const parts: string[] = [];
  if (theme.summaryPrefix !== undefined) parts.push(theme.summaryPrefix);
  const isStatusFallbackTitle =
    explicitTitle === '' &&
    theme.tagText !== undefined &&
    headerTitle !== undefined &&
    (headerTitle === theme.tagText || headerTitle.startsWith(`${theme.tagText}（`));
  if (headerTitle !== undefined && headerTitle !== theme.tagText && !isStatusFallbackTitle) {
    parts.push(headerTitle);
  } else if (bodyFallback !== '') {
    const pageSuffix =
      isStatusFallbackTitle && headerTitle !== undefined
        ? headerTitle.slice(theme.tagText!.length)
        : '';
    parts.push(`${bodyFallback}${pageSuffix}`);
  }
  const head = parts.join(' ');
  const cleanWorker = workerTitle?.trim() || undefined;
  if (head !== '' && cleanWorker !== undefined) {
    if (head.includes(cleanWorker)) return oneLine(head, PREVIEW_MAX_CHARS);
    return oneLine(`${head} · ${cleanWorker}`, PREVIEW_MAX_CHARS);
  }
  return oneLine(head || cleanWorker || '通知', PREVIEW_MAX_CHARS);
}

/** 计算本地卡片索引摘要：优先显式标题，其次正文/抽屉前 200 字纯文本，保障引用任意短卡片都可还原。 */
export function cardIndexSummaryOf(input: CardInput): string {
  const bodyText = input.text ?? input.markdown ?? '';
  const sections = input.sections ?? [];
  const { explicitTitle, theme } = resolveHeaderAndTheme(input, bodyText, sections);
  if (explicitTitle !== '') return oneLine(explicitTitle, INDEX_SUMMARY_MAX_CHARS);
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

/** 构造卡片底部极简遥测区（零 `<hr>`、零额外告警占幅；仅保留极简双行灰字，点击即展开「执行详情」）。 */
function metricsFooterElements(metrics: NotifyMetricsBlock | undefined): Record<string, unknown>[] {
  if (metrics === undefined) return [];
  const footerLines =
    metrics.workerLine === undefined
      ? metrics.primaryLine
      : `${metrics.primaryLine}\n${metrics.workerLine}`;
  if (metrics.detailsMarkdown !== undefined) {
    return [
      {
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
      },
    ];
  }
  return [
    {
      tag: 'markdown',
      content: `<font color='grey'>${footerLines}</font>`,
      text_size: 'notation',
    },
  ];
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

/** 构造顶层贴边可折叠标题条面板（点击标题条本身直接收起/展开全文，无外层 `card.header` 与多余占位行）。 */
function rootCollapsibleTitlePanelOf(
  headerTitle: string,
  explicitTitle: string,
  theme: StatusTheme,
  innerElements: readonly Record<string, unknown>[],
  defaultExpanded: boolean,
): Record<string, unknown> {
  // 仅当既有显式标题又有语义状态标签（且二者不重名）时才挂行内状态胶囊，避免“已完成 [已完成]”重复。
  const showTag =
    theme.tagText !== undefined && explicitTitle !== '' && explicitTitle !== theme.tagText;
  const tagSuffix =
    showTag && theme.tagColor !== undefined
      ? ` <text_tag color='${theme.tagColor}'>${theme.tagText}</text_tag>`
      : '';
  const paddedBody: Record<string, unknown> = {
    tag: 'column_set',
    background_style: 'default',
    horizontal_spacing: '0px',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        padding: '10px 12px 12px 12px',
        vertical_spacing: '8px',
        elements:
          innerElements.length === 0 ? [{ tag: 'markdown', content: '' }] : [...innerElements],
      },
    ],
  };
  return {
    tag: 'collapsible_panel',
    expanded: defaultExpanded,
    padding: '0px',
    vertical_spacing: '0px',
    header: {
      background_color: theme.headerBgColor,
      padding: '10px 12px 10px 12px',
      vertical_align: 'center',
      icon: {
        tag: 'standard_icon',
        token: 'down-small-ccm_outlined',
        size: '16px 16px',
      },
      icon_position: 'right',
      icon_expanded_angle: -180,
      title: {
        tag: 'markdown',
        content: `**${headerTitle}**${tagSuffix}`,
      },
    },
    elements: [paddedBody],
  };
}

/** 生成一张完整 Card 2.0 对象；`headerTitle` 存在时以贴边 `collapsible_panel` 承担标题条，否则渲染轻盈短卡。 */
function cardWithElements(
  headerTitle: string | undefined,
  explicitTitle: string,
  previewFallback: string,
  workerTitle: string | undefined,
  theme: StatusTheme,
  elements: readonly Record<string, unknown>[],
  metrics?: NotifyMetricsBlock,
  defaultExpanded = true,
): Record<string, unknown> {
  const footer = metricsFooterElements(metrics);
  const innerElements = footer.length === 0 ? [...elements] : [...elements, ...footer];
  const hasTitleBar = headerTitle !== undefined;
  const bodyElements = hasTitleBar
    ? [
        rootCollapsibleTitlePanelOf(
          headerTitle,
          explicitTitle,
          theme,
          innerElements,
          defaultExpanded,
        ),
      ]
    : innerElements.length === 0
      ? [{ tag: 'markdown', content: '' }]
      : innerElements;
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
      summary: {
        content: previewSummaryOf(headerTitle, explicitTitle, previewFallback, workerTitle, theme),
      },
    },
    body: {
      direction: 'vertical',
      padding: hasTitleBar ? '0px' : '10px 12px 10px 12px',
      vertical_spacing: hasTitleBar ? '0px' : '6px',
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
  defaultExpanded = true,
): Record<string, unknown>[] {
  const single = cardWithElements(
    headerTitle,
    explicitTitle,
    previewFallback,
    workerTitle,
    theme,
    elements,
    metrics,
    defaultExpanded,
  );
  if (jsonBytes(single) <= CARD_BYTE_LIMIT) return [single];

  const numberedTitle = headerTitle === undefined ? undefined : `${headerTitle}（999/999）`;
  const numberedPreview =
    headerTitle === undefined ? `${previewFallback || '通知'}（999/999）` : previewFallback;
  const shellBytes = jsonBytes(
    cardWithElements(
      numberedTitle,
      explicitTitle,
      numberedPreview,
      workerTitle,
      theme,
      [{ tag: 'markdown', content: '' }],
      metrics,
      defaultExpanded,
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
          defaultExpanded,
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
      defaultExpanded,
    );
  });
}

/**
 * 生成极简正交 Card 2.0 通知卡片；超过单卡 28KB 上限时自动按块/段落边界分卡并附序号。
 * - 有 `title` / `status` 或长正文时，去掉外层静态 `header`，用贴边顶层 `collapsible_panel.header`
 *   直接作为可点击收起/展开的标题条；
 * - 无 `title` 且无 `status` 的短正文（≤200 字且无抽屉）直接轻盈渲染，不包折叠面板。
 * @param input - 4 个正交呈现字段（`title`/`status`/`text`/`sections`）与可选 Worker/指标元信息。
 * @returns 按发送顺序排列的卡片对象，每张编码后不超过 CARD_BYTE_LIMIT。
 */
export function buildCards(input: CardInput): Record<string, unknown>[] {
  const bodyText = input.text ?? input.markdown ?? '';
  const sections = input.sections ?? [];
  const { theme, headerTitle, explicitTitle } = resolveHeaderAndTheme(input, bodyText, sections);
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
    input.defaultExpanded !== false,
  );
}
