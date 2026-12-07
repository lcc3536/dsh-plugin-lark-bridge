// @vitest-environment jsdom
// lark_notify 卡片测试：全默认展开、标题下方任务与会话行、实时状态标签、底部常显附件、引用来源与历史兼容。
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// 平台 Markdown 渲染依赖 katex 等未安装的包，替换为原样透传正文的桩。
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    MarkdownText: (props: { text: string; variant?: string; labels?: unknown }) =>
      createElement(
        'div',
        { 'data-markdown': props.variant ?? '', 'data-labels': props.labels === undefined },
        props.text,
      ),
  };
});

import type { ActiveTasksSnapshot } from '../src/client/api.ts';
import { en, type NS, zh } from '../src/client/locales.ts';
import {
  NotifyCard,
  type NotifyCardProps,
  type SessionListSnapshotLike,
} from '../src/client/notify-card.tsx';
import { TaskStatusController } from '../src/client/task-status-controller.ts';

const t = ((key: keyof typeof zh) => zh[key]) as TranslateNS<typeof NS>;

interface RenderOptions {
  readonly text?: string;
  readonly status?: 'info' | 'progress' | 'done' | 'question' | 'error';
  readonly highlights?: string;
  readonly table?: {
    readonly columns: readonly {
      readonly key: string;
      readonly title: string;
      readonly type?: 'text' | 'number' | 'tag' | 'markdown';
    }[];
    readonly rows: readonly Readonly<Record<string, string | number | boolean>>[];
  };
  readonly sessionId?: string;
  readonly sessionTitle?: string;
  readonly sessionDisplayTitle?: string;
  readonly attachments?: readonly string[];
  readonly summary?: string;
  readonly taskId?: string;
  readonly taskTitle?: string;
  readonly activeTasks?: ActiveTasksSnapshot;
  readonly known?: boolean;
  readonly archived?: boolean;
  readonly openSession?: (sessionId: string) => void;
  readonly openFile?: (path: string) => void;
  readonly t?: NotifyCardProps['t'];
}

/** 构造固定快照的任务状态控制器。 */
function staticTaskStatus(snapshot?: ActiveTasksSnapshot): TaskStatusController | undefined {
  if (snapshot === undefined) return undefined;
  const controller = new TaskStatusController({
    autoPoll: false,
    fetchActiveTasks: async () => ({ ok: true, data: snapshot }),
  });
  Object.assign(controller, { snapshot });
  return controller;
}

/** 构造通知卡片及固定工作区/会话快照。 */
function cardProps(options: RenderOptions = {}): NotifyCardProps {
  const sessionId = options.sessionId;
  const known = options.known ?? true;
  const archived = options.archived ?? false;
  const useWorkspaces = (<S>(selector: (state: unknown) => S): S =>
    selector({
      items: known && sessionId !== undefined ? [{ sessionIds: [sessionId] }] : [],
      archivedSessionIds: archived && sessionId !== undefined ? [sessionId] : [],
    })) as NotifyCardProps['useWorkspaces'];
  const sessionsSnapshot: SessionListSnapshotLike = {
    byId:
      sessionId === undefined ||
      (options.sessionTitle === undefined && options.sessionDisplayTitle === undefined)
        ? {}
        : {
            [sessionId]: {
              ...(options.sessionTitle === undefined ? {} : { title: options.sessionTitle }),
              ...(options.sessionDisplayTitle === undefined
                ? {}
                : { displayTitle: options.sessionDisplayTitle }),
            },
          },
  };
  const useSessions: NotifyCardProps['useSessions'] = (selector) => selector(sessionsSnapshot);
  const taskStatus = staticTaskStatus(options.activeTasks);
  return {
    node: {
      data: {
        text: options.text ?? '第一行\n第二行',
        ...(options.summary === undefined ? {} : { summary: options.summary }),
        ...(options.status === undefined ? {} : { status: options.status }),
        ...(options.highlights === undefined ? {} : { highlights: options.highlights }),
        ...(options.table === undefined ? {} : { table: options.table }),
        ...(options.attachments === undefined ? {} : { attachments: options.attachments }),
        ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
        ...(options.taskTitle === undefined ? {} : { taskTitle: options.taskTitle }),
        ...(sessionId === undefined ? {} : { sessionId }),
      },
    },
    t: 't' in options ? options.t : t,
    useWorkspaces,
    useSessions,
    openSession: options.openSession ?? vi.fn(),
    ...(options.openFile === undefined ? {} : { openFile: options.openFile }),
    ...(taskStatus === undefined ? {} : { taskStatus }),
  };
}

