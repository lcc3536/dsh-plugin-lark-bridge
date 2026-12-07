/**
 * 纯 Markdown 清洗与卡片智能切片：
 * 1. 跳过围栏代码块，将正文内 `# / ## / ###` 标题转为 `**加粗**` 并压缩多余空行；
 * 2. 短文（≤600 字且 ≤12 非空行）直接铺开，不套折叠面板；
 * 3. 长文按 `## / ###` 章节自动拆分为独立命名的折叠段，无章节时提取首段作导语。
 * 纯函数实现，零副作用。
 */

/** 短卡直出（不折叠）的最大字符数。 */
export const SHORT_CARD_MAX_CHARS = 600;

/** 短卡直出（不折叠）的最大非空行数。 */
export const SHORT_CARD_MAX_LINES = 12;

/** 自动提升为顶部常显导语的最大字符数。 */
export const AUTO_LEAD_MAX_CHARS = 400;

/** 无章节长文提取首段常显的最大字符数。 */
export const AUTO_FIRST_PARA_MAX_CHARS = 300;

/** 兜底折叠面板的默认标题。 */
export const DEFAULT_PANEL_TITLE = '展开完整内容';

/** 自动切片后的单个折叠段。 */
export interface MarkdownSection {
  readonly title: string;
  readonly content: string;
  readonly expanded: boolean;
}

/** 自动切片结果：短文走 `inline`，长文走可选 `lead` + 多段 `sections`。 */
export interface SlicedMarkdown {
  readonly inline?: string;
  readonly lead?: string;
  readonly sections: readonly MarkdownSection[];
}

/** 围栏代码块起止识别：匹配行首可选 0-3 空格后接至少 3 个反引号或波浪号。 */
const FENCE_PATTERN = /^\s{0,3}(`{3,}|~{3,})/;

/** 1-3 级 ATX 标题匹配（用于清洗正文）。 */
const HEADING_1_TO_3 = /^(#{1,3})\s+(.+?)\s*#*\s*$/;

/** 2-3 级 ATX 标题匹配（用于章节切片）。 */
const SECTION_HEADING = /^(#{2,3})\s+(.+?)\s*#*\s*$/;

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

/** 去掉标题文本首尾多余的 Markdown 标记，供面板标题或卡片标题使用。 */
function stripInlineTitleMarkers(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^#{1,6}\s+/, '').replace(/\s+#+\s*$/, '');
  text = text.replace(/^>\s*/, '');
  text = text.replace(/^\*\*(.+)\*\*$/, '$1').replace(/^__(.+)__$/, '$1');
  return text.trim();
}

/**
 * 取正文第一个非空行并清洗前导 `#` / `>` / 成对加粗，用于自动卡片标题。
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
 * 清洗飞书卡片正文中的 `# / ## / ###` 标题为 `**加粗**`，并压缩连续多余空行；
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
    const heading = HEADING_1_TO_3.exec(line);
    if (heading !== null && heading[2] !== undefined) {
      const inner = heading[2].trim();
      const alreadyBold = /^\*\*.+\*\*$/.test(inner);
      out.push(alreadyBold ? inner : `**${inner}**`);
    } else {
      out.push(line);
    }
  }

  return out.join('\n').trim();
}

/** 统计非空行数。 */
function nonEmptyLineCount(text: string): number {
  let count = 0;
  for (const line of text.split('\n')) {
    if (line.trim() !== '') count += 1;
  }
  return count;
}

/** 按围栏安全的方式抽取 `## / ###` 章节与首个标题前的导语。 */
function extractSections(markdown: string): {
  leadRaw: string;
  sections: Array<{ title: string; bodyRaw: string }>;
} {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const leadLines: string[] = [];
  const sections: Array<{ title: string; bodyLines: string[] }> = [];
  let fence: string | undefined;
  let current: { title: string; bodyLines: string[] } | undefined;

  for (const line of lines) {
    const updatedFence = nextFence(fence, line);
    const isFenceBoundary = updatedFence !== fence;
    fence = updatedFence;

    if (fence === undefined && !isFenceBoundary) {
      const heading = SECTION_HEADING.exec(line);
      if (heading !== null && heading[2] !== undefined) {
        current = { title: stripInlineTitleMarkers(heading[2]), bodyLines: [] };
        sections.push(current);
        continue;
      }
    }

    if (current === undefined) {
      leadLines.push(line);
    } else {
      current.bodyLines.push(line);
    }
  }

  return {
    leadRaw: leadLines.join('\n').trim(),
    sections: sections.map((item) => ({
      title: item.title,
      bodyRaw: item.bodyLines.join('\n').trim(),
    })),
  };
}

