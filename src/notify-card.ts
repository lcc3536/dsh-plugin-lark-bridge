/**
 * 飞书通知卡片：生成带语义状态主题（P1）、顶部核心结论高亮区（P2）与自动清洗/多段智能折叠（P3）
 * 的 Card 2.0，并在超过单卡字节上限时按块/段落边界拆成多张。
 * 导出 NOTIFY_STATUSES、NotifyStatus、isNotifyStatus、CARD_BYTE_LIMIT、CardInput、titleLine 与 buildCards。
 */
import {
  cleanMarkdownHeadings,
  cleanTitleLine,
  type MarkdownSection,
  sliceMarkdownForCard,
} from './markdown-slice.ts';

/** 单张卡片 JSON 的字节上限；飞书为 30 KB，留出转义膨胀的余量。 */
export const CARD_BYTE_LIMIT = 28_000;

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
  readonly highlightBg: string;
  readonly tagText?: string;
  readonly tagColor?: string;
  readonly summaryPrefix?: string;
}

/** 五种语义状态到飞书 Card 2.0 主题、图标、胶囊与高亮底色的确定性映射。 */
const STATUS_THEMES: Record<NotifyStatus, StatusTheme> = {
  info: {
    template: 'wathet',
    icon: 'info_outlined',
    highlightBg: 'wathet-50',
  },
  progress: {
    template: 'blue',
    icon: 'time_outlined',
    highlightBg: 'blue-50',
    tagText: '进展',
    tagColor: 'blue',
    summaryPrefix: '[进展]',
  },
  done: {
    template: 'green',
    icon: 'done_outlined',
    highlightBg: 'green-50',
    tagText: '已完成',
    tagColor: 'green',
    summaryPrefix: '[已完成]',
  },
  question: {
    template: 'orange',
    icon: 'warning_outlined',
    highlightBg: 'orange-50',
    tagText: '待确认',
    tagColor: 'orange',
    summaryPrefix: '[待确认]',
  },
  error: {
    template: 'red',
    icon: 'close_outlined',
    highlightBg: 'red-50',
    tagText: '异常',
    tagColor: 'red',
    summaryPrefix: '[异常]',
  },
};

/** 表格列类型枚举。 */
export const TABLE_COLUMN_TYPES = ['text', 'number', 'tag', 'markdown'] as const;

/** 表格列类型。 */
export type TableColumnType = (typeof TABLE_COLUMN_TYPES)[number];

/** 表格列定义。 */
export interface NotifyTableColumn {
  readonly key: string;
  readonly title: string;
  readonly type?: TableColumnType;
}

/** 表格单元格允许的标量类型。 */
export type NotifyTableCell = string | number | boolean;

/** 结构化原生表格输入。 */
export interface NotifyTable {
  readonly columns: readonly NotifyTableColumn[];
  readonly rows: readonly Readonly<Record<string, NotifyTableCell>>[];
}

/** 表格列数与行数上限。 */
export const TABLE_MAX_COLUMNS = 8;
export const TABLE_MAX_ROWS = 50;

/** 卡片输入。 */
export interface CardInput {
  /** 一句总结，常显在标题。 */
  readonly summary: string;
  /** 完整 Markdown；仅传 highlights 或 table 时可为空串。 */
  readonly markdown: string;
  /** 通知语义状态；缺省按 info 处理。 */
  readonly status?: NotifyStatus;
  /** 顶部常显核心结论或待确认问题（Markdown），不折叠。 */
  readonly highlights?: string;
  /** 原生结构化数据表格（挂在 body.elements 根节点）。 */
  readonly table?: NotifyTable;
  /** 所属任务的显示名「<title> (<task id>)」；有值时写在副标题。 */
  readonly taskLabel?: string;
  /** 关联任务是否已归档；为 true 时接管为灰色终态主题并仅显示单个「已结束」胶囊。 */
  readonly taskArchived?: boolean;
  /** 正文直接铺开、不加折叠面板；默认走智能切片与折叠。 */
  readonly plain?: boolean;
}

/** 取第一个非空行作标题素材（自动剥离前导 `#` / `>` / 成对加粗）。 */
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
  title: string,
  taskLabel: string | undefined,
  theme: StatusTheme,
): string {
  const prefix = theme.summaryPrefix === undefined ? '' : `${theme.summaryPrefix} `;
  const suffix = taskLabel === undefined ? '' : ` · ${taskLabel}`;
  return oneLine(`${prefix}${title}${suffix}`, PREVIEW_MAX_CHARS);
}

/** 构造顶部常显高亮块（采用全版本兼容的 column_set + background_style）。 */
function highlightBlockOf(content: string, theme: StatusTheme): Record<string, unknown> {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    background_style: theme.highlightBg,
    horizontal_spacing: '8px',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        padding: '8px 12px 8px 12px',
        elements: [{ tag: 'markdown', content }],
      },
    ],
  };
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

