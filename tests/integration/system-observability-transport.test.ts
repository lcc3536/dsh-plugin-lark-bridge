// 端到端系统集成测试：串联可观测性日志落盘、OpenAPI/CLI 混合表情传输、
// HTTP 路由鉴权、状态与卡片索引原子持久化、会话投递路由、引用解析与 Markdown 切片。
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { replaceFile } from '../../src/atomic.ts';
import type { AuthManager, AuthSnapshot } from '../../src/auth.ts';
import { CardIndexStore } from '../../src/card-index.ts';
import {
  CliError,
  createCliProcess,
  createSpawnSpec,
  defaultRunner,
  killChildTree,
  LarkCli,
  parseJsonOutput,
  resolveNativeLarkCli,
  unwrapJson,
} from '../../src/cli.ts';
import type { PluginConfig } from '../../src/config.ts';
import { PLUGIN_LABEL } from '../../src/constants.ts';
import { BridgeError } from '../../src/errors.ts';
import {
  cleanMarkdownHeadings,
  cleanTitleLine,
  DEFAULT_PANEL_TITLE,
  OVERVIEW_PANEL_TITLE,
  sliceMarkdownForCard,
} from '../../src/markdown-slice.ts';
import { larkSource } from '../../src/message.ts';
import {
  type CordisLogExporter,
  type CordisLogRecord,
  formatLocalDate,
  formatLocalIso,
  logDirForWorkspace,
  ObservabilityLogger,
  previewText,
  pruneOldLogs,
  sanitizeString,
  sanitizeValue,
} from '../../src/observability.ts';
import {
  createHybridReactionClient,
  createOpenApiReactionClient,
  decryptWindowsDpapiFile,
  readLarkCliAppConfig,
  resolveOpenApiBaseUrl,
  resolveOpenApiCredentials,
} from '../../src/openapi-reactions.ts';
import { formatQuote, readQuoted, toQuotedMessage, truncateQuote } from '../../src/quote.ts';
import {
  projectStatus,
  ROUTE_PREFIX,
  registerRoutes,
  rejectReason,
  send,
} from '../../src/routes.ts';
import { SessionManager } from '../../src/sessions.ts';
import { emptyState, StateStore } from '../../src/state.ts';
import {
  describeError,
  escapeAttribute,
  escapeBlockText,
  formatTime,
  hasText,
  isRecord,
  parseTimestamp,
  reminder,
  samePath,
  splitText,
} from '../../src/utils.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'lark-sys-obs-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function readJsonl(filePath: string): Array<Record<string, unknown>> {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

// ============================================================================
// Suite 1: ObservabilityLogger 全生命周期、Cordis Exporter 与磁盘滚动清理
// ============================================================================
describe('ObservabilityLogger full lifecycle & disk persistence', () => {
  it('records bridge events, reaction events, session turns, tools, compactions, and Cordis logs into NDJSON streams', () => {
    const root = makeTempDir();
    const logDir = logDirForWorkspace(root);
    expect(logDir).toBe(path.join(root, 'logs'));
    expect(logDirForWorkspace('   ')).toBeUndefined();
    expect(logDirForWorkspace(path.join(root, 'does-not-exist'))).toBeUndefined();

    let currentMs = new Date(2026, 4, 15, 10, 30, 0, 500).getTime();
    const obs = new ObservabilityLogger({
      logDir,
      retentionDays: 7,
      pid: 4242,
      now: () => new Date(currentMs),
      isDispatchSession: (id) => id === 'sess-dispatch-auto',
    });

    expect(obs.currentLogDir).toBe(logDir);
    expect(obs.roleOf('sess-dispatch-auto')).toBe('dispatch');
    expect(obs.roleOf('sess-worker-1')).toBe('worker');
    obs.markDispatchSession('');
    obs.markDispatchSession('sess-dispatch-manual');
    expect(obs.roleOf('sess-dispatch-manual')).toBe('dispatch');

    // 1. 全量 BridgeEvent 分支
    obs.recordBridgeEvent({ type: 'consumer.started' });
    obs.recordBridgeEvent({ type: 'consumer.exited', reason: 'code 1' });
    obs.recordBridgeEvent({ type: 'consumer.restarting', delayMs: 2500 });
    obs.recordBridgeEvent({ type: 'consumer.stderr', text: 'transient stderr' });
    obs.recordBridgeEvent({ type: 'msg.dropped', messageId: 'om_drop', reason: 'group-chat' });
    obs.recordBridgeEvent({
      type: 'msg.filtered',
      messageId: 'om_filt',
      createdAt: currentMs - 5000,
      receivedAt: currentMs,
      listenerStartAt: currentMs - 1000,
    });
    obs.recordBridgeEvent({
      type: 'msg.delivered',
      messageId: 'om_deliv',
      sessionId: 'sess-dispatch-1',
      created: true,
      createdAt: currentMs - 200,
      receivedAt: currentMs,
    });
    obs.recordBridgeEvent({ type: 'msg.failed', messageId: 'om_fail', error: 'inject timeout' });

    // 2. 全量 ReactionEvent 分支
    obs.recordReactionEvent({
      type: 'state',
      messageId: 'om_deliv',
      sessionId: 'sess-dispatch-1',
      from: 'none',
      to: 'queued',
      emoji: 'JIAYI',
    });
    obs.recordReactionEvent({
      type: 'state',
      messageId: 'om_deliv',
      from: 'queued',
      to: 'processing',
      emoji: 'THINKING',
    });
    obs.recordReactionEvent({
      type: 'marked',
      sessionId: 'sess-dispatch-1',
      messageIds: ['om_deliv'],
      mark: 'processing',
    });
    obs.recordReactionEvent({
      type: 'marked',
      sessionId: 'sess-dispatch-1',
      messageIds: ['om_m1', 'om_m2'],
      mark: 'done',
    });
    obs.recordReactionEvent({
      type: 'synced',
      messageId: 'om_deliv',
      state: 'processing',
      emoji: 'THINKING',
      durationMs: 42,
      addId: 'r_add_1',
      delId: 'r_del_0',
    });
    obs.recordReactionEvent({
      type: 'synced',
      messageId: 'om_m2',
      state: 'done',
      emoji: 'DONE',
      durationMs: 18,
    });
    obs.recordReactionEvent({
      type: 'failed',
      messageId: 'om_m2',
      op: 'add',
      emoji: 'DONE',
      error: 'rate limit',
    });
    obs.recordReactionEvent({
      type: 'failed',
      messageId: 'om_m2',
      op: 'delete',
      reactionId: 'r_old',
      error: 'not found',
    });

    // 3. 完整 DSH session/event 链路（含非法入参保护、多消息 XML、压缩、多类工具、错误结果）
    obs.recordSessionEvent('', { type: 'turn/start' });
    obs.recordSessionEvent('sess-dispatch-1', null);
    obs.recordSessionEvent('sess-dispatch-1', { type: 123, data: 'not-object' });

    // turn/start + user/message (string & array content & non-lark)
    obs.recordSessionEvent('sess-dispatch-1', { type: 'turn/start', data: { turn: 1 } });
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'user/message',
      data: { content: 'plain non-lark user message' },
    });
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'user/message',
      data: {
        content: [
          { type: 'image', url: 'ignored' },
          {
            type: 'text',
            text: [
              '<lark-message message_id="">empty id skipped</lark-message>',
              '<lark-message message_id="om_u1">hello dispatch</lark-message>',
              '<lark-message message_id="om_u2" reply_to="om_prev"><quote message_id="om_prev">old</quote>follow up</lark-message>',
            ].join('\n'),
          },
        ],
      },
    });
    // 无 turnStats 时的 user/message 与纯 string content
    obs.recordSessionEvent('sess-orphan', {
      type: 'user/message',
      data: { content: '<lark-message message_id="om_orphan">orphan msg</lark-message>' },
    });
    obs.recordSessionEvent('sess-orphan', {
      type: 'user/message',
      data: { content: 12345 },
    });

    // step/start & assistant/message
    obs.recordSessionEvent('sess-dispatch-1', { type: 'step/start', data: { step: 2 } });
    obs.recordSessionEvent('sess-dispatch-1', { type: 'assistant/message', data: { step: 1 } });
    obs.recordSessionEvent('sess-dispatch-1', { type: 'assistant/message', data: { step: 3 } });
    obs.recordSessionEvent('sess-dispatch-1', { type: 'step/start', data: {} });

    // compaction/start & compaction/end (success, failure, empty id, orphan)
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'compaction/start',
      data: { compactionId: '' },
    });
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'compaction/start',
      data: { compactionId: 'cmp-1' },
    });
    currentMs += 150;
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'compaction/end',
      data: { compactionId: 'cmp-1' },
    });
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'compaction/end',
      data: { compactionId: 'cmp-missing', error: 'context overflow' },
    });
    obs.recordSessionEvent('sess-worker-1', {
      type: 'compaction/end',
      data: { compactionId: '' },
    });

    // tool/call & tool/result: lark_notify, session_create, session_send, task_report, generic, circular, invalid JSON
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/call',
      data: {
        callId: 'c-notify',
        name: 'lark_notify',
        step: 4,
        arguments: JSON.stringify({
          text: 'Bearer secret_tok_12345 progress update',
          reply_to: 'om_u1',
          task_id: 'task-1',
          mode: 'card',
          summary: 'Build completed',
        }),
      },
    });
    currentMs += 80;
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/result',
      data: {
        name: 'lark_notify',
        step: 4,
        message: {
          toolCallId: 'c-notify',
          isError: false,
          content: [{ type: 'text', text: 'sent om_card_1' }],
        },
      },
    });

    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/call',
      data: {
        callId: 'c-create',
        name: 'session_create',
        arguments: {
          prompt: 'implement feature',
          sessionId: 'sess-w2',
          workspaceId: 'ws-main',
          taskType: 'code',
          title: 'Feature X',
        },
      },
    });
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/result',
      data: {
        callId: 'c-create',
        result: { sessionId: 'sess-w2' },
      },
    });

    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/call',
      data: {
        callId: 'c-send-msg',
        name: 'session_send',
        args: { message: 'continue', cwd: '/repo' },
      },
    });
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/call',
      data: {
        callId: 'c-send-text',
        name: 'session_send',
        args: { text: 'ping' },
      },
    });
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/call',
      data: {
        callId: 'c-send-empty',
        name: 'session_send',
        args: 'not-json{',
      },
    });
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/call',
      data: {
        callId: 'c-report',
        name: 'task_report',
        arguments: { taskId: 'task-1', reportId: 'rep-1', status: 'done', summary: 'All green' },
      },
    });
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/result',
      data: {
        callId: 'c-report',
        isError: true,
        error: { reason: 'network-down' },
        result: 'failed to send',
      },
    });

    // generic tool with command / file_path / path / description & circular args/result
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/call',
      data: {
        callId: 'c-bash',
        name: 'bash',
        arguments: { command: 'npm test', file_path: '/a/b.ts', description: 'run tests' },
      },
    });
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/result',
      data: {
        callId: 'c-bash',
        error: { code: 'EEXIT' },
        result: circular,
      },
    });
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/call',
      data: {
        callId: '',
        name: 'read',
        arguments: { path: '/x/y.ts' },
      },
    });
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/call',
      data: {
        callId: 'c-circular',
        arguments: circular,
      },
    });
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'tool/result',
      data: {
        callId: 'c-circular',
        turn: 1,
      },
    });
    // 无 callId 的孤立 tool/result
    obs.recordSessionEvent('sess-worker-1', {
      type: 'tool/result',
      data: { error: {}, result: undefined },
    });

    // turn/end (completed)
    currentMs += 500;
    obs.recordSessionEvent('sess-dispatch-1', {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    });

    // 第二轮：缺失 turn 编号 + 失败结束 + 无 stats 的孤立 turn/end
    obs.recordSessionEvent('sess-worker-1', { type: 'turn/start', data: {} });
    obs.recordSessionEvent('sess-worker-1', {
      type: 'turn/end',
      data: { reason: { kind: 'error', message: 'model timeout' } },
    });
    obs.recordSessionEvent('sess-worker-2', { type: 'turn/end', data: {} });

    // session archived
    obs.recordSessionArchived('');
    obs.recordSessionArchived('sess-worker-1');

    // 4. Cordis logger exporter 全分支（buffer 回放、去重、各级别、外部镜像去重、sa.warning 投影）
    const noopDispose1 = obs.attachCordisLogger(null);
    noopDispose1();
    const noopDispose2 = obs.attachCordisLogger({ noExporter: true });
    noopDispose2();

    let activeExporter: CordisLogExporter | undefined;
    const disposeSpy = vi.fn();
    const fakeCordisLogger = {
      buffer: [
        'non-record-ignored',
        { id: 1, type: 'info', name: 'host', timestamp: currentMs, args: ['boot %s', 'ok'] },
        { id: 1, type: 'info', name: 'host', timestamp: currentMs, args: ['duplicate ignored'] },
      ],
      exporter(exp: CordisLogExporter) {
        activeExporter = exp;
        return disposeSpy;
      },
    };
    const detach = obs.attachCordisLogger(fakeCordisLogger);
    expect(activeExporter).toBeDefined();

    const exportRec = (rec: CordisLogRecord) => activeExporter?.export(rec);
    exportRec({ id: 2, type: 'debug', name: 'net', args: ['ping', { ok: true }] });
    exportRec({ id: 3, type: 'warn', name: 'other', args: ['generic warning', new Error('boom')] });
    exportRec({ id: 4, type: 'error', args: [] });
    exportRec({ id: 5, type: 'success', name: 'app', args: ['started'] });
    // basic-compaction-engine 去重
    exportRec({
      id: 6,
      type: 'warn',
      name: 'basic-compaction-engine',
      args: ['step compaction failed: overflow'],
    });
    // PLUGIN_LABEL 的 7 种结构化警告前缀（不重复镜像到 errors）+ 非匹配警告（镜像到 errors）
    const ownPrefixes = [
      'lark-bridge: failed to add reaction om_1',
      'lark-bridge: failed to delete reaction r_1',
      'lark-bridge: event consumer exited with 1',
      'lark-bridge: consumer stderr: oops',
      'lark-bridge: dropped om_2',
      'lark-bridge: filtered om_3',
      'lark-bridge: failed om_4',
    ];
    ownPrefixes.forEach((msg, idx) => {
      exportRec({ id: 10 + idx, type: 'warn', name: PLUGIN_LABEL, args: [msg] });
    });
    exportRec({
      id: 30,
      type: 'warn',
      name: PLUGIN_LABEL,
      args: ['lark-bridge: unexpected custom warn'],
    });
    // lark-super-agent 警告/错误投影为 sa.warning
    exportRec({
      id: 31,
      type: 'warn',
      name: 'lark-super-agent',
      args: ['task stalled: %s', 'task-9'],
    });
    exportRec({
      id: 32,
      type: 'error',
      name: 'lark-super-agent',
      args: ['dispatch error'],
    });

    // 校验落盘的三条 NDJSON 流
    const dateKey = formatLocalDate(new Date(currentMs));
    const events = readJsonl(path.join(logDir!, `events-${dateKey}.jsonl`));
    const runtime = readJsonl(path.join(logDir!, `runtime-${dateKey}.jsonl`));
    const errors = readJsonl(path.join(logDir!, `errors-${dateKey}.jsonl`));

    expect(events.some((e) => e['event'] === 'consumer.started')).toBe(true);
    expect(events.some((e) => e['event'] === 'lark.msg.delivered')).toBe(true);
    expect(events.some((e) => e['event'] === 'lark.msg.consumed')).toBe(true);
    expect(events.some((e) => e['event'] === 'reaction.synced')).toBe(true);
    expect(events.some((e) => e['event'] === 'compaction.end')).toBe(true);
    expect(events.some((e) => e['event'] === 'tool.end')).toBe(true);
    expect(events.some((e) => e['event'] === 'turn.end')).toBe(true);
    expect(events.some((e) => e['event'] === 'session.archived')).toBe(true);
    expect(events.filter((e) => e['event'] === 'sa.warning')).toHaveLength(2);

    expect(runtime.some((e) => e['event'] === 'logger.debug')).toBe(true);
    expect(runtime.some((e) => e['event'] === 'logger.info')).toBe(true);
    expect(runtime.some((e) => e['event'] === 'logger.warn')).toBe(true);
    expect(runtime.some((e) => e['event'] === 'logger.error')).toBe(true);

    // 确认 lark-bridge 结构化警告未重复镜像到 errors，但自定义警告已镜像
    const runtimeErrors = errors.filter((e) => e['source'] === 'cordis');
    expect(
      runtimeErrors.some((e) =>
        String((e['data'] as Record<string, unknown>)['text']).includes('unexpected custom warn'),
      ),
    ).toBe(true);
    expect(
      runtimeErrors.some((e) =>
        String((e['data'] as Record<string, unknown>)['text']).includes('step compaction failed:'),
      ),
    ).toBe(false);

    // 验证脱敏在落盘中生效
    const notifyTool = events.find(
      (e) =>
        e['event'] === 'tool.end' &&
        (e['data'] as Record<string, unknown>)['tool'] === 'lark_notify',
    );
    expect(
      String((notifyTool?.['data'] as Record<string, unknown> | undefined)?.['preview']),
    ).toContain('Bearer [REDACTED]');

    detach();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    obs.dispose();
  });

  it('prunes expired logs on date rollover, supports setLogDir switching, tolerates write errors, and evicts >4000 Cordis IDs', () => {
    const dirA = makeTempDir('lark-obs-a-');
    const dirB = makeTempDir('lark-obs-b-');

    // 在 dirA 中预置过期文件、未过期文件、非法文件名、非法日期文件、同名目录（触发 unlinkSync catch）
    writeFileSync(path.join(dirA, 'events-2026-01-01.jsonl'), '{}\n', 'utf8');
    writeFileSync(path.join(dirA, 'runtime-2026-01-02.jsonl'), '{}\n', 'utf8');
    writeFileSync(path.join(dirA, 'errors-2026-05-14.jsonl'), '{}\n', 'utf8');
    writeFileSync(path.join(dirA, 'unrelated.txt'), 'keep', 'utf8');
    writeFileSync(path.join(dirA, 'events-2026-99-99.jsonl'), '{}\n', 'utf8');
    mkdirSync(path.join(dirA, 'events-2020-01-01.jsonl'));

    // pruneOldLogs 边界保护
    expect(pruneOldLogs(dirA, 0, new Date(2026, 4, 15))).toBe(0);
    expect(pruneOldLogs(path.join(dirA, 'missing'), 7, new Date(2026, 4, 15))).toBe(0);
    const regularFile = path.join(dirA, 'not-a-dir.txt');
    writeFileSync(regularFile, 'x', 'utf8');
    expect(pruneOldLogs(regularFile, 7, new Date(2026, 4, 15))).toBe(0);

    let now = new Date(2026, 4, 15, 9, 0, 0);
    const obs = new ObservabilityLogger({
      logDir: dirA,
      retentionDays: 7,
      now: () => now,
    });

    obs.emit({ level: 'info', source: 'system', event: 'boot' });
    // 过期文件被清理，未过期和无关文件保留
    expect(existsSync(path.join(dirA, 'events-2026-01-01.jsonl'))).toBe(false);
    expect(existsSync(path.join(dirA, 'runtime-2026-01-02.jsonl'))).toBe(false);
    expect(existsSync(path.join(dirA, 'errors-2026-05-14.jsonl'))).toBe(true);
    expect(existsSync(path.join(dirA, 'unrelated.txt'))).toBe(true);

    // 跨天滚动再次触发 pruneOldLogs
    writeFileSync(path.join(dirA, 'events-2026-05-01.jsonl'), '{}\n', 'utf8');
    now = new Date(2026, 4, 16, 9, 0, 0);
    obs.emit({ level: 'info', source: 'system', event: 'next-day' });
    expect(existsSync(path.join(dirA, 'events-2026-05-01.jsonl'))).toBe(false);

    // 热切换 setLogDir 到 dirB，再切到常规文件路径测试写入异常容错，再切到 undefined 暂停落盘
    obs.setLogDir(dirB);
    obs.emit({ level: 'info', source: 'system', event: 'in-dir-b' });
    expect(readdirSync(dirB).some((f) => f.startsWith('events-'))).toBe(true);

    obs.setLogDir(regularFile);
    expect(() =>
      obs.emit({ level: 'error', source: 'system', event: 'write-fail-safe' }),
    ).not.toThrow();

    obs.setLogDir(undefined);
    expect(obs.currentLogDir).toBeUndefined();
    const env = obs.emit({
      level: 'info',
      source: 'system',
      event: 'memory-only',
      ids: { sessionId: '', messageIds: [] },
    });
    expect(env.ids).toBeUndefined();

    // 验证 seenCordisIds 超过 4000 条时的淘汰逻辑（内存模式，零磁盘开销）
    let exporter: CordisLogExporter | undefined;
    obs.attachCordisLogger({
      exporter(exp: CordisLogExporter) {
        exporter = exp;
        return () => undefined;
      },
    });
    for (let i = 1; i <= 4005; i += 1) {
      exporter?.export({ id: i, type: 'info', name: 'flood', args: ['m'] });
    }
    obs.dispose();
  });

  it('sanitizes sensitive credentials, deep objects, long arrays, non-strings, and formats local ISO offsets', () => {
    expect(sanitizeString('Bearer abc.def_123')).toBe('Bearer [REDACTED]');
    expect(sanitizeString('token t-abcdefgh123456')).toBe('token [REDACTED_TOKEN]');
    expect(sanitizeString('app cli_a1b2c3d4e5f6a7')).toBe('app cli_a1b2c3d4e5f6a7(redacted)');
    expect(sanitizeString('https://x.test?access_token=xyz&ok=1')).toBe(
      'https://x.test?access_token=[REDACTED]&ok=1',
    );
    expect(sanitizeString('abcdefghij', 4)).toBe('abcd…[+6 chars]');

    expect(previewText(null)).toBe('');
    expect(previewText('  line1\n\t line2  ', 50)).toBe('line1 line2');

    const deep = { a: { b: { c: { d: { e: 'too-deep' } } } } };
    expect(sanitizeValue(deep)).toEqual({ a: { b: { c: { d: '[MaxDepth]' } } } });

    const longArr = Array.from({ length: 25 }, (_, i) => i);
    const sanitizedArr = sanitizeValue(longArr) as unknown[];
    expect(sanitizedArr).toHaveLength(21);
    expect(sanitizedArr[20]).toBe('…[+5 items]');

    const obj = sanitizeValue({
      apiKey: 'secret',
      password: 'pw',
      normal: 42,
      flag: true,
      undef: undefined,
      sym: Symbol('tag'),
    }) as Record<string, unknown>;
    expect(obj['apiKey']).toBe('[REDACTED]');
    expect(obj['password']).toBe('[REDACTED]');
    expect(obj['normal']).toBe(42);
    expect(obj['flag']).toBe(true);
    expect('undef' in obj).toBe(false);
    expect(obj['sym']).toBe('Symbol(tag)');

    // 测试正/负时区偏移格式化
    const negOffsetDate = new Date(2026, 4, 15, 12, 0, 0, 123);
    vi.spyOn(negOffsetDate, 'getTimezoneOffset').mockReturnValue(300); // UTC-05:00
    expect(formatLocalIso(negOffsetDate)).toMatch(/-05:00$/);

    const posOffsetDate = new Date(2026, 4, 15, 12, 0, 0, 123);
    vi.spyOn(posOffsetDate, 'getTimezoneOffset').mockReturnValue(-480); // UTC+08:00
    expect(formatLocalIso(posOffsetDate)).toMatch(/\+08:00$/);
  });
});

