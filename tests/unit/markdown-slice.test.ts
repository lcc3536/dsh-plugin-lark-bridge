// Markdown 清洗与极简卡片统一折叠切片测试：1~6 级标题清洗、代码块保护、按最高级标题平铺拆抽屉、孤立总标题跳过与无标题兜底。
import { describe, expect, it } from 'vitest';

import {
  cleanMarkdownHeadings,
  cleanTitleLine,
  DEFAULT_PANEL_TITLE,
  OVERVIEW_PANEL_TITLE,
  sliceMarkdownForCard,
} from '../../src/markdown-slice.ts';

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
  it('将正文 1~6 级 ATX 标题全部转为加粗并压缩连续空行', () => {
    const input = '# 一级\n\n\n\n## 二级\n正文\n### **已加粗**\n#### 四级\n###### 六级';
    expect(cleanMarkdownHeadings(input)).toBe(
      '**一级**\n\n**二级**\n正文\n**已加粗**\n**四级**\n**六级**',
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
  it('无标题正文整体收进单个默认收起的「查看详情」抽屉并保留自然段', () => {
    const input = '第一段内容。\n\n第二段内容。';
    expect(sliceMarkdownForCard(input)).toEqual({
      sections: [
        { title: DEFAULT_PANEL_TITLE, content: '第一段内容。\n\n第二段内容。', expanded: false },
      ],
    });
  });

  it('按实际最高级标题平铺拆抽屉，全部默认收起，导语收进「概述」，内部更深层级标题转加粗', () => {
    const input = [
      '前置导语。',
      '',
      '## 改动清单',
      '### 前端',
      '- 删除高亮块',
      '#### 细节',
      '- 样式清理',
      '',
      '## 验证结果',
      '全部单测通过。',
    ].join('\n');
    expect(sliceMarkdownForCard(input)).toEqual({
      sections: [
        { title: OVERVIEW_PANEL_TITLE, content: '前置导语。', expanded: false },
        {
          title: '改动清单',
          content: '**前端**\n- 删除高亮块\n**细节**\n- 样式清理',
          expanded: false,
        },
        { title: '验证结果', content: '全部单测通过。', expanded: false },
      ],
    });
  });

  it('整篇仅在最开头出现唯一 1 个 # 总标题且下方有多个 ## 章节时，跳过孤立总标题改按 ## 拆', () => {
    const input = [
      '# 架构评审报告',
      '',
      '一句话背景说明。',
      '',
      '## 现状问题',
      '正文 A',
      '',
      '## 改造方案',
      '正文 B',
    ].join('\n');
    expect(sliceMarkdownForCard(input)).toEqual({
      sections: [
        { title: OVERVIEW_PANEL_TITLE, content: '一句话背景说明。', expanded: false },
        { title: '现状问题', content: '正文 A', expanded: false },
        { title: '改造方案', content: '正文 B', expanded: false },
      ],
    });
  });

  it('多个 # 标题或纯深层（如 ####）标题均按实际最高级平铺拆抽屉', () => {
    const multiH1 = '# 第一部分\n内容 1\n\n# 第二部分\n内容 2';
    expect(sliceMarkdownForCard(multiH1)).toEqual({
      sections: [
        { title: '第一部分', content: '内容 1', expanded: false },
        { title: '第二部分', content: '内容 2', expanded: false },
      ],
    });

    const deepH4 = '#### 项 A\n说明 A\n\n##### 子项\n细节\n\n#### 项 B\n说明 B';
    expect(sliceMarkdownForCard(deepH4)).toEqual({
      sections: [
        { title: '项 A', content: '说明 A\n\n**子项**\n细节', expanded: false },
        { title: '项 B', content: '说明 B', expanded: false },
      ],
    });
  });

  it('代码块中的 # / ## 不被误判为章节标题', () => {
    const code = '```md\n## 假标题一\n内容\n## 假标题二\n内容\n```';
    const sliced = sliceMarkdownForCard(code);
    expect(sliced.sections).toHaveLength(1);
    expect(sliced.sections[0]).toMatchObject({
      title: DEFAULT_PANEL_TITLE,
      expanded: false,
    });
  });
});
