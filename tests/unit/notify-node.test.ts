// lark_notify 正文卡片节点测试：成功识别、正文解析、历史窗口与 Chat 节点产出。
import { describe, expect, it } from 'vitest';

import {
  buildNotifyNode,
  fileNameOf,
  isSuccessfulNotifyResult,
  NOTIFY_DEFINITION_KIND,
  NOTIFY_NODE_KIND,
  notifyDefinition,
  parseNotifyArgs,
  parseNotifyText,
  registerNotifyDefinition,
} from '../../src/client/notify-node.ts';
import { makeClientCtx } from '../helpers/index.ts';

type ResultEvent = Parameters<typeof isSuccessfulNotifyResult>[0];

/** 构造工具调用事件。 */
function callEvent(seq: number, name = 'lark_notify', args: unknown = { text: '第一行\n第二行' }) {
  return {
    type: 'tool/call',
    seq,
    time: seq,
    data: {
      turn: 1,
      step: 1,
      callId: 'call-1',
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args),
    },
  };
}

/** 构造工具结果事件。 */
function resultEvent(
  seq: number,
  text = '已发送给用户（2 条）',
  options: { isError?: boolean; surfaceOp?: string; meta?: unknown } = {},
) {
  return {
    type: 'tool/result',
    seq,
    time: seq,
    surfaceOp: options.surfaceOp ?? 'append',
    data: {
      turn: 1,
      step: 1,
      ...(options.meta === undefined ? {} : { meta: options.meta }),
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: 'call-1' },
        toolCallId: 'call-1',
        content: [{ type: 'text', text }],
        isError: options.isError ?? false,
      },
    },
  } as unknown as ResultEvent;
}

/** 构造 Definition Context。 */
const LOCATION = { kind: 'step' } as const;
function contextOf(events: readonly unknown[], current?: unknown) {
  return {
    key: 'ctx-key',
    kind: NOTIFY_DEFINITION_KIND,
    id: 'call-1',
    matches: events.map((event) => ({ event, role: 'start', location: LOCATION })),
    start: undefined,
    state: null,
    current: new Map(current === undefined ? [] : [['chat', current]]),
  } as unknown as Parameters<typeof buildNotifyNode>[0];
}

describe('parseNotifyText', () => {
  it('只读取 text 并保留完整换行', () => {
    expect(parseNotifyText(JSON.stringify({ text: '第一行\n第二行', reply_to: 'om_1' }))).toBe(
      '第一行\n第二行',
    );
  });

  it('缺失、非法 JSON 与非字符串正文都返回空字符串', () => {
    expect(parseNotifyText(undefined)).toBe('');
    expect(parseNotifyText('{"text":')).toBe('');
    expect(parseNotifyText('42')).toBe('');
    expect(parseNotifyText(JSON.stringify({ text: 3 }))).toBe('');
  });
});

describe('parseNotifyArgs', () => {
  it('读取卡片模式的总结与任务标识', () => {
    expect(
      parseNotifyArgs(
        JSON.stringify({ text: '全文', mode: 'card', summary: '已完成', task_id: 'task-1' }),
      ),
    ).toEqual({ text: '全文', summary: '已完成', taskId: 'task-1' });
  });

  it('优先读取 title 并兼容历史 summary，合并 sections 供 Web GUI 展示，空值不产生字段', () => {
    expect(
      parseNotifyArgs(JSON.stringify({ text: 'a', title: '新标题', summary: '旧总结' })),
    ).toEqual({
      text: 'a',
      summary: '新标题',
    });
    expect(parseNotifyArgs(JSON.stringify({ text: 'a', summary: '总结' }))).toEqual({
      text: 'a',
      summary: '总结',
    });
    expect(
      parseNotifyArgs(
        JSON.stringify({
          text: '结论',
          sections: [
            { title: '细节', content: '展开内容' },
            { title: ' ', content: '仅正文' },
            { title: '仅标题', content: '' },
            'ignore-non-object',
          ],
        }),
      ),
    ).toEqual({
      text: '结论\n\n### 细节\n\n展开内容\n\n仅正文\n\n### 仅标题',
    });
    expect(
      parseNotifyArgs(JSON.stringify({ sections: [{ title: '日志', content: 'line 1' }] })),
    ).toEqual({
      text: '### 日志\n\nline 1',
    });
    expect(
      parseNotifyArgs(
        JSON.stringify({ text: '   \n\t  ', sections: [{ title: '日志', content: 'line 1' }] }),
      ),
    ).toEqual({
      text: '### 日志\n\nline 1',
    });
    expect(parseNotifyArgs(JSON.stringify({ text: 'a', summary: ' ', task_id: '' }))).toEqual({
      text: 'a',
    });
    expect(parseNotifyArgs('{')).toEqual({ text: '' });
  });
});

