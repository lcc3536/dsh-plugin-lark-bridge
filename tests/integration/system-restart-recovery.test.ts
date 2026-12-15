// 重启中断自动通知端到端系统测试：
// 1. 以真实多帧 Zstd 会话日志（session.v4.jsonl.zstd）与落盘台账（message-task-status.json）
//    验证发起重启的 Worker 在优雅等待闭合 turn/end 后零误报且台账保持原状态；
// 2. 验证同期真正停在未闭合 turn/start 的其他运行中 Worker，被精准向原 Topic 发送中断提醒并置为 failed；
// 3. 验证二次启动巡检幂等（不重复告警）以及经由 apply(ctx) 插件启动调度的完整端到端闭环。
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBridge } from '../../src/bridge.ts';
import { LarkCli } from '../../src/cli.ts';
import { apply } from '../../src/index.ts';
import {
  DEFAULT_STARTUP_SWEEP_DELAY_MS,
  type InterruptedTaskCandidate,
  notifyInterruptedWorkers,
  RESTART_INTERRUPTED_MESSAGE,
  type SessionPersistenceLike,
} from '../../src/restart-recovery.ts';
import { makeCtx } from '../helpers/index.ts';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

interface PersistedLedger {
  version: number;
  tasks: Array<{
    id: string;
    title: string;
    status: string;
    sessionId: string;
    rootMessageId?: string;
    updatedAt: string;
  }>;
}