/** 表格 `tag` 列的自动语义配色。 */
function tagColorOf(text: string): string {
  if (/完成|通过|成功|正常|已解决|\b(done|pass|passed|ok|success)\b/i.test(text)) return 'green';
  if (/进行中|运行中|处理中|进展|\b(running|progress|active|in_progress)\b/i.test(text)) {
    return 'blue';
  }
  if (/待确认|等待|警告|阻塞|\b(pending|warn|warning|question|waiting)\b/i.test(text)) {
    return 'orange';
  }
  if (/失败|异常|错误|报错|超时|\b(error|fail|failed|timeout|broken)\b/i.test(text)) return 'red';
  return 'neutral';
}

/** 将表格列类型映射到飞书 Card 2.0 `data_type`。 */
function tableDataTypeOf(type: TableColumnType | undefined): string {
  switch (type) {
    case 'number':
      return 'number';
    case 'tag':
      return 'options';
    case 'markdown':
      return 'lark_md';
    default:
      return 'text';
  }
}

/** 构造 Card 2.0 原生 `table` 元素（严格用于 body.elements 根节点）。 */
function tableBlockOf(table: NotifyTable): Record<string, unknown> {
  const columns = table.columns.map((col) => ({
    name: col.key,
    display_name: col.title,
    data_type: tableDataTypeOf(col.type),
    width: 'auto',
    horizontal_align: col.type === 'number' ? 'right' : 'left',
  }));
  const rows = table.rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const col of table.columns) {
      const raw = row[col.key];
      if (raw === undefined) {
        out[col.key] = col.type === 'tag' ? [] : '';
      } else if (col.type === 'tag') {
        const label = String(raw);
        out[col.key] = [{ text: label, color: tagColorOf(label) }];
      } else if (col.type === 'number' && typeof raw === 'number') {
        out[col.key] = raw;
      } else {
        out[col.key] = String(raw);
      }
    }
    return out;
  });
  return {
    tag: 'table',
    page_size: 10,
    row_height: 'low',
    header_style: {
      text_align: 'left',
      text_size: 'normal',
      background_style: 'grey',
      bold: true,
      lines: 1,
    },
    columns,
    rows,
  };
}

/** 将结构化表格降级为标准 Markdown 管道表（供显式 `mode: 'text'` 使用）。 */
export function tableToMarkdown(table: NotifyTable): string {
  const escapeCell = (value: NotifyTableCell | undefined): string =>
    value === undefined ? '' : String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const header = `| ${table.columns.map((col) => escapeCell(col.title)).join(' | ')} |`;
  const divider = `| ${table.columns.map(() => '---').join(' | ')} |`;
  const body = table.rows.map(
    (row) => `| ${table.columns.map((col) => escapeCell(row[col.key])).join(' | ')} |`,
  );
  return [header, divider, ...body].join('\n');
}

/** 卡片级布局与元信息选项。 */
interface CardLayoutOptions {
  readonly wide?: boolean;
}