describe('isSuccessfulNotifyResult', () => {
  it('同时接受新文案与历史的两种成功结果', () => {
    expect(isSuccessfulNotifyResult(resultEvent(2))).toBe(true);
    expect(isSuccessfulNotifyResult(resultEvent(2, '已回复给用户（1 条）'))).toBe(true);
    expect(isSuccessfulNotifyResult(resultEvent(2, '已发送给用户（消息 om_abc123）'))).toBe(true);
    expect(isSuccessfulNotifyResult(resultEvent(2, '已发送给用户'))).toBe(true);
  });

  it('失败、其他文本与替换副本都不算成功', () => {
    expect(isSuccessfulNotifyResult(resultEvent(2, '发送失败（send-failed）：x'))).toBe(false);
    expect(
      isSuccessfulNotifyResult(resultEvent(2, '已发送给用户（1 条）', { isError: true })),
    ).toBe(false);
    expect(
      isSuccessfulNotifyResult(resultEvent(2, '已发送给用户（1 条）', { surfaceOp: 'replace' })),
    ).toBe(false);
  });
});

describe('notifyDefinition.match', () => {
  const match = notifyDefinition.match as (event: unknown) => unknown;

  it('调用与成功结果开启同一个 Context', () => {
    expect(match(callEvent(1))).toEqual({ id: 'call-1', role: 'start' });
    expect(match(resultEvent(2))).toEqual({ id: 'call-1', role: 'start' });
  });

  it('其他工具、失败、中断与替换结果不匹配', () => {
    expect(match(callEvent(1, 'send_report'))).toBeNull();
    expect(match(resultEvent(2, '发送失败（send-failed）：x'))).toBeNull();
    expect(match(resultEvent(2, '已发送给用户（1 条）', { isError: true }))).toBeNull();
    expect(match(resultEvent(2, '已发送给用户（1 条）', { surfaceOp: 'replace' }))).toBeNull();
    expect(match({ type: 'assistant/message' })).toBeNull();
  });
});

describe('buildNotifyNode', () => {
  it('成功结果与正文同时存在时产出轮次层级卡片', () => {
    const node = buildNotifyNode(contextOf([callEvent(1), resultEvent(5)]));
    expect(node).toMatchObject({
      key: 'ctx-key',
      kind: NOTIFY_NODE_KIND,
      target: 'chat',
      visibility: 'visible',
      groupTree: 'turn',
      anchorSeq: 5.5,
      location: LOCATION,
      data: { text: '第一行\n第二行' },
    });
  });

  it('从展示元数据恢复任务会话与任务名称，并从参数恢复任务标识与总结', () => {
    const node = buildNotifyNode(
      contextOf([
        callEvent(1, 'lark_notify', {
          text: '全文',
          mode: 'card',
          summary: '已完成',
          task_id: 'task-1',
        }),
        resultEvent(5, '已发送给用户（消息 om_1）', {
          meta: { taskSessionId: 'session-task-1', taskTitle: '修复登录' },
        }),
      ]),
    );
    expect(node?.data).toEqual({
      text: '全文',
      summary: '已完成',
      taskId: 'task-1',
      taskTitle: '修复登录',
      sessionId: 'session-task-1',
    });
  });

  it('历史展示元数据缺少或为空白 taskTitle 时省略 taskTitle 字段', () => {
    for (const meta of [
      { taskSessionId: 'session-task-1' },
      { taskSessionId: 'session-task-1', taskTitle: '   ' },
      { taskSessionId: 'session-task-1', taskTitle: 123 },
    ]) {
      const node = buildNotifyNode(
        contextOf([
          callEvent(1, 'lark_notify', { text: '全文', task_id: 'task-1' }),
          resultEvent(5, '已发送给用户（消息 om_1）', { meta }),
        ]),
      );
      expect(node?.data).toEqual({
        text: '全文',
        taskId: 'task-1',
        sessionId: 'session-task-1',
      });
    }
  });

  it('从结果展示元数据恢复来源会话标识', () => {
    const node = buildNotifyNode(
      contextOf([callEvent(1), resultEvent(5, undefined, { meta: { sessionId: 'session-1' } })]),
    );
    expect(node?.data).toEqual({ text: '第一行\n第二行', sessionId: 'session-1' });
  });

  it('缺失或非法元数据不会伪造会话关联', () => {
    for (const meta of [
      undefined,
      null,
      {},
      { sessionId: '' },
      { sessionId: '  ' },
      { sessionId: 3 },
      [],
      'session-1',
    ]) {
      const node = buildNotifyNode(contextOf([callEvent(1), resultEvent(5, undefined, { meta })]));
      expect(node?.data).toEqual({ text: '第一行\n第二行' });
    }
  });

  it('进行中、空正文与历史缺调用都不产生空卡片', () => {
    expect(buildNotifyNode(contextOf([callEvent(1)]))).toBeNull();
    expect(
      buildNotifyNode(contextOf([callEvent(1, 'lark_notify', { text: '' }), resultEvent(2)])),
    ).toBeNull();
    expect(buildNotifyNode(contextOf([resultEvent(2)]))).toBeNull();
  });

  it('内容未变时复用节点，调用补载后重新解析', () => {
    const result = resultEvent(5);
    const call = callEvent(1);
    const first = buildNotifyNode(contextOf([call, result]));
    expect(buildNotifyNode(contextOf([call, result], first))).toBe(first);
    const changed = callEvent(1, 'lark_notify', { text: '补载后的正文' });
    const reloaded = buildNotifyNode(contextOf([changed, result], first));
    expect(reloaded).not.toBe(first);
    expect(reloaded?.data.text).toBe('补载后的正文');
  });
});