/** 将多批事件分别压缩为独立 Zstd 帧并拼接，模拟 DSH 真实的 append-only session.v4.jsonl.zstd 格式。 */
function writeMultiFrameZstdSession(
  sessionsRoot: string,
  sessionId: string,
  frames: readonly (readonly Record<string, unknown>[])[],
): string {
  const dir = path.join(sessionsRoot, '--D-Projects-general--', sessionId);
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'session.v4.jsonl.zstd');
  const buffers = frames.map((events) =>
    zstdCompressSync(Buffer.from(`${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8')),
  );
  writeFileSync(filePath, Buffer.concat(buffers));
  return filePath;
}

/** 解码多帧 Zstd 会话日志，与重启脚本和 DSH sessionPersistence 保持一致语义。 */
function readMultiFrameZstdEvents(filePath: string): { type?: unknown }[] {
  const buf = readFileSync(filePath);
  const offsets: number[] = [];
  let pos = 0;
  while (true) {
    const idx = buf.indexOf(ZSTD_MAGIC, pos);
    if (idx === -1) break;
    offsets.push(idx);
    pos = idx + 4;
  }
  const events: { type?: unknown }[] = [];
  let i = 0;
  while (i < offsets.length) {
    let parsedFrameEvents: { type?: unknown }[] | null = null;
    let nextIdx = i + 1;
    const maxTry = Math.min(offsets.length, i + 8);
    while (nextIdx <= maxTry) {
      const end = nextIdx < offsets.length ? offsets[nextIdx] : buf.length;
      try {
        const text = zstdDecompressSync(buf.subarray(offsets[i], end)).toString('utf8');
        if (text.length > 0 && text.endsWith('\n')) {
          const frameEvs: { type?: unknown }[] = [];
          let allValid = true;
          for (const rawLine of text.split('\n')) {
            const line = rawLine.trim();
            if (!line) continue;
            try {
              frameEvs.push(JSON.parse(line) as { type?: unknown });
            } catch {
              allValid = false;
              break;
            }
          }
          if (allValid && frameEvs.length > 0) {
            parsedFrameEvents = frameEvs;
            break;
          }
        }
      } catch {
        // continue trying coalesced frame boundary
      }
      nextIdx += 1;
    }
    if (parsedFrameEvents !== null) {
      events.push(...parsedFrameEvents);
      i = nextIdx;
    } else {
      i += 1;
    }
  }
  return events;
}

/** 构造基于真实磁盘 session.v4.jsonl.zstd 的只读 SessionPersistence。 */
function createDiskSessionPersistence(sessionsRoot: string): SessionPersistenceLike {
  return {
    open: async (sessionId: string, _access: 'read') => {
      const filePath = path.join(
        sessionsRoot,
        '--D-Projects-general--',
        sessionId,
        'session.v4.jsonl.zstd',
      );
      return {
        read: async (offset = 0) => {
          const all = readMultiFrameZstdEvents(filePath);
          return { events: all.slice(offset) };
        },
        close: async () => undefined,
      };
    },
  };
}

/** 构造基于真实磁盘 message-task-status.json 的台账读写器。 */
function createDiskLedger(ledgerPath: string, initial: PersistedLedger) {
  writeFileSync(ledgerPath, JSON.stringify(initial, null, 2), 'utf8');
  const readLedger = (): PersistedLedger =>
    JSON.parse(readFileSync(ledgerPath, 'utf8')) as PersistedLedger;
  return {
    readLedger,
    readTasks: async (): Promise<readonly InterruptedTaskCandidate[]> => readLedger().tasks,
    markTaskFailed: async (taskId: string): Promise<void> => {
      const data = readLedger();
      const target = data.tasks.find((t) => t.id === taskId);
      if (target) {
        target.status = 'failed';
        target.updatedAt = new Date().toISOString();
      }
      writeFileSync(ledgerPath, JSON.stringify(data, null, 2), 'utf8');
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('重启中断恢复端到端系统测试（发起者零误报 + 运行中 Worker 精准告警）', () => {
  it('发起重启的 Worker 正常闭合 turn/end 后零误报且台账保持原状态，同期未闭合 turn/start 的 Worker 精准发原 Topic 提醒并置为 failed', async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'lark-sys-restart-recovery-'));
    try {
      const sessionsRoot = path.join(tempRoot, 'sessions');
      const ledgerPath = path.join(tempRoot, 'message-task-status.json');

      // 1. 发起重启的 Worker：第 1 帧开始新轮次并调用重启脚本，第 2 帧在优雅等待窗口内自然写出 turn/end
      writeMultiFrameZstdSession(sessionsRoot, 'ses-initiator', [
        [
          { type: 'session', version: 4 },
          { type: 'turn/start', data: { turn: 3 } },
          { type: 'step/start' },
          {
            type: 'tool/call',
            data: { name: 'pwsh', arguments: { command: 'restart-lark-sa.cmd' } },
          },
        ],
        [
          { type: 'tool/result', data: { isError: false } },
          { type: 'assistant/message', data: { content: '已触发重启' } },
          { type: 'step/end' },
          { type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ],
      ]);

      // 2. 同期真正运行中被强杀的 Worker A：第 1 轮已闭合，第 2 轮停在未闭合 turn/start
      writeMultiFrameZstdSession(sessionsRoot, 'ses-peer-int-1', [
        [
          { type: 'session', version: 4 },
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ],
        [
          { type: 'turn/start', data: { turn: 2 } },
          { type: 'step/start' },
          { type: 'tool/call', data: { name: 'pwsh' } },
        ],
      ]);

      // 3. 同期另一运行中被强杀的 Worker B：首轮即停在未闭合 turn/start
      writeMultiFrameZstdSession(sessionsRoot, 'ses-peer-int-2', [
        [
          { type: 'session', version: 4 },
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'step/start' },
        ],
      ]);

      // 4. 非运行中任务（waiting_user），不应触发任何通知
      writeMultiFrameZstdSession(sessionsRoot, 'ses-waiting', [
        [
          { type: 'session', version: 4 },
          { type: 'turn/start', data: { turn: 1 } },
        ],
      ]);

      const ledger = createDiskLedger(ledgerPath, {
        version: 2,
        tasks: [
          {
            id: 'worker-initiator',
            title: '发起重启的 Worker',
            status: 'in_progress',
            sessionId: 'ses-initiator',
            rootMessageId: 'om_root_initiator',
            updatedAt: '2026-12-12T10:00:00.000+08:00',
          },
          {
            id: 'worker-peer-1',
            title: '同期运行中被中断的 Worker 1',
            status: 'in_progress',
            sessionId: 'ses-peer-int-1',
            rootMessageId: 'om_root_peer_1',
            updatedAt: '2026-12-12T10:01:00.000+08:00',
          },
          {
            id: 'worker-peer-2',
            title: '同期运行中被中断的 Worker 2',
            status: 'in_progress',
            sessionId: 'ses-peer-int-2',
            rootMessageId: 'om_root_peer_2',
            updatedAt: '2026-12-12T10:02:00.000+08:00',
          },
          {
            id: 'worker-waiting',
            title: '等待用户回复的任务',
            status: 'waiting_user',
            sessionId: 'ses-waiting',
            rootMessageId: 'om_root_waiting',
            updatedAt: '2026-12-12T09:50:00.000+08:00',
          },
          {
            id: 'dispatch-self',
            title: '调度会话自身',
            status: 'in_progress',
            sessionId: 'ses-dispatch',
            rootMessageId: 'om_root_dispatch',
            updatedAt: '2026-12-12T09:00:00.000+08:00',
          },
        ],
      });

      const sentReplies: Array<{ messageId: string; text: string }> = [];
      const cliJson = vi
        .fn()
        .mockImplementation(async (argv: string[], opts?: { input?: string }) => {
          const msgIdIdx = argv.indexOf('--message-id');
          sentReplies.push({
            messageId: msgIdIdx >= 0 ? (argv[msgIdIdx + 1] ?? '') : '',
            text: opts?.input ?? '',
          });
          return { message_id: `om_notice_${sentReplies.length}` };
        });
      const cli = { json: cliJson } as unknown as LarkCli;
      const logger = { info: vi.fn(), warn: vi.fn() };
      const persistence = createDiskSessionPersistence(sessionsRoot);

      // 首次启动巡检
      const firstSweep = await notifyInterruptedWorkers({
        getCli: () => cli,
        isReady: () => true,
        getDispatchSessionId: () => 'ses-dispatch',
        getPersistence: () => persistence,
        isAgentRunning: () => false,
        isSessionArchived: () => false,
        readTasks: ledger.readTasks,
        markTaskFailed: ledger.markTaskFailed,
        logger,
      });

      expect(firstSweep).toEqual({
        checked: 3,
        notified: ['worker-peer-1', 'worker-peer-2'],
        skipped: 1,
        errors: 0,
      });

      // ① 发起者零误报；② 两个被中断的 Worker 均精准回复 Card 2.0 到各自原 Topic
      expect(sentReplies.map((r) => r.messageId)).toEqual(['om_root_peer_1', 'om_root_peer_2']);
      for (const reply of sentReplies) {
        const card = JSON.parse(reply.text) as {
          schema?: string;
          body?: {
            elements?: Array<{
              elements?: Array<{ columns?: Array<{ elements?: Array<{ content?: string }> }> }>;
            }>;
          };
        };
        expect(card.schema).toBe('2.0');
        expect(card.body?.elements?.[0]?.elements?.[0]?.columns?.[0]?.elements?.[0]?.content).toBe(
          RESTART_INTERRUPTED_MESSAGE,
        );
      }
      expect(sentReplies.some((r) => r.messageId === 'om_root_initiator')).toBe(false);

      // 校验磁盘台账最终状态
      const afterFirst = ledger.readLedger().tasks;
      expect(afterFirst.find((t) => t.id === 'worker-initiator')?.status).toBe('in_progress');
      expect(afterFirst.find((t) => t.id === 'worker-peer-1')?.status).toBe('failed');
      expect(afterFirst.find((t) => t.id === 'worker-peer-2')?.status).toBe('failed');
      expect(afterFirst.find((t) => t.id === 'worker-waiting')?.status).toBe('waiting_user');
      expect(afterFirst.find((t) => t.id === 'dispatch-self')?.status).toBe('in_progress');

      // ③ 二次巡检幂等：不再对已标为 failed 的任务或已闭合发起者发任何提醒
      sentReplies.length = 0;
      const secondSweep = await notifyInterruptedWorkers({
        getCli: () => cli,
        isReady: () => true,
        getDispatchSessionId: () => 'ses-dispatch',
        getPersistence: () => persistence,
        isAgentRunning: () => false,
        isSessionArchived: () => false,
        readTasks: ledger.readTasks,
        markTaskFailed: ledger.markTaskFailed,
        logger,
      });

      expect(secondSweep).toEqual({
        checked: 1,
        notified: [],
        skipped: 1,
        errors: 0,
      });
      expect(sentReplies).toHaveLength(0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('经由 apply(ctx) 完整插件启动调度链路，对闭合发起者零误报、对未闭合 Worker 精准发原 Topic 并更新台账', async () => {
    vi.useFakeTimers();
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'lark-sys-restart-apply-'));
    try {
      const workspaceRoot = path.join(tempRoot, 'workspace');
      const sessionsRoot = path.join(tempRoot, 'sessions');
      mkdirSync(workspaceRoot, { recursive: true });
      const ledgerPath = path.join(workspaceRoot, 'message-task-status.json');

      writeMultiFrameZstdSession(sessionsRoot, 'ses-initiator', [
        [
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'tool/call', data: { name: 'pwsh' } },
        ],
        [{ type: 'turn/end', data: { reason: { kind: 'completed' } } }],
      ]);
      writeMultiFrameZstdSession(sessionsRoot, 'ses-interrupted', [
        [{ type: 'turn/start', data: { turn: 1 } }, { type: 'step/start' }],
      ]);

      const ledger = createDiskLedger(ledgerPath, {
        version: 2,
        tasks: [
          {
            id: 'worker-initiator',
            title: '发起重启的任务',
            status: 'in_progress',
            sessionId: 'ses-initiator',
            rootMessageId: 'om_root_initiator',
            updatedAt: '2026-12-12T10:00:00.000+08:00',
          },
          {
            id: 'worker-interrupted',
            title: '被重启中断的任务',
            status: 'in_progress',
            sessionId: 'ses-interrupted',
            rootMessageId: 'om_root_interrupted',
            updatedAt: '2026-12-12T10:01:00.000+08:00',
          },
        ],
      });

      vi.spyOn(EventBridge.prototype, 'sync').mockImplementation(() => undefined);
      vi.spyOn(LarkCli.prototype, 'run').mockResolvedValue({
        stdout: '1.0.0',
        stderr: '',
        code: 0,
      });
      const replyTargets: string[] = [];
      const jsonSpy = vi.spyOn(LarkCli.prototype, 'json').mockImplementation(async (argv) => {
        if (argv[0] === 'auth') {
          return {
            appId: 'cli_sys_test',
            identities: {
              bot: { status: 'ready' },
              user: { status: 'ready', openId: 'ou_1', userName: '测试用户' },
            },
          };
        }
        if (argv[1] === '+messages-reply') {
          const idx = argv.indexOf('--message-id');
          const targetId = idx >= 0 ? argv[idx + 1] : undefined;
          if (targetId) replyTargets.push(targetId);
        }
        return { message_id: 'om_sys_notice' };
      });

      const ctx = makeCtx({
        services: {
          webServer: { getOrigin: () => 'http://127.0.0.1:28888', register: () => () => undefined },
          workspaceRegistry: {
            list: () => [{ id: 'ws_main', name: 'main', root: workspaceRoot, sessionIds: [] }],
          },
          sessionPersistence: createDiskSessionPersistence(sessionsRoot),
          larkSuperAgent: {
            taskLogContext: vi.fn().mockImplementation(async () => ({
              root: workspaceRoot,
              tasks: await ledger.readTasks(),
            })),
            updateTask: vi
              .fn()
              .mockImplementation(
                async ({ taskId, status }: { taskId: string; status?: string }) => {
                  if (status === 'failed') await ledger.markTaskFailed(taskId);
                },
              ),
          },
        },
      });

      apply(ctx, { workspaceRoot });
      await vi.advanceTimersByTimeAsync(DEFAULT_STARTUP_SWEEP_DELAY_MS + 500);

      expect(replyTargets).toEqual(['om_root_interrupted']);
      const replyCall = jsonSpy.mock.calls.find(
        ([argv]) => Array.isArray(argv) && argv[1] === '+messages-reply',
      );
      const sentCard = JSON.parse(
        ((replyCall?.[1] as { input?: string } | undefined)?.input ?? '{}') as string,
      ) as {
        schema?: string;
        body?: {
          elements?: Array<{
            elements?: Array<{ columns?: Array<{ elements?: Array<{ content?: string }> }> }>;
          }>;
        };
      };
      expect(sentCard.schema).toBe('2.0');
      expect(
        sentCard.body?.elements?.[0]?.elements?.[0]?.columns?.[0]?.elements?.[0]?.content,
      ).toBe(RESTART_INTERRUPTED_MESSAGE);

      const finalTasks = ledger.readLedger().tasks;
      expect(finalTasks.find((t) => t.id === 'worker-initiator')?.status).toBe('in_progress');
      expect(finalTasks.find((t) => t.id === 'worker-interrupted')?.status).toBe('failed');

      ctx._dispose();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('多帧 Zstd 解码边界：空日志、载荷含伪魔数字节与损坏尾帧均不会崩溃或误判', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'lark-sys-zstd-boundary-'));
    try {
      const sessionsRoot = path.join(tempRoot, 'sessions');

      // 1. 空文件
      const emptyDir = path.join(sessionsRoot, '--D-Projects-general--', 'ses-empty');
      mkdirSync(emptyDir, { recursive: true });
      const emptyFile = path.join(emptyDir, 'session.v4.jsonl.zstd');
      writeFileSync(emptyFile, Buffer.alloc(0));
      expect(readMultiFrameZstdEvents(emptyFile)).toEqual([]);

      // 2. 正常帧后拼接半截损坏尾帧：已写入的完整帧仍可读出，且不会抛异常
      const frame1 = zstdCompressSync(
        Buffer.from(`${JSON.stringify({ type: 'turn/start', data: { turn: 1 } })}\n`, 'utf8'),
      );
      const frame2Full = zstdCompressSync(
        Buffer.from(
          `${JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'completed' } } })}\n`,
          'utf8',
        ),
      );
      const truncatedTail = frame2Full.subarray(0, Math.min(10, frame2Full.length - 1));
      const partialDir = path.join(sessionsRoot, '--D-Projects-general--', 'ses-partial');
      mkdirSync(partialDir, { recursive: true });
      const partialFile = path.join(partialDir, 'session.v4.jsonl.zstd');
      writeFileSync(partialFile, Buffer.concat([frame1, truncatedTail]));
      expect(readMultiFrameZstdEvents(partialFile).map((e) => e.type)).toEqual(['turn/start']);

      // 3. 中间夹杂伪魔数字节垃圾块后接正常闭合帧：跳过坏块且正确还原 turn/end
      const bogusChunk = Buffer.concat([ZSTD_MAGIC, Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
      const mixedDir = path.join(sessionsRoot, '--D-Projects-general--', 'ses-mixed');
      mkdirSync(mixedDir, { recursive: true });
      const mixedFile = path.join(mixedDir, 'session.v4.jsonl.zstd');
      writeFileSync(mixedFile, Buffer.concat([frame1, bogusChunk, frame2Full]));
      expect(readMultiFrameZstdEvents(mixedFile).map((e) => e.type)).toEqual([
        'turn/start',
        'turn/end',
      ]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

const RESTART_SCRIPT_PATH = path.join(
  homedir(),
  '.dsh',
  'profiles',
  'lark-sa',
  'restart-lark-sa-worker.ps1',
);

interface DryRunWaitResult {
  outcome: string;
  reason?: string;
  polls?: number;
  events?: number;
  lastType?: string;
  elapsedSeconds?: number;
  sessionId?: string;
}

function runRestartScriptDryRun(args: {
  workerId: string;
  taskStatusFile: string;
  sessionsRoot: string;
  logDir: string;
  waitTimeoutSeconds: number;
  waitPollMs?: number;
}): Promise<DryRunWaitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-File',
        RESTART_SCRIPT_PATH,
        '-DelaySeconds',
        '0',
        '-Trigger',
        'sys-test',
        '-WorkerId',
        args.workerId,
        '-WaitTimeoutSeconds',
        String(args.waitTimeoutSeconds),
        '-WaitPollMs',
        String(args.waitPollMs ?? 80),
        '-TaskStatusFile',
        args.taskStatusFile,
        '-SessionsRoot',
        args.sessionsRoot,
        '-LogDir',
        args.logDir,
        '-DryRunWait',
      ],
      { windowsHide: true },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`restart script exited ${code}: ${stderr || stdout}`));
        return;
      }
      const line = stdout
        .trim()
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .at(-1);
      if (!line) {
        reject(new Error(`empty stdout from restart script: ${stderr}`));
        return;
      }
      resolve(JSON.parse(line) as DryRunWaitResult);
    });
  });
}

describe.runIf(process.platform === 'win32' && existsSync(RESTART_SCRIPT_PATH))(
  'restart-lark-sa-worker.ps1 真实干跑契约测试（单 Node 增量轮询 + 坏帧/空日志严格拒判）',
  () => {
    it('空日志与 turn/end 后的半写入尾帧均严格拒绝假闭合，不提前放行', async () => {
      const tempRoot = mkdtempSync(path.join(tmpdir(), 'lark-ps1-contract-bad-'));
      try {
        const sessionsRoot = path.join(tempRoot, 'sessions');
        const logDir = path.join(tempRoot, 'logs');
        const ledgerPath = path.join(tempRoot, 'message-task-status.json');

        // 1. 空会话文件
        const emptyDir = path.join(sessionsRoot, '--D-Projects-general--', 'ses-empty');
        mkdirSync(emptyDir, { recursive: true });
        writeFileSync(path.join(emptyDir, 'session.v4.jsonl.zstd'), Buffer.alloc(0));

        // 2. 第 1 帧为 turn/start + turn/end，尾部追加半截未写完的新 Zstd 帧
        const closedFrame = zstdCompressSync(
          Buffer.from(
            `${JSON.stringify({ type: 'turn/start', data: { turn: 1 } })}\n${JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'completed' } } })}\n`,
            'utf8',
          ),
        );
        const nextTurnFrame = zstdCompressSync(
          Buffer.from(`${JSON.stringify({ type: 'turn/start', data: { turn: 2 } })}\n`, 'utf8'),
        );
        const halfWrittenTail = nextTurnFrame.subarray(0, Math.min(10, nextTurnFrame.length - 1));
        const tailDir = path.join(sessionsRoot, '--D-Projects-general--', 'ses-half-tail');
        mkdirSync(tailDir, { recursive: true });
        writeFileSync(
          path.join(tailDir, 'session.v4.jsonl.zstd'),
          Buffer.concat([closedFrame, halfWrittenTail]),
        );

        createDiskLedger(ledgerPath, {
          version: 2,
          tasks: [
            {
              id: 'worker-empty',
              title: '空日志',
              status: 'in_progress',
              sessionId: 'ses-empty',
              updatedAt: '2026-12-13T10:00:00.000+08:00',
            },
            {
              id: 'worker-half-tail',
              title: '半写入尾帧',
              status: 'in_progress',
              sessionId: 'ses-half-tail',
              updatedAt: '2026-12-13T10:00:00.000+08:00',
            },
          ],
        });

        const emptyRes = await runRestartScriptDryRun({
          workerId: 'worker-empty',
          taskStatusFile: ledgerPath,
          sessionsRoot,
          logDir,
          waitTimeoutSeconds: 1,
          waitPollMs: 80,
        });
        expect(emptyRes.outcome).toBe('timeout');
        expect(emptyRes.reason).toBe('empty_file');

        const tailRes = await runRestartScriptDryRun({
          workerId: 'worker-half-tail',
          taskStatusFile: ledgerPath,
          sessionsRoot,
          logDir,
          waitTimeoutSeconds: 1,
          waitPollMs: 80,
        });
        expect(tailRes.outcome).toBe('timeout');
        expect(tailRes.reason).toBe('incomplete_tail_frame');
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it('等待期间增量追加 turn/end 后立刻放行，且支持 archive/ 回退与中间损坏帧跳过', async () => {
      const tempRoot = mkdtempSync(path.join(tmpdir(), 'lark-ps1-contract-ok-'));
      try {
        const sessionsRoot = path.join(tempRoot, 'sessions');
        const logDir = path.join(tempRoot, 'logs');
        const ledgerPath = path.join(tempRoot, 'message-task-status.json');
        const archiveDir = path.join(tempRoot, 'archive');
        mkdirSync(archiveDir, { recursive: true });

        // 1. 初始未闭合，等待期间增量追加 turn/end 帧
        const liveFile = writeMultiFrameZstdSession(sessionsRoot, 'ses-live-close', [
          [
            { type: 'session', version: 4 },
            { type: 'turn/start', data: { turn: 1 } },
            { type: 'step/start' },
          ],
        ]);
        createDiskLedger(ledgerPath, {
          version: 2,
          tasks: [
            {
              id: 'worker-live-close',
              title: '运行中随后闭合',
              status: 'in_progress',
              sessionId: 'ses-live-close',
              updatedAt: '2026-12-13T10:00:00.000+08:00',
            },
          ],
        });

        const endFrame = zstdCompressSync(
          Buffer.from(
            `${JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'completed' } } })}\n`,
            'utf8',
          ),
        );
        const restartLogPath = path.join(logDir, 'restart.log');
        let appended = false;
        const watchTimer = setInterval(() => {
          if (!appended && existsSync(restartLogPath)) {
            appended = true;
            clearInterval(watchTimer);
            setTimeout(() => {
              appendFileSync(liveFile, endFrame);
            }, 300);
          }
        }, 40);
        try {
          const liveRes = await runRestartScriptDryRun({
            workerId: 'worker-live-close',
            taskStatusFile: ledgerPath,
            sessionsRoot,
            logDir,
            waitTimeoutSeconds: 5,
            waitPollMs: 80,
          });
          expect(liveRes.outcome).toBe('closed');
          expect(liveRes.lastType).toBe('turn/end');
          expect(liveRes.events).toBe(4);
          expect((liveRes.polls ?? 0) >= 2).toBe(true);
        } finally {
          clearInterval(watchTimer);
        }

        // 2. archive/ 回退解析 + 中间夹杂损坏伪魔数块仍能正常解码后续 turn/end
        const startFrame = zstdCompressSync(
          Buffer.from(`${JSON.stringify({ type: 'turn/start', data: { turn: 1 } })}\n`, 'utf8'),
        );
        const bogusMid = Buffer.concat([ZSTD_MAGIC, Buffer.from([0x01, 0x02, 0x03, 0x04])]);
        const archSessDir = path.join(sessionsRoot, '--D-Projects-general--', 'ses-archived-init');
        mkdirSync(archSessDir, { recursive: true });
        writeFileSync(
          path.join(archSessDir, 'session.v4.jsonl.zstd'),
          Buffer.concat([startFrame, bogusMid, endFrame]),
        );
        writeFileSync(
          path.join(archiveDir, 'worker-archived.json'),
          JSON.stringify({
            id: 'worker-archived',
            status: 'completed',
            sessionId: 'ses-archived-init',
          }),
          'utf8',
        );

        const archRes = await runRestartScriptDryRun({
          workerId: 'worker-archived',
          taskStatusFile: ledgerPath,
          sessionsRoot,
          logDir,
          waitTimeoutSeconds: 3,
          waitPollMs: 80,
        });
        expect(archRes.outcome).toBe('closed');
        expect(archRes.lastType).toBe('turn/end');
        expect(archRes.events).toBe(2);
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    });
  },
);