/** 静态渲染一张通知卡片。 */
function render(options: RenderOptions = {}): string {
  return renderToStaticMarkup(createElement(NotifyCard, cardProps(options)));
}

/** 把卡片挂到文档并返回容器与卸载函数。 */
async function mount(options: RenderOptions = {}) {
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(NotifyCard, cardProps(options)));
  });
  return {
    container,
    act,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe('NotifyCard 正文与默认展开', () => {
  it('文本模式与卡片模式一律默认展开，正文交给宿主 compact Markdown 渲染', () => {
    const textHtml = render();
    expect(textHtml).toContain('data-dsh-lark-notify-card');
    expect(textHtml).toContain('data-expanded="true"');
    expect(textHtml).toContain('data-dsh-lark-notify-toggle');
    expect(textHtml).toContain('dsh-lark-notify-body');
    expect(textHtml).toContain(
      '<div data-markdown="compact" data-labels="false">第一行\n第二行</div>',
    );
    expect(textHtml).not.toContain('data-dsh-lark-notify-header-meta');
    expect(textHtml).not.toContain('data-dsh-lark-notify-footer');

    const cardHtml = render({ summary: 'xxx 任务已完成' });
    expect(cardHtml).toContain('data-expanded="true"');
    expect(cardHtml).toContain('data-dsh-lark-notify-summary');
    expect(cardHtml).toContain('dsh-lark-notify-body');
    expect(cardHtml).not.toContain('<details');
  });

  it('标题、列表、代码块与加粗的原文全部交给 Markdown 渲染器', () => {
    const markdown =
      '## 结论\n\n- 第一项\n- 第二项\n\n**要点**：见 `src/index.ts`\n\n```ts\nconst a = 1;\n```';
    const html = render({ text: markdown });
    expect(html).toContain('data-markdown="compact"');
    expect(html).toContain('## 结论');
    expect(html).toContain('- 第一项');
    expect(html).toContain('**要点**');
    expect(html).toContain('```ts');
    expect(html).not.toContain('已发送');
    expect(html).not.toContain('已回复');
    expect(html).not.toContain('messageId');
  });

  it('无附件时不渲染底部 footer', () => {
    const container = document.createElement('div');
    container.innerHTML = render({
      taskId: 'task-1',
      taskTitle: '修复登录',
      sessionId: 'session-1',
    });
    expect(container.querySelector('footer')).toBeNull();
    expect(container.querySelector('[data-dsh-lark-notify-header-meta]')).not.toBeNull();
  });
});

describe('NotifyCard 头部任务与会话行', () => {
  it('任务行与会话行位于标题下方、正文上方，分别展示名称+空格+id 且均为可跳转链接', () => {
    const html = render({
      taskId: 'task-1',
      taskTitle: '修复登录',
      sessionId: 'session-1',
      sessionTitle: '登录排查会话',
      activeTasks: {
        available: true,
        tasks: [{ id: 'task-1', title: '修复登录', sessionId: 'session-1' }],
      },
    });
    const toggleIndex = html.indexOf('data-dsh-lark-notify-toggle');
    const taskIndex = html.indexOf('data-dsh-lark-notify-task');
    const sessionIndex = html.indexOf('data-dsh-lark-notify-session');
    const bodyIndex = html.indexOf('dsh-lark-notify-body');
    expect(toggleIndex).toBeGreaterThan(-1);
    expect(taskIndex).toBeGreaterThan(toggleIndex);
    expect(sessionIndex).toBeGreaterThan(taskIndex);
    expect(bodyIndex).toBeGreaterThan(sessionIndex);

    expect(html).toContain('data-dsh-lark-notify-task-link');
    expect(html).toContain('>修复登录 task-1</button>');
    expect(html).toContain('data-dsh-lark-notify-session-link');
    expect(html).toContain('>登录排查会话 session-1</button>');
    expect(html).not.toContain('data-dsh-lark-notify-ended');
    expect(html).not.toContain('data-dsh-lark-notify-archived');
  });

  it('点击任务行或会话行链接都打开目标会话且不改变卡片展开状态', async () => {
    const openSession = vi.fn();
    const { container, act, unmount } = await mount({
      taskId: 'task-1',
      taskTitle: '修复登录',
      sessionId: 'session-1',
      sessionTitle: '登录排查会话',
      activeTasks: {
        available: true,
        tasks: [{ id: 'task-1', title: '修复登录', sessionId: 'session-1' }],
      },
      openSession,
    });
    const card = container.querySelector('.dsh-lark-notify');
    const taskLink = container.querySelector<HTMLButtonElement>('[data-dsh-lark-notify-task-link]');
    const sessionLink = container.querySelector<HTMLButtonElement>(
      '[data-dsh-lark-notify-session-link]',
    );

    await act(async () => taskLink?.click());
    await act(async () => sessionLink?.click());
    expect(openSession).toHaveBeenNthCalledWith(1, 'session-1');
    expect(openSession).toHaveBeenNthCalledWith(2, 'session-1');
    expect(card?.getAttribute('data-expanded')).toBe('true');

    // 收起正文后任务行与会话行仍常显且可点击。
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-dsh-lark-notify-toggle]')?.click(),
    );
    expect(card?.getAttribute('data-expanded')).toBe('false');
    expect(container.querySelector('.dsh-lark-notify-body')).toBeNull();
    expect(container.querySelector('[data-dsh-lark-notify-task-link]')).not.toBeNull();
    expect(container.querySelector('[data-dsh-lark-notify-session-link]')).not.toBeNull();

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-dsh-lark-notify-task-link]')?.click(),
    );
    expect(openSession).toHaveBeenCalledTimes(3);
    expect(card?.getAttribute('data-expanded')).toBe('false');
    await unmount();
  });

  it('任务已结束时取消链接样式并在任务行后显示「已结束」标签', () => {
    const html = render({
      taskId: 'task-ended',
      taskTitle: '重构通知卡片',
      sessionId: 'session-1',
      sessionTitle: '重构会话',
      activeTasks: { available: true, tasks: [] },
    });
    expect(html).toContain('data-dsh-lark-notify-task');
    expect(html).toContain('>重构通知卡片 task-ended</span>');
    expect(html).not.toContain('data-dsh-lark-notify-task-link');
    expect(html).toContain('data-dsh-lark-notify-ended');
    expect(html).toContain('已结束');
    // 会话未归档时会话行仍保持链接。
    expect(html).toContain('data-dsh-lark-notify-session-link');
  });

  it('会话已归档时取消链接样式并在会话行后显示「已归档」标签', () => {
    const html = render({
      sessionId: 'session-archived',
      sessionTitle: '已归档会话',
      archived: true,
    });
    expect(html).toContain('>已归档会话 session-archived</span>');
    expect(html).toContain('已归档');
    expect(html).toContain('data-dsh-lark-notify-archived');
    expect(html).not.toContain('data-dsh-lark-notify-session-link');
  });

  it('任务未结束但会话已归档时，任务行取消链接样式但不误标「已结束」', () => {
    const html = render({
      taskId: 'task-1',
      taskTitle: '修复登录',
      sessionId: 'session-archived',
      sessionTitle: '排查会话',
      archived: true,
      activeTasks: {
        available: true,
        tasks: [{ id: 'task-1', title: '修复登录', sessionId: 'session-archived' }],
      },
    });
    expect(html).toContain('>修复登录 task-1</span>');
    expect(html).not.toContain('data-dsh-lark-notify-task-link');
    expect(html).not.toContain('data-dsh-lark-notify-ended');
    expect(html).toContain('data-dsh-lark-notify-archived');
  });

  it('活跃任务实时改名后优先展示台账最新名称', () => {
    const html = render({
      taskId: 'task-1',
      taskTitle: '旧标题',
      sessionId: 'session-1',
      activeTasks: {
        available: true,
        tasks: [{ id: 'task-1', title: '新标题', sessionId: 'session-1' }],
      },
    });
    expect(html).toContain('>新标题 task-1</button>');
    expect(html).not.toContain('旧标题');
  });

  it('台账不可用时不误标任务为已结束，缺失 taskTitle 时回退仅显示 taskId', () => {
    const html = render({
      taskId: 'task-legacy',
      sessionId: 'session-1',
      activeTasks: { available: false, tasks: [] },
    });
    expect(html).toContain('>task-legacy</button>');
    expect(html).not.toContain('data-dsh-lark-notify-ended');
  });

  it('会话标题缺失或与 sessionId 相同时仅显示一次 sessionId，未知会话为只读文本', () => {
    const sameTitle = render({
      sessionId: 'session-1',
      sessionDisplayTitle: 'session-1',
    });
    expect(sameTitle).toContain('>session-1</button>');
    expect(sameTitle).not.toContain('session-1 session-1');

    const missing = render({ sessionId: 'session-missing', known: false });
    expect(missing).toContain('>session-missing</span>');
    expect(missing).not.toContain('data-dsh-lark-notify-session-link');
    expect(missing).not.toContain('data-dsh-lark-notify-archived');
  });
});

