// 卡片样式测试：正文主前景色、仅悬停热区变色、圆角裁切与分区块内边距。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** 读取仓库内的卡片样式。 */
function cssOf(name: string): string {
  return readFileSync(new URL(`../../src/client/${name}`, import.meta.url), 'utf8');
}

/** 取一个选择器的规则块；不存在时返回 undefined。 */
function findRule(css: string, selector: string): string | undefined {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (match[1]?.trim() === selector) return match[2] ?? '';
  }
  return undefined;
}

/** 取一个选择器的规则块，缺失时抛错。 */
function ruleOf(css: string, selector: string): string {
  const rule = findRule(css, selector);
  if (rule === undefined) throw new Error(`missing CSS rule: ${selector}`);
  return rule;
}

/** 断言规则使用正文主前景色。 */
function expectPrimaryColor(css: string, selector: string): void {
  expect(ruleOf(css, selector)).toContain('color: var(--dsw-alias-label-primary)');
}

/** 取选择器组同时包含这些选择器的全部规则块；用于断言多个元素共用同一声明。 */
function rulesWithAll(css: string, selectors: readonly string[]): string[] {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks: string[] = [];
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const list = (match[1] ?? '').split(',').map((part) => part.trim());
    if (selectors.every((selector) => list.includes(selector))) blocks.push(match[2] ?? '');
  }
  return blocks;
}