describe('registerNotifyDefinition', () => {
  it('注册调用与结果匹配，注销后移除', () => {
    const ctx = makeClientCtx();
    const dispose = registerNotifyDefinition(ctx);
    const definition = ctx._conversationDefinitions[0] as {
      kind: string;
      target: string;
      match: Record<string, unknown>;
    };
    expect(definition.kind).toBe(NOTIFY_DEFINITION_KIND);
    expect(definition.target).toBe('chat');
    expect(Object.keys(definition.match).sort()).toEqual(['tool/call', 'tool/result']);
    expect(ctx._activeConversationDefinitions.size).toBe(1);
    dispose();
    expect(ctx._activeConversationDefinitions.size).toBe(0);
  });
});

describe('parseNotifyArgs 附件', () => {
  it('保留原始路径，两种分隔符都原样保存', () => {
    expect(
      parseNotifyArgs(
        JSON.stringify({ text: 'a', attachments: ['reports/年度.md', 'C:\\out\\图.png'] }),
      ),
    ).toEqual({ text: 'a', attachments: ['reports/年度.md', 'C:\\out\\图.png'] });
  });

  it('忽略非字符串与空白项，全空时不带附件字段', () => {
    expect(parseNotifyArgs(JSON.stringify({ text: 'a', attachments: ['  ', 42] }))).toEqual({
      text: 'a',
    });
  });

  it('fileNameOf 取最后一个分隔符之后的部分', () => {
    expect(fileNameOf('a/b/c.md')).toBe('c.md');
    expect(fileNameOf('C:\\work\\x.pdf')).toBe('x.pdf');
    expect(fileNameOf('plain.md')).toBe('plain.md');
  });
});

describe('buildNotifyNode 附件', () => {
  it('正文为空但有附件时产出卡片', () => {
    const node = buildNotifyNode(
      contextOf([
        callEvent(1, 'lark_notify', { attachments: ['reports/a.md'] }),
        resultEvent(2, '已发送给用户（消息 om_1）'),
      ]),
    );
    expect(node?.data).toEqual({ text: '', attachments: ['reports/a.md'] });
  });

  it('正文与附件都没有时不产出卡片', () => {
    expect(
      buildNotifyNode(
        contextOf([callEvent(1, 'lark_notify', {}), resultEvent(2, '已发送给用户（消息 om_1）')]),
      ),
    ).toBeNull();
  });

  it('解析 status 与 summary', () => {
    const node = buildNotifyNode(
      contextOf([
        callEvent(1, 'lark_notify', {
          status: 'done',
          summary: '任务完成',
          text: '- 已通过测试',
        }),
        resultEvent(2, '已发送给用户（消息 om_1）'),
      ]),
    );
    expect(node?.data).toEqual({
      text: '- 已通过测试',
      summary: '任务完成',
      status: 'done',
    });
  });

  it('优先从 worker_id 解析任务标识，并兼容历史 task_id', () => {
    const withWorkerId = buildNotifyNode(
      contextOf([
        callEvent(1, 'lark_notify', { text: '进展', worker_id: 'task-new' }),
        resultEvent(2, '已发送给用户（消息 om_1）'),
      ]),
    );
    expect(withWorkerId?.data).toEqual({ text: '进展', taskId: 'task-new' });

    const withLegacyTaskId = buildNotifyNode(
      contextOf([
        callEvent(3, 'lark_notify', { text: '旧进展', task_id: 'task-old' }),
        resultEvent(4, '已发送给用户（消息 om_2）'),
      ]),
    );
    expect(withLegacyTaskId?.data).toEqual({ text: '旧进展', taskId: 'task-old' });
  });
});