describe('NotifyCard 引用来源', () => {
  it('正文是唯一的引用来源，头部热区、任务、会话与底部附件行都不是引用来源', () => {
    const container = document.createElement('div');
    container.innerHTML = render({
      summary: '总结',
      taskId: 'task-1',
      taskTitle: '修复登录',
      sessionId: 'session-1',
      sessionTitle: '会话一',
      attachments: ['/tmp/报告.pdf'],
    });
    const sources = container.querySelectorAll('[data-text-interaction-source]');
    expect(sources).toHaveLength(1);
    expect(sources[0]?.classList.contains('dsh-lark-notify-body')).toBe(true);
    for (const selector of [
      'section',
      '[data-dsh-lark-notify-toggle]',
      '[data-dsh-lark-notify-header-meta]',
      '[data-dsh-lark-notify-task]',
      '[data-dsh-lark-notify-session]',
      '[data-dsh-lark-notify-footer]',
      '[data-dsh-lark-notify-attachments]',
    ]) {
      const element = container.querySelector(selector);
      expect(element, selector).not.toBeNull();
      expect(element?.hasAttribute('data-text-interaction-source'), selector).toBe(false);
    }
  });

  it('卡片折叠后正文来源消失，再次展开后恢复', async () => {
    const { container, act, unmount } = await mount({ summary: 'xxx 任务已完成' });
    expect(container.querySelectorAll('[data-text-interaction-source]')).toHaveLength(1);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-dsh-lark-notify-toggle]')?.click(),
    );
    expect(container.querySelectorAll('[data-text-interaction-source]')).toHaveLength(0);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-dsh-lark-notify-toggle]')?.click(),
    );
    expect(container.querySelectorAll('[data-text-interaction-source]')).toHaveLength(1);
    await unmount();
  });

  it('纯附件通知没有正文来源，底部附件 footer 正常展示', () => {
    const html = render({ text: '', attachments: ['/tmp/报告.pdf'] });
    expect(html).toContain('data-dsh-lark-notify-footer');
    expect(html).toContain('data-dsh-lark-notify-attachments');
    expect(html).not.toContain('dsh-lark-notify-body');
    expect(html).not.toContain('data-text-interaction-source');
  });
});