/** 生成一张完整 Card 2.0 对象。 */
function cardWithElements(
  title: string,
  taskLabel: string | undefined,
  theme: StatusTheme,
  elements: readonly Record<string, unknown>[],
  options: CardLayoutOptions = {},
): Record<string, unknown> {
  const tags: Array<Record<string, unknown>> = [];
  if (theme.tagText !== undefined) {
    tags.push({
      tag: 'text_tag',
      text: { tag: 'plain_text', content: theme.tagText },
      color: theme.tagColor,
    });
  }
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: options.wide === true ? 'fill' : 'default',
      summary: { content: previewSummaryOf(title, taskLabel, theme) },
    },
    header: {
      title: { tag: 'plain_text', content: title },
      ...(taskLabel === undefined ? {} : { subtitle: { tag: 'plain_text', content: taskLabel } }),
      template: theme.template,
      icon: { tag: 'standard_icon', token: theme.icon },
      ...(tags.length === 0 ? {} : { text_tag_list: tags }),
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 20px 12px',
      vertical_spacing: '8px',
      elements: [...elements],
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

/** 把超预算的单个大块（高亮/直出/折叠段）拆成若干不超预算的小块。 */
function splitOversizedElement(
  element: Record<string, unknown>,
  theme: StatusTheme,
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
  if (tag === 'column_set') {
    const cols = element.columns as Array<{ elements?: Array<{ content?: string }> }> | undefined;
    const inner = cols?.[0]?.elements?.[0]?.content ?? '';
    const overhead = jsonBytes(highlightBlockOf('', theme));
    const budget = Math.max(1000, CARD_BYTE_LIMIT - shellBytes - overhead);
    return pack(inner, budget).map((chunk) => highlightBlockOf(chunk, theme));
  }
  if (tag === 'table' && Array.isArray(element.rows)) {
    const rows = element.rows as Record<string, unknown>[];
    const chunks: Record<string, unknown>[] = [];
    let current: Record<string, unknown>[] = [];
    for (const row of rows) {
      const candidate = [...current, row];
      const probe = { ...element, rows: candidate };
      if (current.length > 0 && shellBytes + jsonBytes(probe) > CARD_BYTE_LIMIT) {
        chunks.push({ ...element, rows: current });
        current = [row];
      } else {
        current = candidate;
      }
    }
    if (current.length > 0) chunks.push({ ...element, rows: current });
    return chunks.length > 0 ? chunks : [element];
  }
  return [element];
}

/** 按元素边界贪心分卡，确保每张卡片序列化后都不超过 CARD_BYTE_LIMIT。 */
function paginateElements(
  summary: string,
  taskLabel: string | undefined,
  theme: StatusTheme,
  elements: readonly Record<string, unknown>[],
  options: CardLayoutOptions,
): Record<string, unknown>[] {
  // 优先尝试单张卡片直接装下（绝大多数正常通知走此快路径）。
  const single = cardWithElements(summary, taskLabel, theme, elements, options);
  if (jsonBytes(single) <= CARD_BYTE_LIMIT) return [single];

  const numberedTitle = `${summary}（999/999）`;
  const shellBytes = jsonBytes(cardWithElements(numberedTitle, taskLabel, theme, [], options));
  const normalized = elements.flatMap((element) =>
    shellBytes + jsonBytes(element) <= CARD_BYTE_LIMIT
      ? [element]
      : splitOversizedElement(element, theme, shellBytes),
  );

  const pages: Record<string, unknown>[][] = [];
  let current: Record<string, unknown>[] = [];
  for (const element of normalized) {
    const candidate = [...current, element];
    if (
      current.length > 0 &&
      jsonBytes(cardWithElements(numberedTitle, taskLabel, theme, candidate, options)) >
        CARD_BYTE_LIMIT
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
      pages.length === 1 ? summary : `${summary}（${index + 1}/${pages.length}）`,
      taskLabel,
      theme,
      pageElements,
      options,
    ),
  );
}

/**
 * 生成通知卡片；内容超过单张上限时在块/段落边界拆成多张，标题带序号。
 * @param input - 总结句、完整 Markdown、可选语义状态、顶部高亮结论、表格与任务信息。
 * @returns 按发送顺序排列的卡片对象，每张编码后不超过 CARD_BYTE_LIMIT。
 */
export function buildCards(input: CardInput): Record<string, unknown>[] {
  const summary = oneLine(input.summary);
  const baseTheme = STATUS_THEMES[input.status ?? 'info'];
  const theme: StatusTheme =
    input.taskArchived === true
      ? {
          ...baseTheme,
          template: 'grey',
          highlightBg: 'grey-50',
          tagText: '已结束',
          tagColor: 'neutral',
          summaryPrefix: '[已结束]',
        }
      : baseTheme;
  const plain = input.plain === true;
  const cleanedHighlights =
    input.highlights !== undefined && input.highlights.trim() !== ''
      ? cleanMarkdownHeadings(input.highlights)
      : undefined;
  const layout: CardLayoutOptions = {
    ...(input.table !== undefined && input.table.columns.length >= 4 ? { wide: true } : {}),
  };

  // plain 模式（超长文本兜底）：正文按段落原样铺开，不做折叠切片。
  if (plain) {
    const elements: Record<string, unknown>[] = [];
    if (cleanedHighlights !== undefined) {
      elements.push(highlightBlockOf(cleanedHighlights, theme));
    }
    if (input.table !== undefined) {
      elements.push(tableBlockOf(input.table));
    }
    if (input.markdown !== '' || elements.length === 0) {
      elements.push({ tag: 'markdown', content: input.markdown });
    }
    return paginateElements(summary, input.taskLabel, theme, elements, layout);
  }

  // 标准卡片模式：顶部 highlights → 原生 table → 纯 Markdown 智能切片。
  const elements: Record<string, unknown>[] = [];
  if (cleanedHighlights !== undefined) {
    elements.push(highlightBlockOf(cleanedHighlights, theme));
  }
  if (input.table !== undefined) {
    elements.push(tableBlockOf(input.table));
  }

  if (input.markdown.trim() !== '') {
    const sliced = sliceMarkdownForCard(input.markdown, {
      hasHighlights: cleanedHighlights !== undefined,
    });
    if (sliced.lead !== undefined) {
      elements.push(highlightBlockOf(sliced.lead, theme));
    }
    if (sliced.inline !== undefined && sliced.inline !== '') {
      elements.push({ tag: 'markdown', content: sliced.inline });
    } else {
      for (const section of sliced.sections) {
        elements.push(panelOf(section));
      }
    }
  }

  if (elements.length === 0) {
    elements.push({ tag: 'markdown', content: '' });
  }

  return paginateElements(summary, input.taskLabel, theme, elements, layout);
}
