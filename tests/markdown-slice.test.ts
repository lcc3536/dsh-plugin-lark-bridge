// Markdown 清洗与卡片自动切片测试：标题清洗、代码块保护、短文直出、多章节拆面板与导语提取。
import { describe, expect, it } from 'vitest';

import {
  cleanMarkdownHeadings,
  cleanTitleLine,
  DEFAULT_PANEL_TITLE,
  sliceMarkdownForCard,
} from '../src/markdown-slice.ts';

describe('cleanTitleLine', () => {
  it('剥离前导 #、> 与首尾成对加粗标记', () => {
    expect(cleanTitleLine('\n\n  ## 结论  \n正文')).toBe('结论');
    expect(cleanTitleLine('# **任务完成**')).toBe('任务完成');
    expect(cleanTitleLine('> 引用摘要\n后续')).toBe('引用摘要');
    expect(cleanTitleLine('   \n\t\n普通第一行')).toBe('普通第一行');
  });

  it('全空白输入返回空串', () => {
    expect(cleanTitleLine('  \n\n\t  ')).toBe('');
  });
});

describe('cleanMarkdownHeadings', () => {
  it('将正文 #/##/### 转为加粗并压缩连续空行', () => {
    const input = '# 一级\n\n\n\n## 二级\n正文\n### **已加粗**\n#### 四级保留';
    expect(cleanMarkdownHeadings(input)).toBe(
      '**一级**\n\n**二级**\n正文\n**已加粗**\n#### 四级保留',
    );
  });

  it('跳过围栏代码块内部，不误伤注释与空行', () => {
    const input = [
      '## 概览',
      '```bash',
      '# 这是 shell 注释',
      '',
      '',
      '## 也是注释',
      'echo ok',
      '```',
      '~~~python',
      '# python 注释',
      '~~~',
    ].join('\n');
    const result = cleanMarkdownHeadings(input);
    expect(result).toContain('**概览**');
    expect(result).toContain('# 这是 shell 注释\n\n\n## 也是注释');
    expect(result).toContain('# python 注释');
  });
});

describe('sliceMarkdownForCard', () => {
  it('短文（≤600 字且 ≤12 非空行）直接铺开不折叠', () => {
    const sliced = sliceMarkdownForCard('# 结果\n\n全部通过');
    expect(sliced).toEqual({ inline: '**结果**\n\n全部通过', sections: [] });
  });

  it('超过 12 非空行即使不足 600 字也进入长文处理', () => {
    const lines = Array.from({ length: 15 }, (_, i) => `- 条目 ${i + 1}`).join('\n');
    const sliced = sliceMarkdownForCard(lines);
    expect(sliced.inline).toBeUndefined();
    expect(sliced.sections.length).toBeGreaterThan(0);
  });

  it('多章节长文提取导语作 lead，各 ## 章节拆为命名折叠面板', () => {
    const bodyA = 'A'.repeat(350);
    const bodyB = 'B'.repeat(350);
    const input = `这是核心导语总结。\n\n## 改动清单\n${bodyA}\n\n### 验证结果\n${bodyB}`;
    const sliced = sliceMarkdownForCard(input);
    expect(sliced.inline).toBeUndefined();
    expect(sliced.lead).toBe('这是核心导语总结。');
    expect(sliced.sections).toEqual([
      { title: '改动清单', content: bodyA, expanded: false },
      { title: '验证结果', content: bodyB, expanded: false },
    ]);
  });

  it('多章节长文无导语且无外部 highlights 时，默认展开第一段避免全黑盒', () => {
    const bodyA = 'A'.repeat(350);
    const bodyB = 'B'.repeat(350);
    const input = `## 第一章\n${bodyA}\n\n## 第二章\n${bodyB}`;
    const sliced = sliceMarkdownForCard(input);
    expect(sliced.lead).toBeUndefined();
    expect(sliced.sections[0]?.expanded).toBe(true);
    expect(sliced.sections[1]?.expanded).toBe(false);
  });

  it('传入 hasHighlights 时不再重复提升 lead，且全部章节默认收起', () => {
    const bodyA = 'A'.repeat(350);
    const bodyB = 'B'.repeat(350);
    const input = `短导语\n\n## 第一章\n${bodyA}\n\n## 第二章\n${bodyB}`;
    const sliced = sliceMarkdownForCard(input, { hasHighlights: true });
    expect(sliced.lead).toBeUndefined();
    expect(sliced.sections.map((s) => s.title)).toEqual(['概述', '第一章', '第二章']);
    expect(sliced.sections.every((s) => s.expanded === false)).toBe(true);
  });

  it('无多章节长文提取短首段作常显 lead，剩余进默认折叠面板', () => {
    const rest = '长文正文内容'.repeat(150);
    const sliced = sliceMarkdownForCard(`首段总结结论。\n\n${rest}`);
    expect(sliced.lead).toBe('首段总结结论。');
    expect(sliced.sections).toEqual([
      { title: DEFAULT_PANEL_TITLE, content: rest, expanded: false },
    ]);
  });

  it('代码块中的 ## 不被误判为章节标题', () => {
    const code = `\`\`\`md\n## 假标题一\n${'x'.repeat(350)}\n## 假标题二\n${'y'.repeat(350)}\n\`\`\``;
    const sliced = sliceMarkdownForCard(code);
    expect(sliced.sections).toHaveLength(1);
    expect(sliced.sections[0]?.title).toBe(DEFAULT_PANEL_TITLE);
  });
});