describe('卡片正文颜色', () => {
  it('上报容器与主要内容使用主前景色', () => {
    const css = cssOf('report-card.css');
    for (const selector of [
      '.dsh-lark-report',
      '.dsh-lark-report-body',
      '.dsh-lark-report-desc-text',
      '.dsh-lark-report-file-name',
    ]) {
      expectPrimaryColor(css, selector);
    }
  });

  it('上报正文覆盖宿主 compact Markdown 变体的三级色', () => {
    const css = cssOf('report-card.css');
    // 宿主在 Markdown 根节点给 compact 变体写三级色；卡片内的覆盖规则特异性更高。
    expectPrimaryColor(css, '.dsh-lark-report-body > [data-markdown-variant="compact"]');
  });

  it('上报卡片仅悬停热区变色，容器裁切圆角，热区铺满分隔线上方并遵循键盘焦点样式', () => {
    const css = cssOf('report-card.css');
    expect(ruleOf(css, '.dsh-lark-report')).not.toContain('padding');
    expect(ruleOf(css, '.dsh-lark-report')).not.toContain('transition');
    expect(ruleOf(css, '.dsh-lark-report')).toContain('overflow: hidden');
    expect(findRule(css, '.dsh-lark-report:hover')).toBeUndefined();
    expect(ruleOf(css, '.dsh-lark-report-head')).toContain('padding: 10px 14px');
    expect(ruleOf(css, '.dsh-lark-report-head')).toContain('cursor: pointer');
    expect(ruleOf(css, '.dsh-lark-report-head')).toContain('transition: background-color 0.1s');
    expect(ruleOf(css, '.dsh-lark-report-head:hover')).toContain(
      'background: var(--dsw-alias-turn-trigger-bg-hover, var(--dsw-alias-interactive-bg-hover))',
    );
    expect(ruleOf(css, '.dsh-lark-report-head,\n  .dsh-lark-report-toggle-icon')).toContain(
      'transition: none',
    );
    expect(ruleOf(css, '.dsh-lark-report-head:focus-visible')).toContain('--dsw-focus-ring');
    expect(ruleOf(css, '.dsh-lark-report-body')).toContain('padding: 8px 14px 12px');
    expect(ruleOf(css, '.dsh-lark-report-body')).toContain(
      'border-top: 0.5px solid var(--dsw-alias-border-l2)',
    );
    expect(ruleOf(css, '.dsh-lark-report-files')).toContain('padding: 8px 14px 12px');
    expect(ruleOf(css, '.dsh-lark-report-files')).toContain(
      'border-top: 0.5px solid var(--dsw-alias-border-l2)',
    );
    expect(
      ruleOf(css, '.dsh-lark-report-head[aria-expanded="true"] .dsh-lark-report-toggle-icon'),
    ).toContain('transform: rotate(180deg)');
    expect(ruleOf(css, '.dsh-lark-report-head-desc')).toContain(
      'color: var(--dsw-alias-label-secondary)',
    );
    expect(ruleOf(css, '.dsh-lark-report-head-desc')).toContain('text-overflow: ellipsis');
  });

  it('通知卡片仅悬停热区变色，容器裁切圆角，热区与分区块遵循设计令牌', () => {
    const css = cssOf('notify-card.css');
    expectPrimaryColor(css, '.dsh-lark-notify');
    expectPrimaryColor(css, '.dsh-lark-notify-body');
    expect(ruleOf(css, '.dsh-lark-notify')).not.toContain('padding');
    expect(ruleOf(css, '.dsh-lark-notify')).not.toContain('transition');
    expect(ruleOf(css, '.dsh-lark-notify')).toContain('overflow: hidden');
    expect(findRule(css, '.dsh-lark-notify:hover')).toBeUndefined();
    expect(ruleOf(css, '.dsh-lark-notify-head')).toContain('padding: 10px 14px');
    expect(ruleOf(css, '.dsh-lark-notify-head')).toContain('cursor: pointer');
    expect(ruleOf(css, '.dsh-lark-notify-head')).toContain('transition: background-color 0.1s');
    expect(ruleOf(css, '.dsh-lark-notify-head:hover')).toContain(
      'background: var(--dsw-alias-turn-trigger-bg-hover, var(--dsw-alias-interactive-bg-hover))',
    );
    expect(ruleOf(css, '.dsh-lark-notify-head,\n  .dsh-lark-notify-toggle-icon')).toContain(
      'transition: none',
    );
    expect(ruleOf(css, '.dsh-lark-notify-head:focus-visible')).toContain('--dsw-focus-ring');
    expect(ruleOf(css, '.dsh-lark-notify-body')).toContain('padding: 8px 14px 12px');
    expect(ruleOf(css, '.dsh-lark-notify-body')).toContain(
      'border-top: 0.5px solid var(--dsw-alias-border-l2)',
    );
    expect(ruleOf(css, '.dsh-lark-notify-meta')).toContain('padding: 8px 14px 12px');
    expect(ruleOf(css, '.dsh-lark-notify-meta')).toContain(
      'border-top: 0.5px solid var(--dsw-alias-border-l2)',
    );
    expect(
      ruleOf(css, '.dsh-lark-notify-head[aria-expanded="true"] .dsh-lark-notify-toggle-icon'),
    ).toContain('transform: rotate(180deg)');
  });

  it('通知正文区与上报正文区逐项一致，并覆盖 compact 变体的三级色', () => {
    const css = cssOf('notify-card.css');
    const report = cssOf('report-card.css');
    const notifyBody = ruleOf(css, '.dsh-lark-notify-body');
    const reportBody = ruleOf(report, '.dsh-lark-report-body');
    for (const declaration of [
      'min-width: 0',
      'padding: 8px 14px 12px',
      'border-top: 0.5px solid var(--dsw-alias-border-l2)',
      'color: var(--dsw-alias-label-primary)',
      'overflow-wrap: anywhere',
    ]) {
      expect(notifyBody).toContain(declaration);
      expect(reportBody).toContain(declaration);
    }
    expect(notifyBody).not.toContain('white-space: pre-wrap');
    expectPrimaryColor(css, '.dsh-lark-notify-body > [data-markdown-variant="compact"]');
  });

  it('附件链接与会话链接共用同一组声明与同款悬停表现', () => {
    const css = cssOf('notify-card.css');
    const shared = rulesWithAll(css, [
      '.dsh-lark-notify-session-link',
      '.dsh-lark-notify-attachment-link',
    ]).join('\n');
    for (const declaration of [
      'color: var(--dsw-alias-label-primary)',
      'text-decoration: underline',
      'cursor: pointer',
      'padding: 0',
      'background: transparent',
      'font: inherit',
      'overflow-wrap: anywhere',
    ]) {
      expect(shared).toContain(declaration);
    }
    expect(
      rulesWithAll(css, [
        '.dsh-lark-notify-session-link:hover',
        '.dsh-lark-notify-attachment-link:not(:disabled):hover',
      ]).join('\n'),
    ).toContain('text-decoration: underline');
    expect(ruleOf(css, '.dsh-lark-notify-attachment-link:disabled')).toContain('cursor: default');
    expect(findRule(css, '.dsh-lark-notify-attachment')).toBeUndefined();
  });
});
