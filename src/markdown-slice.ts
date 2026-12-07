/**
 * 纯 Markdown 清洗与卡片统一折叠切片：
 * 1. 跳过围栏代码块，将正文内 1~6 级 ATX 标题转为 `**加粗**` 并压缩多余空行；
 * 2. 卡片正文一律默认折叠收起：扫描正文中实际出现的最高（最浅）标题级别 `minLevel`（1~6 级全覆盖），
 *    若整篇仅在最开头出现唯一 1 个 `#` 总标题且下方有多个 `##` 章节则跳过该孤立总标题改按 `##` 拆；
 * 3. 按 `minLevel` 平铺拆成多个 `expanded: false` 折叠抽屉，首个标题前的导语收进「概述」抽屉，
 *    无标题正文整体收进单个「查看详情」抽屉。
 * 纯函数实现，零副作用。
 */

/** 首个标题前导语段的默认抽屉标题。 */
export const OVERVIEW_PANEL_TITLE = '概述';

/** 无标题正文时的默认抽屉标题。 */
export const DEFAULT_PANEL_TITLE = '查看详情';

/** 切片后的单个折叠段。 */
export interface MarkdownSection {
  readonly title: string;
  readonly content: string;
  readonly expanded: boolean;
}

/** 切片结果：正文统一折叠为一组平铺抽屉。 */
export interface SlicedMarkdown {
  readonly sections: readonly MarkdownSection[];
}

/** 围栏代码块起止识别：匹配行首可选 0-3 空格后接至少 3 个反引号或波浪号。 */
const FENCE_PATTERN = /^\s{0,3}(`{3,}|~{3,})/;

/** 1-6 级 ATX 标题匹配。 */
const ATX_HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

/** 更新围栏状态：进入或退出围栏代码块。 */
function nextFence(current: string | undefined, line: string): string | undefined {
  const match = FENCE_PATTERN.exec(line);
  if (match === null) return current;
  const marker = match[1];
  if (marker === undefined) return current;
  if (current === undefined) return marker[0];
  if (marker[0] === current) return undefined;
  return current;
}

/** 去掉标题文本首尾多余的 Markdown 标记，供抽屉标题或卡片标题使用。 */
function stripInlineTitleMarkers(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^#{1,6}\s+/, '').replace(/\s+#+\s*$/, '');
  text = text.replace(/^>\s*/, '');
  text = text.replace(/^\*\*(.+)\*\*$/, '$1').replace(/^__(.+)__$/, '$1');
  return text.trim();
}

/**
 * 取正文第一个非空行并清洗前导 `#` / `>` / 成对加粗，用于清洗单行标题。
 * @param markdown - 原始 Markdown 文本。
 * @returns 干净的单行标题文本；全空时返回空串。
 */
export function cleanTitleLine(markdown: string): string {
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== '') return stripInlineTitleMarkers(trimmed);
  }
  return '';
}

/**
 * 清洗飞书卡片正文中的 1~6 级 ATX 标题为 `**加粗**`，并压缩连续多余空行；
 * 严格跳过围栏代码块（```` ``` ```` / `~~~`）内部，避免误伤注释与代码缩进。
 * @param markdown - 原始 Markdown。
 * @returns 清洗后的 Markdown。
 */
export function cleanMarkdownHeadings(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let fence: string | undefined;
  let blankRun = 0;

  for (const line of lines) {
    const updatedFence = nextFence(fence, line);
    const isFenceBoundary = updatedFence !== fence;
    fence = updatedFence;

    if (fence !== undefined || isFenceBoundary) {
      blankRun = 0;
      out.push(line);
      continue;
    }

    if (line.trim() === '') {
      blankRun += 1;
      if (blankRun <= 1) out.push('');
      continue;
    }

    blankRun = 0;
    const heading = ATX_HEADING.exec(line);
    if (heading !== null && heading[2] !== undefined) {
      const inner = stripInlineTitleMarkers(heading[2]);
      const alreadyBold = /^\*\*.+\*\*$/.test(inner);
      out.push(alreadyBold ? inner : `**${inner}**`);
    } else {
      out.push(line);
    }
  }

  return out.join('\n').trim();
}

interface HeadingOccurrence {
  readonly lineIndex: number;
  readonly level: number;
  readonly title: string;
}