describe('NotifyCard 热区折叠与底部附件 footer', () => {
  it('点击标题热区收起与展开正文，点击正文区不改变展开状态', async () => {
    const { container, act, unmount } = await mount();
    const card = container.querySelector('.dsh-lark-notify');
    const toggle = container.querySelector<HTMLButtonElement>('[data-dsh-lark-notify-toggle]');
    expect(toggle?.getAttribute('type')).toBe('button');
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(toggle?.getAttribute('aria-label')).toBe('收起');
    expect(toggle?.querySelector('.dsh-lark-notify-title')?.textContent).toBe('通知');

    await act(async () => container.querySelector<HTMLElement>('.dsh-lark-notify-body')?.click());
    expect(card?.getAttribute('data-expanded')).toBe('true');

    await act(async () => toggle?.click());
    expect(card?.getAttribute('data-expanded')).toBe('false');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.getAttribute('aria-label')).toBe('展开');
    expect(container.querySelector('.dsh-lark-notify-body')).toBeNull();

    await act(async () => toggle?.click());
    expect(card?.getAttribute('data-expanded')).toBe('true');
    expect(container.querySelector('.dsh-lark-notify-body')?.textContent).toBe('第一行\n第二行');
    await unmount();
  });

  it('底部 footer 仅放附件，折叠正文时附件保持可见并可点击打开', async () => {
    const opened: string[] = [];
    const view = await mount({
      summary: '长报告总结',
      taskId: 'task-1',
      taskTitle: '修复登录',
      sessionId: 'session-1',
      attachments: ['reports/年度.md', 'charts/图.png'],
      openFile: (path) => opened.push(path),
    });
    const footer = view.container.querySelector('[data-dsh-lark-notify-footer]');
    expect(footer).not.toBeNull();
    expect(footer?.querySelector('[data-dsh-lark-notify-task]')).toBeNull();
    expect(footer?.querySelector('[data-dsh-lark-notify-session]')).toBeNull();
    expect(footer?.querySelectorAll('[data-dsh-lark-notify-attachment]')).toHaveLength(2);

    // 折叠正文后 footer 仍在且附件可点击。
    await view.act(async () =>
      view.container.querySelector<HTMLButtonElement>('[data-dsh-lark-notify-toggle]')?.click(),
    );
    expect(view.container.querySelector('.dsh-lark-notify-body')).toBeNull();
    const links = view.container.querySelectorAll<HTMLButtonElement>(
      '[data-dsh-lark-notify-attachment]',
    );
    expect(links).toHaveLength(2);
    expect(links[0]?.textContent).toBe('年度.md');
    expect(links[0]?.getAttribute('title')).toBe('reports/年度.md');
    expect(links[0]?.getAttribute('aria-label')).toBe(`${zh['notify.openAttachment']} 年度.md`);

    await view.act(async () => links[1]?.click());
    expect(opened).toEqual(['charts/图.png']);
    await view.unmount();
  });

  it('宿主没有打开能力时附件名不可点', async () => {
    const html = render({ attachments: ['reports/年度.md'] });
    expect(html).toContain('disabled=""');
    const view = await mount({ attachments: ['reports/年度.md'] });
    const link = view.container.querySelector<HTMLButtonElement>(
      '[data-dsh-lark-notify-attachment]',
    );
    expect(link?.disabled).toBe(true);
    await view.unmount();
  });
});

