// 结构化可观测性日志测试：三流滚动写入、脱敏截断、过期清理、原生事件与 Cordis 日志去重。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLUGIN_LABEL } from '../../src/constants.ts';
import {
  type CordisLogExporter,
  formatLocalDate,
  formatLocalIso,
  type LogEnvelope,
  logDirForWorkspace,
  ObservabilityLogger,
  pruneOldLogs,
  sanitizeString,
  sanitizeValue,
} from '../../src/observability.ts';
import { MessageReactionTracker } from '../../src/reactions.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lark-bridge-obs-'));
  tempDirs.push(dir);
  return dir;
}

function readJsonl(file: string): LogEnvelope[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogEnvelope);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('路径与时间工具', () => {
  it('按本地日期与偏移格式化时间', () => {
    const fixed = new Date(2026, 11, 6, 3, 5, 9, 42);
    expect(formatLocalDate(fixed)).toBe('2026-12-06');
    expect(formatLocalIso(fixed)).toMatch(/^2026-12-06T03:05:09\.042[+-]\d{2}:\d{2}$/);
  });

  it('仅在工作区目录已存在时解析默认日志目录', () => {
    const root = makeTempDir();
    expect(logDirForWorkspace('')).toBeUndefined();
    expect(logDirForWorkspace(join(root, 'not-exists'))).toBeUndefined();
    expect(logDirForWorkspace(root)).toBe(join(root, 'logs'));
  });
});

describe('脱敏与清理', () => {
  it('掩码敏感字段与常见凭据模式', () => {
    expect(sanitizeString('Authorization: Bearer eyJhbGci.abc.def')).toBe(
      'Authorization: Bearer [REDACTED]',
    );
    expect(sanitizeString('tenant t-g104abc1234567890')).toBe('tenant [REDACTED_TOKEN]');
    expect(sanitizeValue({ token: 'secret', nested: { apiKey: 'k1', ok: true } })).toEqual({
      token: '[REDACTED]',
      nested: { apiKey: '[REDACTED]', ok: true },
    });
  });

  it('删除超过保留天数的历史日志并保留近期与非受管文件', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'events-2026-10-01.jsonl'), '{}\n');
    writeFileSync(join(dir, 'errors-2026-11-20.jsonl'), '{}\n');
    writeFileSync(join(dir, 'README.md'), '# keep\n');

    const removed = pruneOldLogs(dir, 30, new Date(2026, 11, 6, 12, 0, 0));
    expect(removed).toBe(1);
    expect(existsSync(join(dir, 'events-2026-10-01.jsonl'))).toBe(false);
    expect(existsSync(join(dir, 'errors-2026-11-20.jsonl'))).toBe(true);
    expect(existsSync(join(dir, 'README.md'))).toBe(true);
  });
});