/** 扫描非代码块区域中的所有 1~6 级 ATX 标题。 */
function scanHeadings(lines: readonly string[]): HeadingOccurrence[] {
  const headings: HeadingOccurrence[] = [];
  let fence: string | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const updatedFence = nextFence(fence, line);
    const isFenceBoundary = updatedFence !== fence;
    fence = updatedFence;
    if (fence !== undefined || isFenceBoundary) continue;

    const match = ATX_HEADING.exec(line);
    if (match !== null && match[1] !== undefined && match[2] !== undefined) {
      headings.push({
        lineIndex: i,
        level: match[1].length,
        title: stripInlineTitleMarkers(match[2]),
      });
    }
  }

  return headings;
}

/**
 * 将 Markdown 正文统一切片为默认收起的平铺折叠抽屉：
 * - 按正文中实际出现的最高（最浅）标题级别 `minLevel`（1~6 级）拆抽屉；
 * - 若整篇仅在最开头出现唯一 1 个 `#` 总标题且下方有多个 `##` 章节，跳过该孤立总标题改按 `##` 拆；
 * - 首个标题前的导语收进「概述」抽屉；无标题正文整体收进「查看详情」抽屉；
 * - 所有抽屉均 `expanded: false`，内部更深层级标题统一清洗为加粗小标题。
 * @param markdown - 原始 Markdown 正文。
 * @returns 折叠抽屉列表。
 */
export function sliceMarkdownForCard(markdown: string): SlicedMarkdown {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (normalized.trim() === '') return { sections: [] };

  const lines = normalized.split('\n');
  const headings = scanHeadings(lines);
  if (headings.length === 0) {
    const cleaned = cleanMarkdownHeadings(normalized);
    return {
      sections:
        cleaned === '' ? [] : [{ title: DEFAULT_PANEL_TITLE, content: cleaned, expanded: false }],
    };
  }

  let minLevel = Math.min(...headings.map((item) => item.level));
  let skipLineIndex = -1;

  if (minLevel === 1) {
    const level1 = headings.filter((item) => item.level === 1);
    const firstH1 = level1[0];
    if (level1.length === 1 && firstH1 !== undefined) {
      const onlyBlankBefore = lines.slice(0, firstH1.lineIndex).every((line) => line.trim() === '');
      const h2Below = headings.filter(
        (item) => item.level === 2 && item.lineIndex > firstH1.lineIndex,
      );
      if (onlyBlankBefore && h2Below.length >= 2) {
        skipLineIndex = firstH1.lineIndex;
        minLevel = 2;
      }
    }
  }

  const splitPoints = headings.filter(
    (item) => item.level === minLevel && item.lineIndex !== skipLineIndex,
  );
  const firstSplit = splitPoints[0];
  if (firstSplit === undefined) {
    const cleaned = cleanMarkdownHeadings(normalized);
    return {
      sections:
        cleaned === '' ? [] : [{ title: DEFAULT_PANEL_TITLE, content: cleaned, expanded: false }],
    };
  }

  const sections: MarkdownSection[] = [];

  // 首个拆分标题前的导语段（跳过被忽略的孤立总标题行）。
  const leadStart = skipLineIndex === -1 ? 0 : skipLineIndex + 1;
  const leadRaw = lines.slice(leadStart, firstSplit.lineIndex).join('\n');
  const leadCleaned = cleanMarkdownHeadings(leadRaw);
  if (leadCleaned !== '') {
    sections.push({
      title: OVERVIEW_PANEL_TITLE,
      content: leadCleaned,
      expanded: false,
    });
  }

  for (let i = 0; i < splitPoints.length; i += 1) {
    const current = splitPoints[i];
    if (current === undefined) continue;
    const next = splitPoints[i + 1];
    const bodyEnd = next === undefined ? lines.length : next.lineIndex;
    const bodyRaw = lines.slice(current.lineIndex + 1, bodyEnd).join('\n');
    const bodyCleaned = cleanMarkdownHeadings(bodyRaw);
    if (bodyCleaned === '') continue;
    sections.push({
      title: current.title || DEFAULT_PANEL_TITLE,
      content: bodyCleaned,
      expanded: false,
    });
  }

  if (sections.length === 0) {
    const cleaned = cleanMarkdownHeadings(normalized);
    return {
      sections:
        cleaned === '' ? [] : [{ title: DEFAULT_PANEL_TITLE, content: cleaned, expanded: false }],
    };
  }

  return { sections };
}