/**
 * 将纯 Markdown 文本清洗并按长度与章节结构切片，供 Card 2.0 渲染：
 * - 短文（≤600 字且 ≤12 非空行）直接铺开（`inline`）；
 * - 含 ≥2 个 `##/###` 章节的长文拆为可选导语 `lead` + 独立命名 `sections`；
 * - 无多章节的长文在无外部 `highlights` 时提取首段常显，剩余进折叠面板。
 * @param markdown - 原始 Markdown 正文。
 * @param options - `hasHighlights` 为真时不再自动把导语提升为 `lead`。
 */
export function sliceMarkdownForCard(
  markdown: string,
  options: { readonly hasHighlights?: boolean } = {},
): SlicedMarkdown {
  const hasHighlights = options.hasHighlights === true;
  const cleanedFull = cleanMarkdownHeadings(markdown);
  if (cleanedFull === '') return { inline: '', sections: [] };

  // 短文直接常显，不加折叠面板。
  if (
    cleanedFull.length <= SHORT_CARD_MAX_CHARS &&
    nonEmptyLineCount(cleanedFull) <= SHORT_CARD_MAX_LINES
  ) {
    return { inline: cleanedFull, sections: [] };
  }

  // 尝试按 `## / ###` 章节切片（至少 2 个有效章节才拆）。
  const extracted = extractSections(markdown);
  const nonEmptySections = extracted.sections.filter(
    (item) => item.bodyRaw !== '' || item.title !== '',
  );
  if (nonEmptySections.length >= 2) {
    const cleanedLead = extracted.leadRaw === '' ? '' : cleanMarkdownHeadings(extracted.leadRaw);
    let lead: string | undefined;
    const resultSections: MarkdownSection[] = [];

    if (cleanedLead !== '') {
      if (!hasHighlights && cleanedLead.length <= AUTO_LEAD_MAX_CHARS) {
        lead = cleanedLead;
      } else {
        resultSections.push({
          title: '概述',
          content: cleanedLead,
          expanded: !hasHighlights,
        });
      }
    }

    for (const item of nonEmptySections) {
      const content = cleanMarkdownHeadings(item.bodyRaw);
      if (content === '') continue;
      resultSections.push({
        title: item.title || DEFAULT_PANEL_TITLE,
        content,
        expanded: false,
      });
    }

    // 若既没有外部 highlights 也没有导语，且全是收起段，默认展开第 1 段避免“全黑盒”。
    if (!hasHighlights && lead === undefined && resultSections.length > 0) {
      const first = resultSections[0];
      if (first !== undefined && !first.expanded) {
        resultSections[0] = { ...first, expanded: true };
      }
    }

    if (resultSections.length > 0) {
      return {
        ...(lead === undefined ? {} : { lead }),
        sections: resultSections,
      };
    }
  }

  // 无多章节长文：若没有外部 highlights，提取首段作常显导语，剩余折叠。
  if (!hasHighlights) {
    const splitAt = cleanedFull.indexOf('\n\n');
    if (splitAt > 0 && splitAt <= AUTO_FIRST_PARA_MAX_CHARS) {
      const firstPara = cleanedFull.slice(0, splitAt).trim();
      const rest = cleanedFull.slice(splitAt + 2).trim();
      if (firstPara !== '' && rest !== '') {
        return {
          lead: firstPara,
          sections: [{ title: DEFAULT_PANEL_TITLE, content: rest, expanded: false }],
        };
      }
    }
  }

  return {
    sections: [{ title: DEFAULT_PANEL_TITLE, content: cleanedFull, expanded: false }],
  };
}