describe('ObservabilityLogger', () => {
  it('按三流落盘、镜像错误并支持未设置目录时静默不写入', () => {
    const noop = new ObservabilityLogger();
    const env = noop.emit({ level: 'info', source: 'system', event: 'system.boot', ok: true });
    expect(env.seq).toBe(1);

    const logDir = join(makeTempDir(), 'logs');
    const fixed = new Date(2026, 11, 6, 3, 20, 0, 0);
    const logger = new ObservabilityLogger({ logDir, now: () => fixed, pid: 4321 });

    logger.emit({ level: 'info', source: 'bridge', event: 'consumer.started', ok: true });
    logger.emit({
      level: 'warn',
      source: 'bridge',
      event: 'lark.msg.failed',
      ok: false,
      ids: { messageId: 'om_1' },
      data: { error: 'boom' },
    });

    const events = readJsonl(join(logDir, 'events-2026-12-06.jsonl'));
    const errors = readJsonl(join(logDir, 'errors-2026-12-06.jsonl'));
    expect(events).toHaveLength(2);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.event).toBe('lark.msg.failed');
    expect(errors[0]?.pid).toBe(4321);
  });

  it('通过原生事件记录 reaction、bridge 与 session 完整链路', async () => {
    const logDir = join(makeTempDir(), 'logs');
    let nowMs = new Date(2026, 11, 6, 3, 20, 0, 0).getTime();
    const obs = new ObservabilityLogger({
      logDir,
      now: () => new Date(nowMs),
      isDispatchSession: (id) => id === 'session-dispatch',
    });

    const tracker = new MessageReactionTracker({
      client: {
        addReaction: vi.fn().mockResolvedValue('rx_1'),
        deleteReaction: vi.fn().mockResolvedValue(undefined),
      },
      logger: { warn: vi.fn() },
      onEvent: (event) => obs.recordReactionEvent(event),
    });

    tracker.onReceived('om_1');
    tracker.onQueued('om_1', 'session-dispatch');
    tracker.onProcessing('om_1', 'session-dispatch');
    tracker.onReplied('session-dispatch');
    await tracker.flush();
    tracker.dispose();

    obs.recordBridgeEvent({
      type: 'msg.delivered',
      messageId: 'om_1',
      sessionId: 'session-dispatch',
      created: false,
      createdAt: nowMs - 500,
      receivedAt: nowMs - 100,
    });

    obs.recordSessionEvent('session-dispatch', { type: 'turn/start', data: { turn: 5 } });
    obs.recordSessionEvent('session-dispatch', {
      type: 'compaction/start',
      data: { compactionId: 'cmp_1' },
    });
    nowMs += 1200;
    obs.recordSessionEvent('session-dispatch', {
      type: 'compaction/end',
      data: { compactionId: 'cmp_1', error: 'summary not smaller' },
    });
    obs.recordSessionEvent('session-dispatch', {
      type: 'user/message',
      data: {
        content: [
          { type: 'text', text: '<lark-message message_id="om_1">\n测试1\n</lark-message>' },
        ],
      },
    });
    obs.recordSessionEvent('session-dispatch', {
      type: 'tool/call',
      data: {
        callId: 'call_1',
        name: 'lark_notify',
        step: 1,
        turn: 5,
        arguments: JSON.stringify({ text: '收到测试1', reply_to: 'om_1' }),
      },
    });
    nowMs += 300;
    obs.recordSessionEvent('session-dispatch', {
      type: 'tool/result',
      data: {
        step: 1,
        turn: 5,
        message: {
          id: 'msg_1',
          role: 'tool',
          toolCallId: 'call_1',
          isError: false,
          content: [{ type: 'text', text: '已发送给用户' }],
        },
      },
    });
    nowMs += 200;
    obs.recordSessionEvent('session-dispatch', {
      type: 'step/start',
      data: { step: 2, turn: 5 },
    });
    obs.recordSessionEvent('session-dispatch', {
      type: 'turn/end',
      data: { turn: 5, reason: { kind: 'completed' } },
    });

    const events = readJsonl(join(logDir, 'events-2026-12-06.jsonl'));
    const names = events.map((item) => item.event);
    expect(names).toContain('reaction.state');
    expect(names).toContain('reaction.marked');
    expect(names).toContain('reaction.synced');
    expect(names).toContain('lark.msg.delivered');
    expect(names).toContain('turn.start');
    expect(names).toContain('compaction.end');
    expect(names).toContain('lark.msg.consumed');
    expect(names).toContain('tool.end');
    expect(names).toContain('turn.end');

    const turnStart = events.find((item) => item.event === 'turn.start');
    expect(turnStart?.ids?.sessionRole).toBe('dispatch');

    const toolEnd = events.find((item) => item.event === 'tool.end');
    expect(toolEnd?.durationMs).toBe(300);
    expect(toolEnd?.ids).toMatchObject({
      callId: 'call_1',
      step: 1,
      messageId: 'om_1',
    });
    expect(toolEnd?.data).toMatchObject({
      tool: 'lark_notify',
      replyTo: 'om_1',
      preview: '收到测试1',
      resultPreview: '已发送给用户',
    });

    const turnEnd = events.find((item) => item.event === 'turn.end');
    expect(turnEnd?.durationMs).toBe(1700);
    expect(turnEnd?.data).toMatchObject({
      reason: 'completed',
      steps: 2,
      toolCalls: 1,
      compactions: 1,
      compactionFailed: 1,
      compactionMs: 1200,
      notifies: 1,
    });
  });

  it('挂载 Cordis logger exporter 时回放历史并在 errors 流去重', () => {
    const logDir = join(makeTempDir(), 'logs');
    const fixed = new Date(2026, 11, 6, 3, 20, 0, 0);
    const obs = new ObservabilityLogger({ logDir, now: () => fixed });

    let registered: CordisLogExporter | undefined;
    const disposeSpy = vi.fn();
    // Cordis 的 LoggerService 是可调用函数对象（typeof === 'function'），exporter 接收 { export(record) }。
    const fakeLogger = Object.assign(() => undefined, {
      buffer: [
        {
          id: 1,
          type: 'warn',
          name: 'lark-super-agent',
          timestamp: fixed.getTime(),
          args: ['lark-super-agent: warning once'],
        },
      ],
      exporter: (exporter: CordisLogExporter) => {
        registered = exporter;
        return disposeSpy;
      },
    });

    const dispose = obs.attachCordisLogger(fakeLogger);
    registered?.export({
      id: 2,
      type: 'warn',
      name: 'basic-compaction-engine',
      timestamp: fixed.getTime(),
      args: ['step compaction failed: summary not smaller'],
    });
    registered?.export({
      id: 3,
      type: 'warn',
      name: PLUGIN_LABEL,
      timestamp: fixed.getTime(),
      args: ['lark-bridge: failed to add reaction Typing on om_1: timeout'],
    });

    const runtime = readJsonl(join(logDir, 'runtime-2026-12-06.jsonl'));
    const events = readJsonl(join(logDir, 'events-2026-12-06.jsonl'));
    const errors = readJsonl(join(logDir, 'errors-2026-12-06.jsonl'));

    expect(runtime).toHaveLength(3);
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe('sa.warning');
    // 只有 lark-super-agent 的结构化告警写入 errors，其余两条由各自结构化通道负责，无重复。
    expect(errors).toHaveLength(1);
    expect(errors[0]?.event).toBe('sa.warning');

    dispose();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('热更新工作区目录时自动切换落盘路径', () => {
    const dirA = join(makeTempDir(), 'a');
    const dirB = join(makeTempDir(), 'b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const fixed = new Date(2026, 11, 6, 3, 20, 0, 0);
    const obs = new ObservabilityLogger({ logDir: join(dirA, 'logs'), now: () => fixed });

    obs.emit({ level: 'info', source: 'system', event: 'system.boot', ok: true });
    obs.setLogDir(join(dirB, 'logs'));
    obs.emit({ level: 'info', source: 'bridge', event: 'auth.state', data: { state: 'ready' } });

    expect(readJsonl(join(dirA, 'logs', 'events-2026-12-06.jsonl'))).toHaveLength(1);
    expect(readJsonl(join(dirB, 'logs', 'events-2026-12-06.jsonl'))).toHaveLength(1);
  });

  it('合批 user/message 包含多个 <lark-message> 块时逐条记录 consumed 并汇总到 turn.end', () => {
    const logDir = join(makeTempDir(), 'logs');
    let nowMs = new Date(2026, 11, 7, 11, 48, 20, 0).getTime();
    const obs = new ObservabilityLogger({
      logDir,
      now: () => new Date(nowMs),
      isDispatchSession: (id) => id === 'session-dispatch',
    });

    obs.recordSessionEvent('session-dispatch', { type: 'turn/start', data: { turn: 146 } });
    obs.recordSessionEvent('session-dispatch', {
      type: 'user/message',
      data: {
        content: [
          {
            type: 'text',
            text: [
              '<lark-message message_id="om_fwd" time="2026-12-07 11:48:18">\n转发的 Sentry 链接\n</lark-message>',
              '<lark-message message_id="om_cmt" reply_to="om_fwd" time="2026-12-07 11:48:18">\n你能打开并查看这两个 sentry 么\n</lark-message>',
            ].join('\n'),
          },
        ],
      },
    });
    nowMs += 5000;
    obs.recordSessionEvent('session-dispatch', {
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    });

    const events = readJsonl(join(logDir, 'events-2026-12-07.jsonl'));
    const consumed = events.filter((item) => item.event === 'lark.msg.consumed');
    expect(consumed).toHaveLength(2);
    expect(consumed.map((item) => item.ids?.messageId)).toEqual(['om_fwd', 'om_cmt']);
    expect(consumed[1]?.data?.replyTo).toBe('om_fwd');

    const turnEnd = events.find((item) => item.event === 'turn.end');
    expect(turnEnd?.ids?.messageIds).toEqual(['om_fwd', 'om_cmt']);
  });
});
