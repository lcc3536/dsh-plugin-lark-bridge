/**
 * Branch closure tests for observability, CLI transport, markdown slicing, quote parsing,
 * session inbox merging, OpenAPI reactions, and client defaults/nodes.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';
import type { ConversationNodeContext } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CliError, defaultRunner, LarkCli, resolveNativeLarkCli } from '../../src/cli.ts';
import { ModelDefaults } from '../../src/client/model-defaults.ts';
import {
  buildNotifyNode,
  fileNameOf,
  isSuccessfulNotifyResult,
} from '../../src/client/notify-node.ts';
import { PresetDefaults, type PresetRemoteLike } from '../../src/client/preset-defaults.ts';
import { buildReportNode, deliveryOf } from '../../src/client/report-node.ts';
import { DEFAULT_CONFIG } from '../../src/config.ts';
import {
  cleanMarkdownHeadings,
  DEFAULT_PANEL_TITLE,
  sliceMarkdownForCard,
} from '../../src/markdown-slice.ts';
import { larkSource } from '../../src/message.ts';
import { ObservabilityLogger, sanitizeValue } from '../../src/observability.ts';
import {
  createHybridReactionClient,
  createOpenApiReactionClient,
  readLarkCliAppConfig,
} from '../../src/openapi-reactions.ts';
import { readQuoted, toQuotedMessage } from '../../src/quote.ts';
import { SessionManager } from '../../src/sessions.ts';
import { StateStore } from '../../src/state.ts';
import { normalizeWorkspacePath } from '../../src/workspace-path.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('observability branch closure', () => {
  it('sanitizes null, undefined, short arrays, and non-record emit data', () => {
    expect(sanitizeValue(null)).toBeNull();
    expect(sanitizeValue(undefined)).toBeUndefined();
    expect(sanitizeValue([1, 'two', true])).toEqual([1, 'two', true]);

    const logger = new ObservabilityLogger();
    expect(logger.roleOf('worker-default')).toBe('worker');

    const env = logger.emit({
      level: 'info',
      source: 'bridge',
      event: 'non-record-data',
      data: 'raw-string-payload' as unknown as Record<string, unknown>,
    });
    expect(env.data).toEqual({ value: 'raw-string-payload' });
  });

  it('handles Cordis log records without numeric id or array args', () => {
    const dir = makeTempDir('lark-obs-cordis-');
    const logger = new ObservabilityLogger({ logDir: dir });
    let capturedExport: ((record: Record<string, unknown>) => void) | undefined;
    const dispose = logger.attachCordisLogger({
      buffer: [],
      exporter: (exp: { export: (record: Record<string, unknown>) => void }) => {
        capturedExport = exp.export;
        return () => undefined;
      },
    });
    expect(capturedExport).toBeTypeOf('function');

    // Record without numeric id and without array args
    capturedExport?.({ type: 'info', name: 'custom-logger', args: 'not-an-array' });
    dispose();
    logger.dispose();
  });

  it('covers tool/call, tool/result, and compaction edge branches', () => {
    const dir = makeTempDir('lark-obs-session-');
    let nowMs = 1_700_000_000_000;
    const logger = new ObservabilityLogger({
      logDir: dir,
      now: () => new Date(nowMs),
    });

    // compaction/start and compaction/end with non-string compactionId
    logger.recordSessionEvent('s-comp', {
      type: 'compaction/start',
      data: { compactionId: 123 },
    });
    logger.recordSessionEvent('s-comp', {
      type: 'compaction/end',
      data: { compactionId: 456 },
    });

    // tool/call without prior turn/start (stats === undefined), with undefined arguments/args
    logger.recordSessionEvent('s-no-turn', {
      type: 'tool/call',
      data: { callId: 'c-undef-args', name: 'bash' },
    });

    // tool/call with non-string callId
    logger.recordSessionEvent('s-no-turn', {
      type: 'tool/call',
      data: { callId: 999, name: 'bash' },
    });

    // tool/call for lark_notify with non-string text and empty reply_to
    logger.recordSessionEvent('s-no-turn', {
      type: 'tool/call',
      data: {
        callId: 'c-notify-empty',
        name: 'lark_notify',
        arguments: JSON.stringify({ text: 123, reply_to: '' }),
      },
    });

    // tool/call for task_report with missing optional fields
    logger.recordSessionEvent('s-no-turn', {
      type: 'tool/call',
      data: {
        callId: 'c-report-empty',
        name: 'task_report',
        arguments: JSON.stringify({}),
      },
    });

    // tool/result with no active tool and numeric data.turn
    logger.recordSessionEvent('s-no-turn', {
      type: 'tool/result',
      data: { callId: 'c-orphan', name: 'bash', turn: 7, result: 'ok' },
    });

    // Start a turn, then emit tool/result with step > stats.steps
    logger.recordSessionEvent('s-turn', {
      type: 'turn/start',
      data: { turn: 1 },
    });
    nowMs += 50;
    logger.recordSessionEvent('s-turn', {
      type: 'tool/result',
      data: { callId: 'c-step', name: 'bash', step: 5, result: 'done' },
    });

    logger.dispose();
  });
});

describe('cli branch closure', () => {
  it('deduplicates repeated native lark-cli candidates and returns undefined when none exist', () => {
    const appData = 'C:\\Users\\demo\\AppData\\Roaming';
    const npmDir = 'C:\\Users\\demo\\AppData\\Roaming\\npm';
    const found = resolveNativeLarkCli('win32', { APPDATA: appData, PATH: npmDir }, (candidate) =>
      candidate.toLowerCase().endsWith('lark-cli.cmd'),
    );
    expect(found).toBeUndefined();
  });

  it('handles cachedNativeLarkCli === null fallback and non-win32 killChildTree', async () => {
    const origAppData = process.env['APPDATA'];
    const origPath = process.env['PATH'];
    const origPathMixed = process.env['Path'];
    const origPlatform = process.platform;

    try {
      vi.resetModules();
      process.env['APPDATA'] = '';
      process.env['PATH'] = '';
      delete process.env['Path'];

      const cliMod = await import('../../src/cli.ts');
      const fakeChild = Object.assign(new EventEmitter(), {
        pid: 12345,
        kill: vi.fn(),
      });
      const spawnSpy = vi.fn(() => fakeChild as never);
      cliMod.createCliProcess(
        { file: 'lark-cli', args: [] },
        ['--version'],
        {},
        'win32',
        spawnSpy as never,
      );
      expect(spawnSpy).toHaveBeenCalledTimes(1);

      // Test non-win32 branch of killChildTree
      vi.resetModules();
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      const linuxCliMod = await import('../../src/cli.ts');
      const linuxKill = vi.fn();
      linuxCliMod.killChildTree({ pid: 43210, kill: linuxKill } as never);
      expect(linuxKill).toHaveBeenCalledWith('SIGTERM');
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
      if (origAppData === undefined) delete process.env['APPDATA'];
      else process.env['APPDATA'] = origAppData;
      if (origPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = origPath;
      if (origPathMixed === undefined) delete process.env['Path'];
      else process.env['Path'] = origPathMixed;
      vi.resetModules();
    }
  });

  it('handles keepStdinOpen without input and stdout/stderr exceeding VIEWPORT', async () => {
    const keepOpenRes = await defaultRunner(
      { file: process.execPath, args: [] },
      ['-e', 'process.exit(0)'],
      { keepStdinOpen: true },
    );
    expect(keepOpenRes.code).toBe(0);

    const largeRes = await defaultRunner(
      { file: process.execPath, args: [] },
      [
        '-e',
        'process.stdout.write("a".repeat(10 * 1024 * 1024 + 32)); process.stderr.write("b".repeat(10 * 1024 * 1024 + 32));',
      ],
      { timeoutMs: 30_000 },
    );
    expect(largeRes.code).toBe(0);
    expect(largeRes.stdout.length).toBe(10 * 1024 * 1024);
    expect(largeRes.stderr.length).toBe(10 * 1024 * 1024);
  });

  it('handles close(null), duplicate fail after settle, and default timeout message via mocked spawn', async () => {
    const makeFakeChild = () =>
      Object.assign(new EventEmitter(), {
        pid: undefined,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        stdin: { write: vi.fn(), end: vi.fn() },
        kill: vi.fn(),
      });

    const children: ReturnType<typeof makeFakeChild>[] = [];
    vi.resetModules();
    vi.doMock('node:child_process', () => ({
      spawn: vi.fn(() => {
        const child = makeFakeChild();
        children.push(child);
        return child;
      }),
    }));

    try {
      const cliMod = await import('../../src/cli.ts');

      // 1. close(null) -> code: -1, followed by error after settled -> fail() early return
      const p1 = cliMod.defaultRunner({ file: 'dummy.exe', args: [] }, [], {});
      const child1 = children[0]!;
      child1.emit('close', null);
      child1.emit('error', new Error('late error after close'));
      const res1 = await p1;
      expect(res1.code).toBe(-1);

      // 2. timeout using default timeoutMs (undefined)
      vi.useFakeTimers();
      const p2 = cliMod.defaultRunner({ file: 'dummy.exe', args: [] }, [], {});
      const rejection = expect(p2).rejects.toThrow(/timed out after 120000ms/);
      await vi.advanceTimersByTimeAsync(120_000);
      await rejection;
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });
});

describe('markdown-slice branch closure', () => {
  it('keeps headings that remain bold after stripping outer markers', () => {
    expect(cleanMarkdownHeadings('## ****AlreadyBold****')).toBe('**AlreadyBold**');
  });

  it('falls back to DEFAULT_PANEL_TITLE when a heading title strips to empty string', () => {
    const sliced = sliceMarkdownForCard('## >\nBody under empty title');
    expect(sliced.sections).toEqual([
      {
        title: DEFAULT_PANEL_TITLE,
        content: 'Body under empty title',
        expanded: false,
      },
    ]);
  });
});

describe('quote branch closure', () => {
  it('handles non-record and non-array mget outputs and missing msg_type in readQuoted', async () => {
    const responses: unknown[] = [
      'not-a-record',
      { messages: 'not-an-array' },
      { messages: [{ content: 'plain without msg_type' }] },
    ];
    let idx = 0;
    const cli = new LarkCli(async () => ({
      stdout: JSON.stringify(responses[idx++]),
      stderr: '',
      code: 0,
    }));

    // First call tries user ('not-a-record') then bot ({ messages: 'not-an-array' }) -> unavailable
    const unavailable = await readQuoted(cli, 'om_bad', 1000);
    expect(unavailable.unavailable).toBe(true);

    // Second call returns message with missing msg_type alongside lookupCard
    const lookup = vi.fn(async () => undefined);
    const ok = await readQuoted(cli, 'om_no_type', 1000, lookup);
    expect(ok.unavailable).toBe(false);
    expect(ok.text).toBe('plain without msg_type');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('covers empty/placeholder card attributes, empty card parts, and missing msg_type', () => {
    // Card with empty title attribute (hits decoded === undefined, title === undefined, and no title push)
    const bodyOnly = toQuotedMessage('om_1', {
      msg_type: 'interactive',
      content: '<card title="" subtitle="   ">Card Body Only</card>',
    });
    expect(bodyOnly.kind).toBe('text');
    expect(bodyOnly.text).toBe('Card Body Only');

    // Card with empty title and placeholder body -> parts.length === 0 -> fallback other
    const emptyCard = toQuotedMessage('om_2', {
      msg_type: 'interactive',
      content: '<card title="">[卡片]</card>',
    });
    expect(emptyCard.kind).toBe('other');
    expect(emptyCard.text).toBe('[interactive 消息]');

    // Missing msg_type in toQuotedMessage
    const noType = toQuotedMessage('om_3', { content: 'hello world' });
    expect(noType.kind).toBe('text');
    expect(noType.text).toBe('hello world');
  });
});

describe('client report-node & notify-node branch closure', () => {
  const location = { turn: 0, step: 0 } as never;

  function makeToolResultEvent(
    content: unknown[],
    overrides: Partial<{ isError: boolean; surfaceOp: string }> = {},
  ): SessionEvent<'tool/result'> {
    return {
      seq: 10,
      type: 'tool/result',
      surfaceOp: overrides.surfaceOp ?? 'append',
      data: {
        message: {
          isError: overrides.isError ?? false,
          source: { callId: 'call-1' },
          content,
        },
      },
    } as unknown as SessionEvent<'tool/result'>;
  }

  it('covers report-node deliveryOf and buildReportNode edge branches', () => {
    // content.length !== 1
    expect(deliveryOf(makeToolResultEvent([]))).toBeNull();
    // non-text single content
    expect(deliveryOf(makeToolResultEvent([{ type: 'image', url: 'x' }]))).toBeNull();
    // primitive JSON value (null / number)
    expect(deliveryOf(makeToolResultEvent([{ type: 'text', text: 'null' }]))).toBeNull();
    // delivered receipt without string taskId
    expect(
      deliveryOf(
        makeToolResultEvent([
          { type: 'text', text: JSON.stringify({ delivered: true, reportId: 'rep-1' }) },
        ]),
      ),
    ).toEqual({ reportId: 'rep-1', taskId: '' });

    // buildReportNode with non-matching event type, tool/call without string arguments, and non-receipt result
    const context: ConversationNodeContext = {
      key: 'k1',
      id: 'call-1',
      current: new Map(),
      state: null,
      matches: [
        { event: { type: 'other/event', seq: 1 } as never, location },
        {
          event: {
            type: 'tool/call',
            seq: 2,
            data: { name: 'send_report', callId: 'call-1' },
          } as never,
          location,
        },
        {
          event: makeToolResultEvent([{ type: 'text', text: 'not-json' }]) as never,
          location,
        },
      ],
    } as unknown as ConversationNodeContext;

    const node = buildReportNode(context);
    expect(node?.data.reportId).toBe('');
  });

  it('covers notify-node fileNameOf, isSuccessfulNotifyResult, and buildNotifyNode edge branches', () => {
    expect(fileNameOf('///')).toBe('///');
    expect(isSuccessfulNotifyResult(makeToolResultEvent([]))).toBe(false);
    expect(isSuccessfulNotifyResult(makeToolResultEvent([{ type: 'image' }]))).toBe(false);

    const context: ConversationNodeContext = {
      key: 'k2',
      id: 'call-2',
      current: new Map(),
      state: null,
      matches: [
        { event: { type: 'other/event', seq: 1 } as never, location },
        {
          event: {
            type: 'tool/call',
            seq: 2,
            data: { name: 'lark_notify', callId: 'call-2' },
          } as never,
          location,
        },
        {
          event: makeToolResultEvent([{ type: 'text', text: '已发送给用户' }]) as never,
          location,
        },
      ],
    } as unknown as ConversationNodeContext;

    // Non-string arguments produces empty text and no attachments -> null
    expect(buildNotifyNode(context)).toBeNull();
  });
});

describe('sessions branch closure', () => {
  it('covers already-attached workspace session, missing inbox.replace, empty tail text, undefined messageIds, and undefined nextTurn/tail', async () => {
    const home = makeTempDir('lark-sess-home-');
    const wsDir = makeTempDir('lark-sess-ws-');
    const wsRoot = normalizeWorkspacePath(wsDir);
    const store = new StateStore(path.join(home, 'state.json'));

    const createdSessionId = 'sess-preattached';
    let inbox: {
      nextStep?: unknown[];
      nextTurn?: unknown[];
      replace?: (id: string, msg: unknown) => boolean;
      prepend?: (id: string, msg: unknown) => void;
    } = {};

    const followups: unknown[] = [];
    const agent = {
      session: { append: vi.fn() },
      model: { select: vi.fn() },
      status: 'running' as const,
      get inbox() {
        return inbox;
      },
      followup: vi.fn((msg: unknown) => followups.push(msg)),
      steer: vi.fn(),
    };

    const attachSession = vi.fn();
    const workspace = {
      id: 'ws-1',
      sessionIds: [createdSessionId],
      attachSession,
    };

    const registry = {
      archivedSessionIds: [],
      resolveByPath: vi.fn(async () => workspace),
      pinSession: vi.fn(async () => undefined),
    };

    const ctx = {
      agents: {
        get: vi.fn(() => agent),
      },
      get: vi.fn((name: string) => {
        if (name === 'workspaceRegistry') return registry;
        if (name === 'sessionController') {
          return {
            create: vi.fn(async () => ({ sessionId: createdSessionId })),
            resolveAgent: vi.fn(async () => ({ agent })),
          };
        }
        return undefined;
      }),
    };

    const manager = new SessionManager({
      ctx: ctx as never,
      store,
      getConfig: () => ({ ...DEFAULT_CONFIG, workspaceRoot: wsRoot }),
      logger: { info: vi.fn(), warn: vi.fn() },
      turnMergeWindowMs: 3000,
    });

    // 1. workspace.sessionIds already includes createdSessionId -> attachSession NOT called
    const ensured = await manager.ensure(wsRoot);
    expect(ensured.created).toBe(true);
    expect(attachSession).not.toHaveBeenCalled();

    // 2. inbox.nextTurn is undefined -> falls back to []
    inbox = {};
    const r1 = await manager.inject('msg-1', 'm1', {
      firstCreatedAt: 1000,
      lastCreatedAt: 1000,
    });
    expect(r1.sessionId).toBe(createdSessionId);
    expect(followups).toHaveLength(1);

    // 3. inbox.nextTurn has [undefined] -> tail === undefined
    inbox = { nextTurn: [undefined] };
    await manager.inject('msg-2', 'm2', {
      firstCreatedAt: 2000,
      lastCreatedAt: 2000,
    });
    expect(followups).toHaveLength(2);

    // 4. inbox.nextTurn has valid tail within window, but inbox.replace is NOT a function
    const larkTail = {
      id: 'u-tail',
      role: 'user',
      content: [],
      source: larkSource(['m0'], 2500),
    };
    inbox = { nextTurn: [larkTail] };
    await manager.inject('msg-3', 'm3', {
      firstCreatedAt: 2600,
      lastCreatedAt: 2600,
    });
    expect(followups).toHaveLength(3);

    // 5. inbox.replace exists, tail has empty text content, and messageIds is undefined
    const replaceSpy = vi.fn(() => true);
    inbox = { nextTurn: [larkTail], replace: replaceSpy };
    await manager.inject('msg-4', undefined, {
      firstCreatedAt: 2700,
      lastCreatedAt: 2700,
    });
    expect(replaceSpy).toHaveBeenCalledWith(
      'u-tail',
      expect.objectContaining({
        content: [{ type: 'text', text: 'msg-4' }],
      }),
    );
  });
});

describe('openapi-reactions branch closure', () => {
  it('covers non-string appId, missing brand, HTTP error without code/msg, empty DPAPI secret, and cli fallback', async () => {
    const dir = makeTempDir('lark-openapi-');

    // 1. Non-string appId -> undefined
    const badAppIdPath = path.join(dir, 'bad-appid.json');
    writeFileSync(badAppIdPath, JSON.stringify({ apps: [{ appId: 12345 }] }), 'utf8');
    expect(readLarkCliAppConfig(badAppIdPath)).toBeUndefined();

    // 2. Missing brand -> defaults to feishu
    const noBrandPath = path.join(dir, 'no-brand.json');
    writeFileSync(noBrandPath, JSON.stringify({ apps: [{ appId: 'cli_test_1' }] }), 'utf8');
    expect(readLarkCliAppConfig(noBrandPath)).toEqual({
      appId: 'cli_test_1',
      brand: 'feishu',
      baseUrl: 'https://open.feishu.cn',
    });

    // 3. Token endpoint returns HTTP 500 with empty JSON object (no numeric code, no string msg)
    const client = createOpenApiReactionClient({
      appId: 'cli_test_1',
      appSecret: 'sec',
      baseUrl: 'https://open.feishu.cn',
      fetchFn: vi.fn(async () => new Response(JSON.stringify({}), { status: 500 })),
    });
    await expect(client.addReaction('om_1', 'THUMBSUP')).rejects.toThrow(
      /tenant_access_token failed: HTTP 500/,
    );

    // 4. decryptWindowsDpapiFile returning whitespace -> undefined (mocking execFileSync)
    const secretFile = path.join(dir, 'empty.dpapi');
    writeFileSync(secretFile, 'AQAA', 'utf8');
    vi.resetModules();
    vi.doMock('node:child_process', () => ({
      execFileSync: vi.fn(() => '   \r\n'),
    }));
    try {
      const openapiMod = await import('../../src/openapi-reactions.ts');
      expect(openapiMod.decryptWindowsDpapiFile(secretFile, 'win32')).toBeUndefined();
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }

    // 5. createHybridReactionClient with no credentials -> cli mode
    const origSecret = process.env['LARK_APP_SECRET'];
    const origSecretFile = process.env['LARK_APP_SECRET_FILE'];
    try {
      delete process.env['LARK_APP_SECRET'];
      process.env['LARK_APP_SECRET_FILE'] = path.join(dir, 'nonexistent.dpapi');
      const fallback = {
        addReaction: vi.fn(async () => 'r1'),
        deleteReaction: vi.fn(async () => undefined),
      };
      const hybrid = createHybridReactionClient({
        fallback,
        logger: { info: vi.fn(), warn: vi.fn() },
      });
      expect(hybrid.mode).toBe('cli');
      expect(hybrid.client).toBe(fallback);
    } finally {
      if (origSecret === undefined) delete process.env['LARK_APP_SECRET'];
      else process.env['LARK_APP_SECRET'] = origSecret;
      if (origSecretFile === undefined) delete process.env['LARK_APP_SECRET_FILE'];
      else process.env['LARK_APP_SECRET_FILE'] = origSecretFile;
    }
  });
});

describe('client model-defaults & preset-defaults branch closure', () => {
  it('handles malformed form fields and catalog error status in ModelDefaults', async () => {
    const modelCatalog = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'internal', message: 'catalog down' },
    }));
    const ctx = {
      on: () => () => undefined,
      remote: {
        $on: () => () => undefined,
        session: { modelCatalog },
      },
    };
    const form = createSnapshotStore<Record<string, unknown>>({
      sessionProvider: null,
      sessionModel: { text: 123 },
      sessionEffort: {},
    });

    const defaults = new ModelDefaults(ctx as never, form, vi.fn());
    const injected = defaults.inject(((k: string) => k) as never, () => '');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(injected.directory.getSnapshot().status).toBe('error');
    expect(injected.directory.getSnapshot().current).toBeNull();
    defaults.dispose();
  });

  it('skips concurrent load while reading and skips non-forced load when already ready in PresetDefaults', async () => {
    let resolveList!: (value: { ok: true; value: { presets: [] } }) => void;
    const list = vi.fn(
      () =>
        new Promise<{ ok: true; value: { presets: [] } }>((resolve) => {
          resolveList = resolve;
        }),
    );
    const remote: PresetRemoteLike = { list };
    const ctx = { on: () => () => undefined };
    const form = createSnapshotStore({ sessionPreset: { text: '' } });

    const presets = new PresetDefaults(ctx as never, form, vi.fn(), 'sessionPreset', remote);
    const p1 = presets.load();
    // Second concurrent call hits `if (this.reading) return;`
    const p2 = presets.load();
    resolveList({ ok: true, value: { presets: [] } });
    await Promise.all([p1, p2]);
    expect(list).toHaveBeenCalledTimes(1);

    // Non-forced load when status === 'ready' hits `if (!force && status === 'ready') return;`
    await presets.load(false);
    expect(list).toHaveBeenCalledTimes(1);
    presets.dispose();
  });
});

// Keep CliError referenced for type/export verification
void CliError;