describe('NotifyCard 文案', () => {
  it('任务、会话、状态标签、热区与 Markdown 文案键在中英文字典中都有值', () => {
    for (const key of [
      'notify.session',
      'notify.openSession',
      'notify.archived',
      'notify.ended',
      'notify.task',
      'notify.title',
      'notify.collapse',
      'notify.expand',
      'notify.attachments',
      'notify.openAttachment',
      'notify.status.info',
      'notify.status.progress',
      'notify.status.done',
      'notify.status.question',
      'notify.status.error',
      'notify.copy',
      'notify.copied',
      'notify.footnotes',
    ] as const) {
      expect(zh[key]).not.toBe('');
      expect(en[key]).not.toBe('');
    }
  });

  it('缺少翻译函数时使用英文回退', () => {
    const html = render({
      t: undefined,
      taskId: 'task-1',
      taskTitle: 'Fix login',
      sessionId: 'session-archived',
      archived: true,
      activeTasks: { available: true, tasks: [] },
      attachments: ['a.pdf'],
    });
    expect(html).toContain('Notification');
    expect(html).toContain('aria-label="Collapse"');
    expect(html).toContain('Task');
    expect(html).toContain('Ended');
    expect(html).toContain('Session');
    expect(html).toContain('Archived');
    expect(html).toContain('Attachments');
    expect(html).toContain('aria-label="Open attachment a.pdf"');
  });

  it('渲染语义状态标签与顶部高亮块（含仅 highlights 无正文）', () => {
    const html = render({
      text: '',
      summary: '登录重构完成',
      status: 'done',
      highlights: '- 全部通过',
    });
    expect(html).toContain('data-dsh-lark-notify-status="done"');
    expect(html).toContain('已完成');
    expect(html).toContain('data-dsh-lark-notify-highlights=""');
    expect(html).toContain('- 全部通过');
  });

  it('渲染原生表格（含仅 table 无正文）', () => {
    const html = render({
      text: '',
      summary: '进度总览',
      table: {
        columns: [
          { key: 'item', title: '项目' },
          { key: 'count', title: '数量', type: 'number' },
        ],
        rows: [{ item: 'P7', count: 42 }],
      },
    });
    expect(html).toContain('data-dsh-lark-notify-table=""');
    expect(html).toContain('<th>项目</th>');
    expect(html).toContain('<td data-type="text">P7</td>');
    expect(html).toContain('data-type="number">42</td>');
  });
});