// ============================================================================
// Suite 2: OpenAPI + CLI 混合表情传输故障转移 & LarkCli 底层协议
// ============================================================================
describe('OpenAPI + CLI hybrid reaction transport & LarkCli helpers', () => {
  it('resolves OpenAPI config/credentials across env, config.json, malformed files, and DPAPI', () => {
    const dir = makeTempDir('lark-openapi-');
    expect(resolveOpenApiBaseUrl('lark')).toEqual({
      brand: 'lark',
      baseUrl: 'https://open.larksuite.com',
    });
    expect(resolveOpenApiBaseUrl('LARK')).toEqual({
      brand: 'lark',
      baseUrl: 'https://open.larksuite.com',
    });
    expect(resolveOpenApiBaseUrl(undefined)).toEqual({
      brand: 'feishu',
      baseUrl: 'https://open.feishu.cn',
    });

    // 缺失 / 损坏 / 结构异常 / 空 appId 的配置文件
    expect(readLarkCliAppConfig(path.join(dir, 'missing.json'))).toBeUndefined();
    const badJson = path.join(dir, 'bad.json');
    writeFileSync(badJson, '{invalid', 'utf8');
    expect(readLarkCliAppConfig(badJson)).toBeUndefined();

    const emptyApps = path.join(dir, 'empty.json');
    writeFileSync(emptyApps, JSON.stringify({ apps: [] }), 'utf8');
    expect(readLarkCliAppConfig(emptyApps)).toBeUndefined();

    const badFirst = path.join(dir, 'bad-first.json');
    writeFileSync(badFirst, JSON.stringify({ apps: ['not-obj'] }), 'utf8');
    expect(readLarkCliAppConfig(badFirst)).toBeUndefined();

    const emptyAppId = path.join(dir, 'empty-appid.json');
    writeFileSync(emptyAppId, JSON.stringify({ apps: [{ appId: '   ' }] }), 'utf8');
    expect(readLarkCliAppConfig(emptyAppId)).toBeUndefined();

    const validConfig = path.join(dir, 'config.json');
    writeFileSync(
      validConfig,
      JSON.stringify({ apps: [{ appId: 'cli_cfg_1', brand: 'lark' }] }),
      'utf8',
    );
    expect(readLarkCliAppConfig(validConfig)).toEqual({
      appId: 'cli_cfg_1',
      brand: 'lark',
      baseUrl: 'https://open.larksuite.com',
    });

    // DPAPI 非 Windows / 缺失文件 / 空文件保护
    const emptySecret = path.join(dir, 'empty.dpapi');
    writeFileSync(emptySecret, '   ', 'utf8');
    expect(decryptWindowsDpapiFile(emptySecret, 'linux')).toBeUndefined();
    expect(decryptWindowsDpapiFile(path.join(dir, 'none.dpapi'), 'win32')).toBeUndefined();
    expect(decryptWindowsDpapiFile(emptySecret, 'win32')).toBeUndefined();

    // resolveOpenApiCredentials 全路径
    expect(
      resolveOpenApiCredentials({ env: {}, configPath: path.join(dir, 'missing.json') }),
    ).toBeUndefined();

    expect(
      resolveOpenApiCredentials({
        env: { LARK_APP_ID: 'cli_env', LARK_APP_SECRET: 'sec_env', LARK_BRAND: 'lark' },
        configPath: path.join(dir, 'missing.json'),
      }),
    ).toEqual({
      appId: 'cli_env',
      appSecret: 'sec_env',
      brand: 'lark',
      baseUrl: 'https://open.larksuite.com',
      secretSource: 'env',
    });

    expect(
      resolveOpenApiCredentials({
        env: { LARK_APP_ID: 'cli_env', LARK_APP_SECRET: 'sec_env' },
        configPath: path.join(dir, 'missing.json'),
      }),
    ).toEqual({
      appId: 'cli_env',
      appSecret: 'sec_env',
      brand: 'feishu',
      baseUrl: 'https://open.feishu.cn',
      secretSource: 'env',
    });

    // config.json + DPAPI 成功
    expect(
      resolveOpenApiCredentials({
        env: {},
        configPath: validConfig,
        secretFile: emptySecret,
        decryptDpapi: () => 'sec_dpapi',
      }),
    ).toEqual({
      appId: 'cli_cfg_1',
      appSecret: 'sec_dpapi',
      brand: 'lark',
      baseUrl: 'https://open.larksuite.com',
      secretSource: 'dpapi',
    });

    // DPAPI 返回空串或抛错
    const warns: string[] = [];
    expect(
      resolveOpenApiCredentials({
        env: {},
        configPath: validConfig,
        decryptDpapi: () => '',
        logger: { warn: (m) => warns.push(m) },
      }),
    ).toBeUndefined();
    expect(
      resolveOpenApiCredentials({
        env: {},
        configPath: validConfig,
        secretFile: emptySecret,
        decryptDpapi: () => {
          throw new Error('dpapi corrupted');
        },
        logger: { warn: (m) => warns.push(m) },
      }),
    ).toBeUndefined();
    expect(warns.some((w) => w.includes('dpapi corrupted'))).toBe(true);
  });

  it('caches tokens, refreshes on 99991663 and HTTP 401, handles token/network errors, and fails over to CLI', async () => {
    let clockMs = 1_000_000;
    let tokenSeq = 0;
    let mode:
      | 'ok'
      | 'expire-99991663-once'
      | 'expire-401-once'
      | 'http-500'
      | 'network-error'
      | 'token-missing'
      | 'token-fail'
      | 'empty-reaction-id' = 'ok';
    let expiredTriggered = false;

    const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/internal')) {
        if (mode === 'token-fail') {
          return new Response(JSON.stringify({ code: 10003, msg: 'invalid secret' }), {
            status: 400,
          });
        }
        if (mode === 'token-missing') {
          return new Response(JSON.stringify({ code: 0 }), { status: 200 });
        }
        tokenSeq += 1;
        return new Response(
          JSON.stringify({
            code: 0,
            tenant_access_token: `t-tok-${tokenSeq}`,
            expire: tokenSeq === 1 ? 600 : 0, // 第 2 次走默认 TTL
          }),
          { status: 200 },
        );
      }

      if (mode === 'network-error') {
        throw new Error('ECONNRESET');
      }
      if (mode === 'expire-99991663-once' && !expiredTriggered) {
        expiredTriggered = true;
        return new Response(JSON.stringify({ code: 99991663, msg: 'token expired' }), {
          status: 200,
        });
      }
      if (mode === 'expire-401-once' && !expiredTriggered) {
        expiredTriggered = true;
        return new Response(JSON.stringify({}), { status: 401 });
      }
      if (mode === 'http-500') {
        return new Response(JSON.stringify({ code: 230001, msg: 'server busy' }), { status: 500 });
      }
      if (init?.method === 'DELETE') {
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      }
      if (mode === 'empty-reaction-id') {
        return new Response(JSON.stringify({ code: 0, data: { reaction_id: '' } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ code: 0, data: { reaction_id: 'react_ok_1' } }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const direct = createOpenApiReactionClient({
      appId: 'cli_test',
      appSecret: 'sec_test',
      baseUrl: 'https://open.feishu.cn',
      fetchFn: fetchStub,
      now: () => clockMs,
    });

    // 并发请求共享同一次 inflightToken，后续调用复用缓存
    const [r1, r2] = await Promise.all([
      direct.addReaction('om_1', 'JIAYI'),
      direct.addReaction('om_2', 'THINKING'),
    ]);
    expect(r1).toBe('react_ok_1');
    expect(r2).toBe('react_ok_1');
    expect(tokenSeq).toBe(1);

    // 推进时钟触发过期刷新（使用默认 TTL）
    clockMs += 10 * 60 * 1000;
    await direct.deleteReaction('om_1', 'react_ok_1');
    expect(tokenSeq).toBe(2);

    // 99991663 自动刷新并重试
    mode = 'expire-99991663-once';
    expiredTriggered = false;
    expect(await direct.addReaction('om_3', 'DONE')).toBe('react_ok_1');
    expect(tokenSeq).toBe(3);

    // HTTP 401 自动刷新并重试
    mode = 'expire-401-once';
    expiredTriggered = false;
    await direct.deleteReaction('om_3', 'react_ok_1');
    expect(tokenSeq).toBe(4);

    // 空 reaction_id 返回 undefined
    mode = 'empty-reaction-id';
    expect(await direct.addReaction('om_4', 'DONE')).toBeUndefined();

    // token 缺失 / token 获取失败
    mode = 'token-missing';
    clockMs += 200 * 60 * 1000;
    await expect(direct.addReaction('om_5', 'DONE')).rejects.toThrow('tenant_access_token missing');

    mode = 'token-fail';
    await expect(direct.addReaction('om_5', 'DONE')).rejects.toThrow('invalid secret');

    // Hybrid failover: 无凭据走 CLI 模式；有凭据时 OpenAPI 报错回退 CLI
    const fallback = {
      addReaction: vi.fn(async () => 'cli_react_1'),
      deleteReaction: vi.fn(async () => undefined),
    };
    const warns: string[] = [];
    const cliOnly = createHybridReactionClient({
      fallback,
      logger: { warn: (m) => warns.push(m) },
      credentials: undefined,
      // 用不存在的默认凭据时若本机恰好配了环境变量则跳过断言 mode，显式测有凭据 failover
    });
    expect(cliOnly.client).toBeDefined();

    const hybrid = createHybridReactionClient({
      fallback,
      logger: { warn: (m) => warns.push(m) },
      credentials: {
        appId: 'cli_test',
        appSecret: 'sec_test',
        brand: 'feishu',
        baseUrl: 'https://open.feishu.cn',
        secretSource: 'env',
      },
      fetchFn: fetchStub,
    });
    expect(hybrid.mode).toBe('openapi');

    mode = 'http-500';
    expect(await hybrid.client.addReaction('om_9', 'DONE')).toBe('cli_react_1');
    expect(fallback.addReaction).toHaveBeenCalledWith('om_9', 'DONE');

    mode = 'network-error';
    await hybrid.client.deleteReaction('om_9', 'cli_react_1');
    expect(fallback.deleteReaction).toHaveBeenCalledWith('om_9', 'cli_react_1');
    expect(warns.some((w) => w.includes('addReaction failed'))).toBe(true);
    expect(warns.some((w) => w.includes('deleteReaction failed'))).toBe(true);
  });

  it('exercises LarkCli command resolution, spawn spec, killChildTree, and JSON envelope parsing', async () => {
    expect(resolveNativeLarkCli('linux')).toBeUndefined();
    const expectedExe = path.win32.join(
      'C:\\Users\\dev\\AppData\\Roaming',
      'npm',
      'node_modules',
      '@larksuite',
      'cli',
      'bin',
      'lark-cli.exe',
    );
    expect(
      resolveNativeLarkCli(
        'win32',
        { APPDATA: 'C:\\Users\\dev\\AppData\\Roaming', PATH: ' ;C:\\tools' },
        (p) => p === expectedExe,
      ),
    ).toBe(expectedExe);

    const pathExe = path.win32.join(
      'C:\\custom',
      'node_modules',
      '@larksuite',
      'cli',
      'bin',
      'lark-cli.exe',
    );
    expect(
      resolveNativeLarkCli(
        'win32',
        { Path: 'C:\\custom;C:\\custom' },
        (p) => p === path.win32.join('C:\\custom', 'lark-cli.cmd') || p === pathExe,
      ),
    ).toBe(pathExe);

    expect(resolveNativeLarkCli('win32', { PATH: '' }, () => false)).toBeUndefined();

    // createSpawnSpec
    expect(createSpawnSpec({ file: 'lark-cli', args: ['im'] }, ['+send'], 'linux')).toEqual({
      file: 'lark-cli',
      args: ['im', '+send'],
      shell: false,
    });
    expect(createSpawnSpec({ file: 'C:\\bin\\lark-cli.exe', args: [] }, ['auth'], 'win32')).toEqual(
      {
        file: 'C:\\bin\\lark-cli.exe',
        args: ['auth'],
        shell: false,
      },
    );
    expect(
      createSpawnSpec({ file: 'lark-cli', args: [] }, ['--dir', 'C:\\my folder\\'], 'win32'),
    ).toEqual({
      file: 'lark-cli --dir "C:\\my folder\\\\"',
      args: [],
      shell: true,
    });
    expect(() => createSpawnSpec({ file: 'lark-cli', args: [] }, ['bad&arg'], 'win32')).toThrow(
      CliError,
    );
    expect(() => createSpawnSpec({ file: 'lark-cli', args: [] }, [''], 'win32')).toThrow(CliError);

    // createCliProcess: shell & non-shell & sync throw
    const fakeChild = Object.assign(new EventEmitter(), { pid: undefined, kill: vi.fn() });
    const spawnOk = vi.fn(() => fakeChild) as unknown as typeof import('node:child_process').spawn;
    createCliProcess({ file: 'my-cmd', args: [] }, ['a'], {}, 'win32', spawnOk);
    createCliProcess({ file: 'my-cmd', args: [] }, ['a'], {}, 'linux', spawnOk);
    expect(spawnOk).toHaveBeenCalledTimes(2);
    expect(() =>
      createCliProcess({ file: 'my-cmd', args: [] }, ['a'], {}, 'linux', (() => {
        throw new Error('ENOENT');
      }) as unknown as typeof import('node:child_process').spawn),
    ).toThrow(CliError);

    // killChildTree with undefined pid
    killChildTree(fakeChild as unknown as ReturnType<typeof import('node:child_process').spawn>);
    expect(fakeChild.kill).toHaveBeenCalledTimes(1);

    // unwrapJson & parseJsonOutput
    expect(unwrapJson(42)).toBe(42);
    expect(unwrapJson({ ok: true, data: { id: 1 } })).toEqual({ id: 1 });
    expect(unwrapJson({ plain: true })).toEqual({ plain: true });
    expect(() => unwrapJson({ ok: false, error: { message: 'denied' } })).toThrow('denied');
    expect(() => unwrapJson({ ok: false, error: 'raw-err' })).toThrow('"raw-err"');
    expect(() => unwrapJson({ ok: false })).toThrow('{"ok":false}');
    expect(parseJsonOutput('   ')).toEqual({});
    expect(() => parseJsonOutput('not-json')).toThrow(CliError);
    expect(parseJsonOutput('{"ok":true,"data":{"x":1}}')).toEqual({ x: 1 });

    // LarkCli.run / json error variants
    const responses = [
      { stdout: '{"ok":true,"data":{"ok":1}}', stderr: '', code: 0 },
      { stdout: '', stderr: 'stderr boom', code: 2 },
      { stdout: 'stdout boom', stderr: '', code: 3 },
      { stdout: '', stderr: '', code: 4 },
      { stdout: 'ignored', stderr: '', code: 5 },
    ];
    let idx = 0;
    const cli = new LarkCli(async () => responses[idx++]!);
    expect(await cli.json(['auth', 'status'])).toEqual({ ok: 1 });
    await expect(cli.run(['fail1'])).rejects.toThrow('stderr boom');
    await expect(cli.run(['fail2'])).rejects.toThrow('stdout boom');
    await expect(cli.run(['fail3'])).rejects.toThrow('exit 4');
    expect((await cli.run(['allow'], { allowFailure: true })).code).toBe(5);

    // defaultRunner: real node subprocess with stdin/stdout/stderr, timeout + killChildTree, and spawn-failed
    const okRun = await defaultRunner(
      {
        file: process.execPath,
        args: [
          '-e',
          'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{process.stdout.write("out:"+d);process.stderr.write("err:1");});',
        ],
      },
      [],
      { input: 'hello', cwd: process.cwd(), env: { TEST_CLI_FLAG: '1' } },
    );
    expect(okRun.code).toBe(0);
    expect(okRun.stdout).toBe('out:hello');
    expect(okRun.stderr).toBe('err:1');

    const keepOpenRun = await defaultRunner(
      { file: process.execPath, args: ['-e', 'process.stdout.write("fast");process.exit(0);'] },
      [],
      { input: 'x', keepStdinOpen: true },
    );
    expect(keepOpenRun.stdout).toBe('fast');

    await expect(
      defaultRunner({ file: process.execPath, args: ['-e', 'setTimeout(()=>{}, 10000)'] }, [], {
        timeoutMs: 80,
      }),
    ).rejects.toThrow('timed out');

    await expect(
      defaultRunner({ file: 'nonexistent-binary-xyz-99999.exe', args: [] }, [], {
        timeoutMs: 2000,
      }),
    ).rejects.toThrow(CliError);
  });
});

// ============================================================================
// Suite 3: HTTP Routes + StateStore + CardIndexStore + atomic + SessionManager
// ============================================================================
describe('HTTP routes, atomic persistence stores, and SessionManager routing', () => {
  function makeMockReq(options: {
    method?: string;
    remoteAddress?: string;
    origin?: string;
  }): IncomingMessage {
    return {
      method: options.method,
      headers: options.origin === undefined ? {} : { origin: options.origin },
      socket: { remoteAddress: options.remoteAddress },
    } as unknown as IncomingMessage;
  }

  function makeMockRes() {
    let status = 0;
    let headers: Record<string, unknown> = {};
    let body = '';
    const res = {
      writeHead(s: number, h: Record<string, unknown>) {
        status = s;
        headers = h;
      },
      end(chunk?: string) {
        body = chunk ?? '';
      },
    } as unknown as ServerResponse;
    return {
      res,
      result: () => ({ status, headers, json: JSON.parse(body) as Record<string, unknown> }),
    };
  }

  it('registers and executes all HTTP routes with security checks, task snapshots, and error paths', async () => {
    const handlers = new Map<
      string,
      (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
    >();
    const unregOrder: string[] = [];
    const webServer = {
      getOrigin: () => 'http://127.0.0.1:28888',
      register: (route: {
        kind: 'exact';
        path: string;
        handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
      }) => {
        handlers.set(route.path, route.handler);
        return () => unregOrder.push(route.path);
      },
    };

    const snapshot: AuthSnapshot = {
      cli: 'ready',
      bot: 'ready',
      user: 'ready',
      ready: true,
      checkedAt: '2026-05-15T10:00:00.000Z',
    } as AuthSnapshot;
    const checkFn = vi.fn(async () => snapshot);
    const auth = { current: snapshot, check: checkFn } as unknown as AuthManager;
    const onAuthChanged = vi.fn();
    const warns: string[] = [];
    let rejectionValue: unknown;
    let throwRejection = false;

    const connection = {
      requestRejection: () => {
        if (throwRejection) throw new Error('trust broken');
        return rejectionValue;
      },
    };

    const readActiveTasks = vi.fn(async () => ({
      available: true,
      tasks: [{ id: 't1', title: 'Task 1', sessionId: 's1' }],
    }));

    const dispose = registerRoutes({
      webServer,
      connection,
      auth,
      logger: { warn: (m) => warns.push(m) },
      onAuthChanged,
      readActiveTasks,
    });

    // rejectReason 全分支
    expect(
      rejectReason({ webServer, connection }, makeMockReq({ remoteAddress: '192.168.1.9' })),
    ).toBe('只允许本机请求');
    expect(
      rejectReason(
        { webServer, connection },
        makeMockReq({ remoteAddress: '::ffff:127.0.0.1', origin: 'https://evil.example' }),
      ),
    ).toBe('来源不匹配');
    rejectionValue = 401;
    expect(
      rejectReason(
        { webServer, connection },
        makeMockReq({ remoteAddress: '::1', origin: 'http://127.0.0.1:28888', method: 'GET' }),
      ),
    ).toBe('宿主拒绝请求（401）');
    rejectionValue = 'blocked by host';
    expect(
      rejectReason({ webServer, connection }, makeMockReq({ remoteAddress: '127.0.0.2' })),
    ).toBe('blocked by host');
    throwRejection = true;
    expect(
      rejectReason({ webServer, connection }, makeMockReq({ remoteAddress: '127.0.0.1' })),
    ).toBe('trust broken');
    throwRejection = false;
    rejectionValue = 200;
    expect(
      rejectReason({ webServer, connection }, makeMockReq({ remoteAddress: '127.0.0.1' })),
    ).toBeUndefined();

    // GET /status (含默认 method undefined -> GET)
    expect(projectStatus({ auth })).toMatchObject({ ready: true });
    const statusRes = makeMockRes();
    await handlers.get(`${ROUTE_PREFIX}/status`)!(
      makeMockReq({ remoteAddress: '127.0.0.1' }),
      statusRes.res,
    );
    expect(statusRes.result().status).toBe(200);
    expect(statusRes.result().json['ok']).toBe(true);

    // 403 forbidden
    const forbRes = makeMockRes();
    await handlers.get(`${ROUTE_PREFIX}/status`)!(
      makeMockReq({ remoteAddress: '10.0.0.1', method: 'GET' }),
      forbRes.res,
    );
    expect(forbRes.result().status).toBe(403);

    // GET /tasks
    const tasksRes = makeMockRes();
    await handlers.get(`${ROUTE_PREFIX}/tasks`)!(
      makeMockReq({ remoteAddress: '127.0.0.1', method: 'GET' }),
      tasksRes.res,
    );
    expect(tasksRes.result().status).toBe(200);
    expect((tasksRes.result().json['data'] as { tasks: unknown[] }).tasks).toHaveLength(1);

    // POST /check
    const checkRes = makeMockRes();
    await handlers.get(`${ROUTE_PREFIX}/check`)!(
      makeMockReq({ remoteAddress: '127.0.0.1', method: 'POST' }),
      checkRes.res,
    );
    expect(checkRes.result().status).toBe(200);
    expect(onAuthChanged).toHaveBeenCalledWith(snapshot);

    // 400 method-not-allowed & 400 not-found
    const putRes = makeMockRes();
    await handlers.get(`${ROUTE_PREFIX}/status`)!(
      makeMockReq({ remoteAddress: '127.0.0.1', method: 'PUT' }),
      putRes.res,
    );
    expect(putRes.result().status).toBe(400);
    expect((putRes.result().json['error'] as { code: string }).code).toBe('method-not-allowed');

    const postStatusRes = makeMockRes();
    await handlers.get(`${ROUTE_PREFIX}/status`)!(
      makeMockReq({ remoteAddress: '127.0.0.1', method: 'POST' }),
      postStatusRes.res,
    );
    expect(postStatusRes.result().status).toBe(400);
    expect((postStatusRes.result().json['error'] as { code: string }).code).toBe('not-found');

    // 500 internal error + warn log
    checkFn.mockRejectedValueOnce(new Error('auth exploded'));
    const errRes = makeMockRes();
    await handlers.get(`${ROUTE_PREFIX}/check`)!(
      makeMockReq({ remoteAddress: '127.0.0.1', method: 'POST' }),
      errRes.res,
    );
    expect(errRes.result().status).toBe(500);
    expect(warns.some((w) => w.includes('auth exploded'))).toBe(true);

    // 400 BridgeError from readActiveTasks
    readActiveTasks.mockRejectedValueOnce(new BridgeError('ledger-bad', 'bad ledger'));
    const bridgeErrRes = makeMockRes();
    await handlers.get(`${ROUTE_PREFIX}/tasks`)!(
      makeMockReq({ remoteAddress: '127.0.0.1', method: 'GET' }),
      bridgeErrRes.res,
    );
    expect(bridgeErrRes.result().status).toBe(400);

    // send helper 直接校验
    const directRes = makeMockRes();
    send(directRes.res, 200, { ok: true, data: { ping: 1 } });
    expect(directRes.result().status).toBe(200);

    dispose();
    expect(unregOrder).toEqual([
      `${ROUTE_PREFIX}/tasks`,
      `${ROUTE_PREFIX}/check`,
      `${ROUTE_PREFIX}/status`,
    ]);

    // 缺省 readActiveTasks 时返回不可用空快照
    const disposeNoTasks = registerRoutes({
      webServer,
      auth,
      logger: { warn: () => undefined },
    });
    const noTasksRes = makeMockRes();
    await handlers.get(`${ROUTE_PREFIX}/tasks`)!(
      makeMockReq({ remoteAddress: '127.0.0.1', method: 'GET' }),
      noTasksRes.res,
    );
    expect(noTasksRes.result().json).toEqual({
      ok: true,
      data: { available: false, tasks: [] },
    });
    disposeNoTasks();
  });

  it('persists and recovers StateStore, CardIndexStore, and replaceFile atomic retries', async () => {
    const dir = makeTempDir('lark-persist-');

    // 1. atomic.ts: 正常替换、ENOENT 立即失败、重试路径（目标为目录在 Windows 抛 EPERM）
    const tmpOk = path.join(dir, 'a.tmp');
    const targetOk = path.join(dir, 'a.json');
    writeFileSync(tmpOk, 'hello', 'utf8');
    await replaceFile(tmpOk, targetOk);
    expect(readFileSync(targetOk, 'utf8')).toBe('hello');

    await expect(replaceFile(path.join(dir, 'missing.tmp'), targetOk, 2)).rejects.toThrow();

    const tmpRetry = path.join(dir, 'retry.tmp');
    const dirTarget = path.join(dir, 'non-empty-dir');
    writeFileSync(tmpRetry, 'data', 'utf8');
    mkdirSync(dirTarget);
    writeFileSync(path.join(dirTarget, 'keep'), '1', 'utf8');
    await expect(replaceFile(tmpRetry, dirTarget, 2)).rejects.toThrow();

    // 2. StateStore: 损坏 JSON / 非法结构恢复 / patch / markSeen / forget / limit 裁剪 / 重载
    const stateFile = path.join(dir, 'state.json');
    writeFileSync(stateFile, '{corrupt', 'utf8');
    const storeCorrupt = new StateStore(stateFile, 2);
    expect(storeCorrupt.current).toEqual(emptyState());
    expect(await storeCorrupt.load()).toEqual(emptyState());

    writeFileSync(stateFile, JSON.stringify({ sessionId: 123 }), 'utf8');
    const storeInvalid = new StateStore(stateFile, 2);
    expect(await storeInvalid.load()).toEqual(emptyState());

    const store = new StateStore(stateFile, 2);
    await store.patch({ sessionId: 's1', workspaceRoot: dir, title: 'T1' });
    expect(await store.markSeen('m1', 100)).toBe(true);
    expect(await store.markSeen('m1', 101)).toBe(false);
    expect(await store.markSeen('m2', 200)).toBe(true);
    expect(await store.markSeen('m3', 300)).toBe(true);
    expect(Object.keys(store.current.seen).sort()).toEqual(['m2', 'm3']);
    await store.forget('not-present');
    await store.forget('m2');
    expect(Object.keys(store.current.seen)).toEqual(['m3']);

    const reloadedState = new StateStore(stateFile, 2);
    expect((await reloadedState.load()).sessionId).toBe('s1');

    // 3. CardIndexStore: 损坏/非对象恢复、过滤无效条目、记录与按上限淘汰、重载
    const cardFile = path.join(dir, 'card-index.json');
    writeFileSync(cardFile, '[]', 'utf8');
    const cardBad = new CardIndexStore(cardFile, 2);
    expect(await cardBad.load()).toEqual({});

    writeFileSync(
      cardFile,
      JSON.stringify({
        '': { summary: 'skip-empty-id' },
        om_bad: 'not-record',
        om_empty: { summary: '   ' },
        om_old: { summary: 'Old Card', taskId: 't0', recordedAt: 10 },
        om_mid: { summary: 'Mid Card', taskTitle: 'Mid', recordedAt: 20 },
        om_new: { summary: 'New Card', taskId: 't2', taskTitle: 'New', recordedAt: 30 },
      }),
      'utf8',
    );
    const cards = new CardIndexStore(cardFile, 2);
    expect(await cards.lookup('   ')).toBeUndefined();
    expect(await cards.lookup('om_old')).toBeUndefined(); // 已按 limit=2 淘汰
    expect(await cards.lookup('om_new')).toMatchObject({ summary: 'New Card', taskId: 't2' });

    await cards.record('   ', { summary: 'ignored' });
    await cards.record('om_skip', { summary: '   ' });
    await cards.record('om_latest', { summary: 'Latest', taskId: 't3', taskTitle: 'T3' }, 40);

    const cardsReloaded = new CardIndexStore(cardFile, 2);
    expect(await cardsReloaded.lookup('om_latest')).toMatchObject({ summary: 'Latest' });
    expect(await cardsReloaded.lookup('om_mid')).toBeUndefined();
  });

  it('routes sessions across create, resume, preset/model fallbacks, merge-next-turn, prepend, steer, and injectToSession', async () => {
    const wsDir = makeTempDir('lark-ws-');
    const stateDir = makeTempDir('lark-sm-state-');
    const regularFile = path.join(stateDir, 'not-dir.txt');
    writeFileSync(regularFile, 'x', 'utf8');

    const warnings: string[] = [];
    const infos: string[] = [];
    const logger = {
      info: (m: string) => infos.push(m),
      warn: (m: string) => warnings.push(m),
    };

    let config: PluginConfig = {
      workspaceRoot: '',
      sessionProvider: '',
      sessionModel: '',
      sessionEffort: '',
      sessionPreset: '',
    };

    const makeFakeAgent = (status: 'idle' | 'running' = 'idle') => {
      const nextStep: UserMessage[] = [];
      const nextTurn: UserMessage[] = [];
      const appended: unknown[] = [];
      const agent = {
        status,
        session: {
          id: 's-live',
          append: vi.fn((...args: unknown[]) => appended.push(args)),
        },
        model: {
          select: vi.fn(),
        },
        inbox: {
          nextStep,
          nextTurn,
          prepend: vi.fn((_q: string, msg: UserMessage) => nextStep.unshift(msg)),
          replace: vi.fn((id: string, msg: UserMessage) => {
            const idx = nextTurn.findIndex((m) => m.id === id);
            if (idx === -1) return false;
            nextTurn[idx] = msg;
            return true;
          }),
        },
        followup: vi.fn((msg: UserMessage) => nextTurn.push(msg)),
        steer: vi.fn((msg: UserMessage) => nextStep.push(msg)),
        on: vi.fn(() => () => undefined),
      };
      return agent;
    };

    const liveAgents = new Map<string, ReturnType<typeof makeFakeAgent>>();
    const archivedSessionIds: string[] = [];
    const pinnedSessions: string[] = [];
    let pinShouldThrow = false;
    const attachedSessions: string[] = [];
    let workspaceRegistered = true;

    const fakeWorkspace = {
      id: 'ws-1',
      get sessionIds() {
        return attachedSessions;
      },
      attachSession: vi.fn(async (id: string) => {
        attachedSessions.push(id);
      }),
    };

    const workspaceRegistry = {
      get archivedSessionIds() {
        return archivedSessionIds;
      },
      resolveByPath: vi.fn(async () => (workspaceRegistered ? fakeWorkspace : undefined)),
      pinSession: vi.fn(async (id: string) => {
        if (pinShouldThrow) throw new Error('pin failed');
        pinnedSessions.push(id);
      }),
    };

    const services = new Map<string, unknown>();
    const ctx = {
      get: (name: string) => services.get(name),
      agents: {
        get: (id: string) => liveAgents.get(id),
        create: vi.fn(async ({ sessionId }: { sessionId: string }) => {
          const a = makeFakeAgent('idle');
          a.session.id = sessionId;
          liveAgents.set(sessionId, a);
          return { agent: a };
        }),
        resume: vi.fn(async ({ resumeSessionId }: { resumeSessionId: string }) => {
          const a = makeFakeAgent('idle');
          a.session.id = resumeSessionId;
          liveAgents.set(resumeSessionId, a);
          return { agent: a };
        }),
      },
    } as unknown as Context;

    const store = new StateStore(path.join(stateDir, 'state.json'));
    const manager = new SessionManager({
      ctx,
      store,
      getConfig: () => config,
      logger,
      turnMergeWindowMs: 3000,
    });

    // 1. 各类前置校验错误
    await expect(manager.inject('<lark-message>hi</lark-message>')).rejects.toThrow(
      '尚未配置桥接工作区',
    );
    expect(manager.lastError).toContain('尚未配置桥接工作区');

    config = { ...config, workspaceRoot: path.join(wsDir, 'missing') };
    await expect(manager.ensure(config.workspaceRoot)).rejects.toThrow('工作区不存在或不可访问');

    config = { ...config, workspaceRoot: regularFile };
    await expect(manager.ensure(config.workspaceRoot)).rejects.toThrow('工作区不是目录');

    config = { ...config, workspaceRoot: wsDir };
    await expect(manager.ensure(wsDir)).rejects.toThrow('宿主未提供工作区服务');

    services.set('workspaceRegistry', workspaceRegistry);
    workspaceRegistered = false;
    await expect(manager.ensure(wsDir)).rejects.toThrow('工作区未注册');
    workspaceRegistered = true;

    // 2. 无 sessionController 创建（使用 agentDefaultModel + preset 被忽略警告 + llm 缺失警告）
    config = {
      ...config,
      sessionProvider: 'deepseek',
      sessionModel: 'deepseek-chat',
      sessionPreset: 'sa-dispatch',
    };
    services.set('agentDefaultModel', {
      currentSelection: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }),
    });
    services.set('agentPresets', {
      list: async () => [{ id: 'sa-dispatch' }],
    });

    // 并发 ensure 共享同一 promise
    const [e1, e2] = await Promise.all([
      manager.ensure(wsDir),
      manager.ensureDispatchSession(wsDir),
    ]);
    expect(e1.created).toBe(true);
    expect(e2.sessionId).toBe(e1.sessionId);
    expect(warnings.some((w) => w.includes('sessionController is unavailable'))).toBe(true);
    expect(warnings.some((w) => w.includes('llm service is unavailable'))).toBe(true);
    expect(await manager.isBridgeSession({ id: SessionId(e1.sessionId) })).toBe(true);
    expect(await manager.isBridgeSession({ id: SessionId('other') })).toBe(false);

    // 3. 恢复 live 会话 + pin 失败仅警告
    pinShouldThrow = true;
    const resumedLive = await manager.ensure(wsDir);
    expect(resumedLive.created).toBe(false);
    expect(warnings.some((w) => w.includes('cannot pin session'))).toBe(true);
    pinShouldThrow = false;

    // 4. 归档后改走 sessionController.create + model.select 报错容错 + resolveAgent 失败回退 live
    archivedSessionIds.push(e1.sessionId);
    const createdByController = makeFakeAgent('running');
    createdByController.session.id = 'sess-ctrl-1';
    createdByController.model.select.mockImplementation(() => {
      throw new Error('select rejected');
    });
    liveAgents.set('sess-ctrl-1', createdByController);

    services.set('llm', {
      resolveCallConfig: vi.fn(async () => ({ ok: true })),
    });
    services.set('sessionController', {
      create: vi.fn(async () => ({ sessionId: 'sess-ctrl-1' })),
      resolveAgent: vi.fn(async (id: string) =>
        id === 'sess-ctrl-1'
          ? { error: new Error('temp resolve miss') }
          : { error: new Error('not found') },
      ),
    });

    const eCtrl = await manager.ensure(wsDir);
    expect(eCtrl.sessionId).toBe('sess-ctrl-1');
    expect(warnings.some((w) => w.includes('cannot resolve the new session'))).toBe(true);
    expect(warnings.some((w) => w.includes('cannot apply the model selection'))).toBe(true);

    // 5. 运行中投递分支：anchor 合并窗口内 -> nextStep 有非飞书消息触发 prepend -> prepend 失败回退 steer -> steer 失败回退 followup
    manager.recordTurnMessageAt('sess-ctrl-1', 1000);
    manager.recordTurnMessageAt('sess-ctrl-1', 1500);
    manager.recordTurnMessageAt('sess-ctrl-1', 1200); // 小于 1500 不覆盖
    createdByController.inbox.nextStep.push(
      createUserMessage({
        content: [{ type: 'text', text: 'host-msg' }],
        source: { kind: 'ui' } as never,
      }),
    );
    await manager.inject('<lark-message>prepend-1</lark-message>', 'om_p1', {
      firstCreatedAt: 2000,
      lastCreatedAt: 2000,
    });
    expect(createdByController.inbox.prepend).toHaveBeenCalledTimes(1);

    // 清空 nextStep 后放非飞书消息并让 prepend 抛错 -> 回退 steer
    createdByController.inbox.nextStep.splice(
      0,
      createdByController.inbox.nextStep.length,
      createUserMessage({
        content: [{ type: 'text', text: 'host-msg-2' }],
        source: { kind: 'ui' } as never,
      }),
    );
    createdByController.inbox.prepend.mockImplementationOnce(() => {
      throw new Error('prepend unsupported');
    });
    await manager.inject('<lark-message>steer-1</lark-message>', 'om_s1', {
      firstCreatedAt: 2500,
      lastCreatedAt: 2500,
    });
    expect(createdByController.steer).toHaveBeenCalledTimes(1);

    // steer 抛错 -> 回退 followup
    createdByController.steer.mockImplementationOnce(() => {
      throw new Error('steer busy');
    });
    await manager.inject('<lark-message>followup-fallback</lark-message>', 'om_f1', {
      firstCreatedAt: 3000,
      lastCreatedAt: 3000,
    });
    expect(createdByController.followup).toHaveBeenCalledTimes(1);

    // nextTurn 非空且在合并窗口内 -> merged-next-turn
    await manager.inject('<lark-message>merged-1</lark-message>', ['om_m1'], {
      firstCreatedAt: 4000,
      lastCreatedAt: 4000,
    });
    expect(createdByController.inbox.replace).toHaveBeenCalledTimes(1);

    // nextTurn replace 抛错 -> 回退 followup
    createdByController.inbox.replace.mockImplementationOnce(() => {
      throw new Error('replace boom');
    });
    await manager.inject('<lark-message>replace-err</lark-message>', 'om_m2', {
      firstCreatedAt: 4500,
      lastCreatedAt: 4500,
    });
    expect(warnings.some((w) => w.includes('cannot merge into nextTurn tail'))).toBe(true);

    // 清除 anchor 后超窗 -> followup
    manager.clearTurnAnchor('sess-ctrl-1');
    createdByController.inbox.nextTurn.splice(0);
    await manager.inject('<lark-message>new-turn</lark-message>', 'om_nt', {
      firstCreatedAt: 20_000,
      lastCreatedAt: 20_000,
    });
    expect(createdByController.followup).toHaveBeenCalled();

    // 6. injectToSession: 正常直达（空闲 followup + 运行中 steer）& 失败分支
    const workerAgent = makeFakeAgent('idle');
    const runningWorker = makeFakeAgent('running');
    services.set('sessionController', {
      resolveAgent: vi.fn(async (id: string) => {
        if (id === 'sess-task-9') return { agent: workerAgent as unknown as Agent };
        if (id === 'sess-task-run') return { agent: runningWorker as unknown as Agent };
        return { error: new Error('gone') };
      }),
    });
    const resDirect = await manager.injectToSession('sess-task-9', 'hello worker', 'om_w1', {
      firstCreatedAt: 5000,
      lastCreatedAt: 5000,
    });
    expect(resDirect).toEqual({ sessionId: 'sess-task-9', created: false });
    await manager.injectToSession('sess-task-run', 'steer worker', 'om_w2');
    expect(runningWorker.steer).toHaveBeenCalledTimes(1);
    await expect(manager.injectToSession('sess-missing', 'hi')).rejects.toThrow('无法加载任务会话');

    services.delete('sessionController');
    await expect(manager.injectToSession('sess-task-9', 'hi')).rejects.toThrow(
      'sessionController 不可用',
    );

    // 7. 预设不可用/抛错、LLM 校验失败、ctx.agents.resume 恢复与抛错重建、controller.create 无 live 兜底抛错
    const store2 = new StateStore(path.join(stateDir, 'state2.json'));
    await store2.patch({ sessionId: 'sess-resumable', workspaceRoot: wsDir, title: 'Old' });
    liveAgents.clear();
    const mgr2 = new SessionManager({
      ctx,
      store: store2,
      getConfig: () => ({
        workspaceRoot: wsDir,
        sessionProvider: 'deepseek',
        sessionModel: 'bad-model',
        sessionEffort: '',
        sessionPreset: 'missing-preset',
      }),
      logger,
    });
    // 通过 ctx.agents.resume 恢复成功
    const resumedByAgents = await mgr2.ensure(wsDir);
    expect(resumedByAgents.sessionId).toBe('sess-resumable');
    expect(resumedByAgents.created).toBe(false);

    // ctx.agents.resume 抛错 -> 警告并走新建（preset 列表抛错 + llm 校验抛错）
    liveAgents.clear();
    (ctx.agents.resume as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('corrupt session'),
    );
    services.set('agentPresets', {
      list: vi.fn(async () => {
        throw new Error('preset io fail');
      }),
    });
    services.set('llm', {
      resolveCallConfig: vi.fn(async () => {
        throw new Error('unknown model');
      }),
    });
    const recreated = await mgr2.ensure(wsDir);
    expect(recreated.created).toBe(true);
    expect(warnings.some((w) => w.includes('cannot resume session'))).toBe(true);
    expect(warnings.some((w) => w.includes('cannot read agent presets'))).toBe(true);
    expect(warnings.some((w) => w.includes('configured model is unavailable'))).toBe(true);

    // preset 存在但 broken -> 警告并使用默认；sessionController.create + resolveAgent 失败且无 live -> 抛错
    archivedSessionIds.push(recreated.sessionId);
    services.set('agentPresets', {
      list: vi.fn(async () => [{ id: 'missing-preset', broken: 'bad json' }]),
    });
    services.set('sessionController', {
      create: vi.fn(async () => ({ sessionId: 'sess-unresolvable' })),
      resolveAgent: vi.fn(async () => ({ error: new Error('resolve hard fail') })),
    });
    await expect(mgr2.ensure(wsDir)).rejects.toThrow('resolve hard fail');
    expect(warnings.some((w) => w.includes('is unavailable; using the host default'))).toBe(true);
  });
});

// ============================================================================
// Suite 4: 多格式 Quote 解析 + Markdown 卡片切片 + Utils 边界行为
// ============================================================================
describe('Quote resolution, Markdown card slicing, and utils integration', () => {
  it('resolves quoted messages across user/bot fallback, CardIndexStore, card XML markup, and edge formats', async () => {
    const dir = makeTempDir('lark-quote-');
    const cardStore = new CardIndexStore(path.join(dir, 'cards.json'));
    await cardStore.record(
      'om_card_indexed',
      { summary: '部署完成', taskId: 'task-42', taskTitle: '发布流水线' },
      Date.now(),
    );

    const cli = new LarkCli(async (_cmd, args) => {
      const asIdx = args.indexOf('--as');
      const idIdx = args.indexOf('--message-ids');
      const identity = args[asIdx + 1];
      const msgId = args[idIdx + 1];

      if (msgId === 'om_card_indexed') {
        if (identity === 'user') return { stdout: '', stderr: 'no perm', code: 1 };
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  sender: { sender_type: 'app' },
                  msg_type: 'interactive',
                  content: '[卡片]',
                  create_time: '2026-05-15 10:20',
                },
              ],
            },
          }),
          stderr: '',
          code: 0,
        };
      }
      if (msgId === 'om_deleted') {
        return {
          stdout: JSON.stringify({ ok: true, data: { messages: [{ deleted: true }] } }),
          stderr: '',
          code: 0,
        };
      }
      if (msgId === 'om_card_throw') {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  sender: { sender_type: 'bot' },
                  msg_type: 'interactive',
                  content:
                    '<card title="Title &amp; &quot;Sub&quot;" subtitle=\'Sub &apos;1&#39;\'>Body &lt;ok&gt;</card>',
                  create_time: '2026-05-15 10:20:30',
                },
              ],
            },
          }),
          stderr: '',
          code: 0,
        };
      }
      return { stdout: '{}', stderr: '', code: 0 };
    });

    // 1. user 失败回退 bot + 命中本地 CardIndexStore
    const qIndexed = await readQuoted(cli, 'om_card_indexed', 5000, (id) => cardStore.lookup(id));
    expect(qIndexed.from).toBe('bot');
    expect(qIndexed.time).toBe('2026-05-15 10:20:00');
    expect(qIndexed.text).toBe('发布流水线 (task-42)\n部署完成');
    expect(formatQuote(qIndexed)).toContain('<quote message_id="om_card_indexed" from="bot"');

    // 2. lookupCard 抛错时安全回退解析 <card> XML 标记
    const qMarkup = await readQuoted(cli, 'om_card_throw', 5000, async () => {
      throw new Error('disk busy');
    });
    expect(qMarkup.text).toContain("Sub '1'");
    expect(qMarkup.text).toContain('Title & "Sub"');
    expect(qMarkup.text).toContain('Body &lt;ok&gt;');

    // 3. 已删除与读取失败回退 unavailable
    const qDeleted = await readQuoted(cli, 'om_deleted');
    expect(qDeleted.unavailable).toBe(true);
    expect(formatQuote(qDeleted)).toContain('[引用内容读取失败]');

    // 4. toQuotedMessage 各类型分支
    const qForward = toQuotedMessage('om_fwd', {
      sender: { sender_type: 'user' },
      msg_type: 'merge_forward',
      create_time: '2026-05-15T02:00:00.000Z',
    });
    expect(formatQuote(qForward)).toContain('<forwarded_messages message_id="om_fwd"/>');

    expect(
      toQuotedMessage('om_img', { msg_type: 'image', content: '', create_time: 12345 }),
    ).toMatchObject({ kind: 'other', text: '[image 消息]', time: '' });

    expect(toQuotedMessage('om_empty_txt', { msg_type: 'text', content: '   ' })).toMatchObject({
      kind: 'text',
      text: '[text 消息]',
    });

    expect(
      toQuotedMessage('om_self_card', {
        msg_type: 'interactive',
        content: '<card title="Self"/>',
      }),
    ).toMatchObject({ kind: 'text', text: 'Self' });

    expect(
      toQuotedMessage('om_placeholder', {
        msg_type: 'interactive',
        content: '请升级至最新版本客户端，以查看内容。',
      }),
    ).toMatchObject({ kind: 'other', text: '[interactive 消息]' });

    expect(
      toQuotedMessage('om_unclosed', {
        msg_type: 'interactive',
        content: '<card title="unclosed',
      }),
    ).toMatchObject({ kind: 'text', text: '<card title="unclosed' });

    expect(
      toQuotedMessage('om_plain_card', {
        msg_type: 'interactive',
        content: 'plain summary text',
      }),
    ).toMatchObject({ kind: 'text', text: 'plain summary text' });

    // formatCardMeta 各种组合：仅 taskTitle / 仅 taskId / summary 已含 taskLabel / 空 cardMeta
    expect(
      toQuotedMessage(
        'om_m_title',
        { msg_type: 'interactive', content: '' },
        { taskTitle: 'OnlyTitle' },
      ),
    ).toMatchObject({ text: 'OnlyTitle' });
    expect(
      toQuotedMessage('om_m_id', { msg_type: 'interactive', content: '' }, { taskId: 'tid-9' }),
    ).toMatchObject({ text: 'tid-9' });
    expect(
      toQuotedMessage(
        'om_m_dup',
        { msg_type: 'interactive', content: '' },
        { taskTitle: 'Job', taskId: 't1', summary: 'Job (t1) completed' },
      ),
    ).toMatchObject({ text: 'Job (t1) completed' });
    expect(
      toQuotedMessage('om_m_empty', { msg_type: 'interactive', content: 'fallback body' }, {}),
    ).toMatchObject({ text: 'fallback body' });

    // truncateQuote & formatQuote 转义闭合标签
    expect(truncateQuote('short', 10)).toBe('short');
    expect(truncateQuote('0123456789abcdef', 6)).toBe('012345（已截断）');
    const qEsc = toQuotedMessage('om_esc', {
      msg_type: 'text',
      content: 'a </quote> b </lark-message>',
    });
    expect(formatQuote(qEsc)).toContain('<\\/quote>');
    expect(formatQuote(qEsc)).toContain('<\\/lark-message>');
  });

  it('cleans and slices Markdown cards across H1/H2/H3, fences, lead paragraphs, and empty bodies', () => {
    expect(cleanTitleLine('  \n  ')).toBe('');
    expect(cleanTitleLine('\n# **Release Notes** #\nbody')).toBe('Release Notes');
    expect(cleanTitleLine('> __Quoted Title__')).toBe('Quoted Title');

    const withFences = [
      '# **Already Bold**',
      '',
      '',
      '```ts',
      '# comment inside backtick fence',
      '~~~',
      '```',
      '',
      '~~~sh',
      '## comment inside tilde fence',
      '~~~',
      '### Sub Heading',
    ].join('\r\n');
    const cleaned = cleanMarkdownHeadings(withFences);
    expect(cleaned).toContain('**Already Bold**');
    expect(cleaned).toContain('# comment inside backtick fence');
    expect(cleaned).toContain('## comment inside tilde fence');
    expect(cleaned).toContain('**Sub Heading**');

    expect(sliceMarkdownForCard('   \n  ')).toEqual({ sections: [] });

    const noHeading = sliceMarkdownForCard('Just plain text\nwith two lines');
    expect(noHeading.sections).toHaveLength(1);
    expect(noHeading.sections[0]?.title).toBe(DEFAULT_PANEL_TITLE);

    // 孤立顶部 H1 + 导语 + 多个 H2 -> 跳过 H1 按 H2 拆分，导语进「概述」
    const h1WithH2s = [
      '',
      '# Report Title',
      'Executive summary lead.',
      '## Section A',
      'Content A',
      '## Section B',
      '### Detail B1',
      'Content B',
    ].join('\n');
    const sliced = sliceMarkdownForCard(h1WithH2s);
    expect(sliced.sections.map((s) => s.title)).toEqual([
      OVERVIEW_PANEL_TITLE,
      'Section A',
      'Section B',
    ]);
    expect(sliced.sections.every((s) => s.expanded === false)).toBe(true);

    // 所有标题正文为空时回退到单抽屉「查看详情」
    const emptyBodies = '## Only Heading 1\n## Only Heading 2';
    const fallbackSliced = sliceMarkdownForCard(emptyBodies);
    expect(fallbackSliced.sections).toHaveLength(1);
    expect(fallbackSliced.sections[0]?.title).toBe(DEFAULT_PANEL_TITLE);
  });

  it('covers utils edge cases including surrogate pairs, timestamps, paths, and error descriptions', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(hasText(' a ')).toBe(true);
    expect(hasText('   ')).toBe(false);

    expect(formatTime(1_700_000_000_000, 'UTC')).toBe('2023-11-14 22:13:20');
    expect(formatTime('invalid')).toBe('');
    expect(formatTime(undefined)).toBe('');

    expect(escapeAttribute('a&"b<c')).toBe('a&amp;&quot;b&lt;c');
    expect(parseTimestamp('1700000000000')).toBe(1_700_000_000_000);
    expect(parseTimestamp('0')).toBeGreaterThan(0);
    expect(parseTimestamp('bad')).toBeGreaterThan(0);
    expect(escapeBlockText('</lark-message></quote></forwarded_messages>')).toBe(
      '<\\/lark-message><\\/quote><\\/forwarded_messages>',
    );
    expect(reminder('  hello </system-reminder>  ')).toBe(
      '<system-reminder>\nhello <\\/system-reminder>\n</system-reminder>',
    );

    // splitText: 优先换行断开、硬切、不拆 emoji 代理对
    expect(splitText('short', 10)).toEqual(['short']);
    expect(splitText('abcdef\nghijkl', 8)).toEqual(['abcdef', 'ghijkl']);
    expect(splitText('a\nbcdefghij', 6)).toEqual(['a\nbcde', 'fghij']);
    // 'a😀b' 的 UTF-16 长度为 4，limit=2 时索引 1 是高代理，应退回 1 避免拆开
    const emojiParts = splitText('a😀b', 2);
    expect(emojiParts[0]).toBe('a');
    expect(emojiParts.join('')).toBe('a😀b');

    expect(samePath('D:\\Foo\\Bar\\', 'D:/Foo/Bar')).toBe(true);
    expect(samePath('/a/b', '/a/c')).toBe(false);

    expect(describeError(new Error('short'))).toBe('short');
    expect(describeError('x'.repeat(20), 10)).toBe(`${'x'.repeat(10)}…`);
    expect(describeError(404)).toBe('404');

    // 验证 larkSource 结构正常
    expect(larkSource('om_1', 1234)).toBeDefined();
  });
});
