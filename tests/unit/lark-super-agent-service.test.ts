// 全局服务测试：桥接状态、任务台账、上报投递与被管理会话判定。
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Task } from '../../src/lark-super-agent/api.ts';
import { readArchiveNotices } from '../../src/lark-super-agent/archive-notices.ts';
import { readBridgeState } from '../../src/lark-super-agent/bridge.ts';
import { runGit } from '../../src/lark-super-agent/git.ts';
import {
  type ArchivedTask,
  readTaskState,
  readWorkspaceState,
} from '../../src/lark-super-agent/notes.ts';
import {
  type AgentLike,
  type ContextLike,
  NOT_MANAGED_ERROR,
  SuperAgentService,
} from '../../src/lark-super-agent/service.ts';
import { normalizeWorkspacePath } from '../../src/workspace-path.ts';

const directories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'lark-super-agent-service-'));
  directories.push(directory);
  return directory;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function bridgeHome(workspaceRoot: string | null, sessionId: string | null = 'dispatch') {
  const home = await temporaryDirectory();
  await mkdir(join(home, 'lark-bridge'), { recursive: true });
  await writeFile(
    join(home, 'lark-bridge', 'state.json'),
    JSON.stringify({ workspaceRoot, sessionId }),
    'utf8',
  );
  return home;
}

/** 改写桥接状态。 */
async function setBridgeState(
  home: string,
  workspaceRoot: string | null,
  sessionId: string | null,
): Promise<void> {
  await writeFile(
    join(home, 'lark-bridge', 'state.json'),
    JSON.stringify({ workspaceRoot, sessionId }),
    'utf8',
  );
}

/** 构造宿主的会话不存在错误。 */
function sessionNotFound(sessionId: string): Error {
  return Object.assign(new Error(`session "${sessionId}" not found`), {
    code: 'session/not-found',
  });
}

function makeContext(services: Record<string, unknown>, warnings: unknown[][] = []): ContextLike {
  return {
    get: ((name: string) => services[name]) as ContextLike['get'],
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
  };
}

function messageText(message: unknown): string {
  const content = (message as { content: { type: string; text: string }[] }).content;
  return content[0]?.text ?? '';
}

/** 读取一归档任务的快照。 */
async function readArchivedTask(root: string, taskId: string): Promise<ArchivedTask> {
  const source = await readFile(join(root, 'archive', taskId, 'task.json'), 'utf8');
  return JSON.parse(source) as ArchivedTask;
}

/** 建立一个任务，返回值用于后续断言。 */
async function seedTask(
  service: SuperAgentService,
  sessionId: string,
  cwd = '/project',
): Promise<{ taskId: string; title: string }> {
  const input = {
    title: `task for ${sessionId}`,
    sessionId,
    workspaceId: 'workspace-a',
    cwd,
    message: { text: 'start' },
  };
  const { taskId } = await service.createTask(input);
  return { taskId, title: input.title };
}

beforeAll(async () => {
  await runGit(['--version']);
  process.env.GIT_CONFIG_COUNT = '2';
  process.env.GIT_CONFIG_KEY_0 = 'user.name';
  process.env.GIT_CONFIG_VALUE_0 = 'Lark Super Agent Test';
  process.env.GIT_CONFIG_KEY_1 = 'user.email';
  process.env.GIT_CONFIG_VALUE_1 = 'lark-super-agent@example.invalid';
});

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('lark-super-agent 服务', { timeout: 30000 }, () => {
  it('从显式 DSH home 读取桥接状态，损坏的状态按空处理', async () => {
    const home = await bridgeHome('/dispatch', 'session');
    await expect(readBridgeState(home)).resolves.toEqual({
      workspaceRoot: '/dispatch',
      sessionId: 'session',
    });
    await writeFile(join(home, 'lark-bridge', 'state.json'), '{broken', 'utf8');
    await expect(readBridgeState(home)).resolves.toEqual({ workspaceRoot: null, sessionId: null });
  });

  it('校验已注册工作区并写入工作区笔记', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root);
    const ctx = makeContext({
      workspaceRegistry: { list: () => [{ id: 'workspace-a', path: 'D:\\project' }] },
    });
    const service = new SuperAgentService(ctx, { home });
    await expect(
      service.setWorkspaceNote({ workspaceId: 'missing', summary: 'Missing', keywords: ['x'] }),
    ).rejects.toThrow(/not registered in DSH/);
    await service.setWorkspaceNote({
      workspaceId: 'workspace-a',
      summary: 'Project A',
      keywords: ['a'],
    });
    expect((await readWorkspaceState(root)).workspaces).toMatchObject([
      { workspaceId: 'workspace-a', summary: 'Project A', keywords: ['a'] },
    ]);
  });

  it('把 Linux 风格的调度工作区解析为主机路径', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(normalizeWorkspacePath(root));
    const ctx = makeContext({
      workspaceRegistry: { list: () => [{ id: 'workspace-a', path: '/project' }] },
    });
    const service = new SuperAgentService(ctx, { home });
    await service.setWorkspaceNote({ workspaceId: 'workspace-a', summary: 'A', keywords: ['a'] });
    await service.createTask({
      title: 'Task',
      sessionId: 'worker',
      workspaceId: 'workspace-a',
      cwd: '/project',
      message: { text: 'Do it' },
    });
    expect((await readWorkspaceState(root)).workspaces).toHaveLength(1);
    expect((await readTaskState(root)).tasks).toMatchObject([
      { title: 'Task', sessionId: 'worker', workspaceId: 'workspace-a', cwd: '/project' },
    ]);
  });

  it('按会话读取被管理任务与调度会话 id', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'dispatch');
    const service = new SuperAgentService(makeContext({}), { home });
    await expect(service.bridgeSessionId()).resolves.toBe('dispatch');
    await seedTask(service, 'worker');
    await expect(service.managedTask('worker')).resolves.toMatchObject({
      sessionId: 'worker',
      status: 'in_progress',
      title: 'task for worker',
    });
    await expect(service.managedTask('other')).resolves.toBeUndefined();
    await expect(service.managedTask('  ')).resolves.toBeUndefined();

    const unconfigured = new SuperAgentService(makeContext({}), {
      home: await bridgeHome(null, null),
    });
    await expect(unconfigured.bridgeSessionId()).resolves.toBeNull();
    await expect(unconfigured.managedTask('worker')).resolves.toBeUndefined();
  });

  it('更新任务状态并追加消息', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root);
    const service = new SuperAgentService(makeContext({}), { home });
    const { taskId } = await seedTask(service, 'worker');
    await expect(service.updateTask({ taskId, status: 'waiting_user' })).resolves.toEqual({
      taskId,
      status: 'waiting_user',
    });
    await service.updateTask({ taskId, addMessage: { text: 'more context' } });
    const task = (await readTaskState(root)).tasks[0];
    expect(task?.status).toBe('waiting_user');
    expect(task?.messages.map((message) => message.text)).toEqual(['start', 'more context']);
    await expect(service.updateTask({ taskId })).rejects.toThrow(
      'task_update needs at least one change',
    );
  });

  it('上报来源可标记提问拦截', async () => {
    const root = await temporaryDirectory();
    const callerDirectory = await temporaryDirectory();
    const home = await bridgeHome(root);
    const steer = vi.fn();
    const dispatch: AgentLike = { steer };
    const caller: AgentLike = { session: { id: 'worker', header: { cwd: callerDirectory } } };
    const agents = new Map([
      ['worker', caller],
      ['dispatch', dispatch],
    ]);
    const service = new SuperAgentService(
      makeContext({
        agents: { get: (id: string) => agents.get(id) },
        sessionController: { resolveAgent: async () => ({ agent: dispatch }) },
      }),
      { home, reportId: () => 'report-20260102030405-abc123' },
    );
    const { taskId } = await seedTask(service, 'worker', callerDirectory);
    await service.sendReport({ kind: 'question', text: '选哪个？' }, 'worker', 'ask_intercept');
    const block = messageText(steer.mock.calls[0]?.[0]);
    expect(block).toContain(`taskid="${taskId}" kind="question" origin="ask_intercept">`);
    const archived = await readFile(
      join(root, 'reports', taskId, 'report-20260102030405-abc123.md'),
      'utf8',
    );
    expect(archived).toContain('origin: "ask_intercept"');
    expect(archived).toContain('选哪个？');
  });

  it('在被管理会话中先进档再向调度会话投递上报', async () => {
    const root = await temporaryDirectory();
    const callerDirectory = await temporaryDirectory();
    await writeFile(join(callerDirectory, 'answer.md'), '# Answer\n', 'utf8');
    const home = await bridgeHome(root);
    const steer = vi.fn();
    const dispatch: AgentLike = { steer };
    const caller: AgentLike = { session: { id: 'worker', header: { cwd: callerDirectory } } };
    const agents = new Map([
      ['worker', caller],
      ['dispatch', dispatch],
    ]);
    const ctx = makeContext({
      agents: { get: (id: string) => agents.get(id) },
      sessionController: { resolveAgent: async () => ({ agent: dispatch }) },
      workspaceRegistry: { list: () => [{ id: 'workspace-a', path: '/project' }] },
    });
    const service = new SuperAgentService(ctx, {
      home,
      reportId: () => 'report-20260102030405-abc123',
    });
    const { taskId } = await service.createTask({
      title: 'Task',
      sessionId: 'worker',
      workspaceId: 'workspace-a',
      cwd: callerDirectory,
      message: { text: 'start' },
    });

    const result = await service.sendReport(
      {
        kind: 'question',
        text: 'question </text>',
        files: ['answer.md'],
        desc: 'Fix the widget',
      },
      'worker',
    );
    expect(result).toEqual({
      reportId: 'report-20260102030405-abc123',
      taskId,
      reportPath: `reports/${taskId}/report-20260102030405-abc123.md`,
      delivered: true,
    });
    expect(steer).toHaveBeenCalledOnce();
    const message = steer.mock.calls[0]?.[0] as { source: unknown; role: string };
    expect(message.role).toBe('user');
    expect(message.source).toEqual({ kind: 'lark-super-agent' });
    const block = messageText(message);
    expect(block).toContain(`taskid="${taskId}" kind="question" origin="send_report">`);
    expect(block).not.toContain('Fix the widget');
    expect(block).not.toContain('question </text>');
    expect(block).toContain(
      `<report_path>reports/${taskId}/report-20260102030405-abc123.md</report_path>`,
    );
    expect(block).toContain(`reports/${taskId}/report-20260102030405-abc123-1-answer.md`);
    expect(block).not.toContain(root);
    expect(block).toContain(
      `<unread_report taskid="${taskId}" reportid="report-20260102030405-abc123">reports/${taskId}/report-20260102030405-abc123.md</unread_report>`,
    );
    expect(block).toContain('before you reply');
    const reportPath = join(root, 'reports', taskId, 'report-20260102030405-abc123.md');
    const archived = await readFile(reportPath, 'utf8');
    expect(archived).toContain('origin: "send_report"');
    expect(archived).toContain('desc: "Fix the widget"');
    expect((await readTaskState(root)).tasks[0]?.reportIds).toEqual([result.reportId]);
  });

  it('相对附件按会话当前工作目录解析', async () => {
    const root = await temporaryDirectory();
    const created = await temporaryDirectory();
    const current = await temporaryDirectory();
    await mkdir(join(current, 'specs', 'demo'), { recursive: true });
    await writeFile(join(current, 'specs', 'demo', 'spec.md'), '# Spec\n', 'utf8');
    const home = await bridgeHome(root);
    const steer = vi.fn();
    const caller: AgentLike = { session: { id: 'worker', header: { cwd: created } } };
    const service = new SuperAgentService(
      makeContext({
        agents: { get: (id: string) => (id === 'worker' ? caller : undefined) },
        workingDirectory: { get: () => current },
        sessionController: { resolveAgent: async () => ({ agent: { steer } }) },
      }),
      { home, reportId: () => 'report-20260102030405-abc123' },
    );
    const { taskId } = await seedTask(service, 'worker', created);

    const result = await service.sendReport(
      { kind: 'progress', text: 'done', files: ['specs/demo/spec.md'] },
      'worker',
    );

    expect(result.delivered).toBe(true);
    const copied = join(root, 'reports', taskId, 'report-20260102030405-abc123-1-spec.md');
    expect(await readFile(copied, 'utf8')).toBe('# Spec\n');
  });

  it('会话切换工作目录后相对附件按新目录解析', async () => {
    const root = await temporaryDirectory();
    const created = await temporaryDirectory();
    const worktree = await temporaryDirectory();
    const checkouts = [worktree, created];
    let current = worktree;
    for (const directory of checkouts) {
      await writeFile(join(directory, 'notes.md'), directory + '\n', 'utf8');
    }
    const home = await bridgeHome(root);
    let sequence = 0;
    const caller: AgentLike = { session: { id: 'worker', header: { cwd: created } } };
    const service = new SuperAgentService(
      makeContext({
        agents: { get: (id: string) => (id === 'worker' ? caller : undefined) },
        workingDirectory: { get: () => current },
        sessionController: { resolveAgent: async () => ({ agent: { steer: vi.fn() } }) },
      }),
      {
        home,
        reportId: () => {
          sequence += 1;
          return 'report-20260102030405-abc12' + sequence;
        },
      },
    );
    const { taskId } = await seedTask(service, 'worker', created);

    await service.sendReport(
      { kind: 'progress', text: 'in worktree', files: ['notes.md'] },
      'worker',
    );
    current = created;
    await service.sendReport({ kind: 'progress', text: 'back', files: ['notes.md'] }, 'worker');

    const directory = join(root, 'reports', taskId);
    expect(await readFile(join(directory, 'report-20260102030405-abc121-1-notes.md'), 'utf8')).toBe(
      worktree + '\n',
    );
    expect(await readFile(join(directory, 'report-20260102030405-abc122-1-notes.md'), 'utf8')).toBe(
      created + '\n',
    );
  });

  it('没有工作目录投影时按会话创建目录解析附件', async () => {
    const root = await temporaryDirectory();
    const created = await temporaryDirectory();
    await writeFile(join(created, 'answer.md'), '# Answer\n', 'utf8');
    const home = await bridgeHome(root);
    const caller: AgentLike = { session: { id: 'worker', header: { cwd: created } } };
    const service = new SuperAgentService(
      makeContext({
        agents: { get: (id: string) => (id === 'worker' ? caller : undefined) },
        sessionController: { resolveAgent: async () => ({ agent: { steer: vi.fn() } }) },
      }),
      { home, reportId: () => 'report-20260102030405-abc123' },
    );
    const { taskId } = await seedTask(service, 'worker', created);

    await service.sendReport({ kind: 'progress', text: 'done', files: ['answer.md'] }, 'worker');

    expect(
      await exists(join(root, 'reports', taskId, 'report-20260102030405-abc123-1-answer.md')),
    ).toBe(true);
  });

  it('没有会话句柄时按任务记录的 cwd 解析附件', async () => {
    const root = await temporaryDirectory();
    const created = await temporaryDirectory();
    await writeFile(join(created, 'answer.md'), '# Answer\n', 'utf8');
    const home = await bridgeHome(root);
    const service = new SuperAgentService(
      makeContext({
        sessionController: { resolveAgent: async () => ({ agent: { steer: vi.fn() } }) },
      }),
      { home, reportId: () => 'report-20260102030405-abc123' },
    );
    const { taskId } = await seedTask(service, 'worker', created);

    await service.sendReport({ kind: 'progress', text: 'done', files: ['answer.md'] }, 'worker');

    expect(
      await exists(join(root, 'reports', taskId, 'report-20260102030405-abc123-1-answer.md')),
    ).toBe(true);
  });

  it('会话没有工作目录时回退到进程目录并告警', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root);
    const warnings: unknown[][] = [];
    const caller: AgentLike = { session: { id: 'worker', header: {} } };
    const service = new SuperAgentService(
      makeContext(
        {
          agents: { get: (id: string) => (id === 'worker' ? caller : undefined) },
          sessionController: { resolveAgent: async () => ({ agent: { steer: vi.fn() } }) },
        },
        warnings,
      ),
      { home },
    );

    await expect(
      service.sendReport({ kind: 'progress', files: ['missing.md'] }, 'worker'),
    ).rejects.toThrow('send_report files must be existing .md files');
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.[0])).toContain(process.cwd());
  });

  it('未被管理的会话上报时报错且不存档', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root);
    const steer = vi.fn();
    const service = new SuperAgentService(
      makeContext({ sessionController: { resolveAgent: async () => ({ agent: { steer } }) } }),
      { home },
    );
    await expect(service.sendReport({ kind: 'progress', text: 'hello' }, 'worker')).rejects.toThrow(
      NOT_MANAGED_ERROR,
    );
    expect(steer).not.toHaveBeenCalled();
    expect(await exists(join(root, 'reports'))).toBe(false);
  });

  it('写上报文件前校验上报参数', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root);
    const service = new SuperAgentService(
      makeContext({
        sessionController: { resolveAgent: async () => ({ agent: { steer: vi.fn() } }) },
      }),
      { home },
    );
    await seedTask(service, 'worker');
    await expect(service.sendReport({ kind: 'progress' }, 'worker')).rejects.toThrow(
      'send_report needs text or files',
    );
    await expect(
      service.sendReport({ kind: 'finished', text: 'hello' } as never, 'worker'),
    ).rejects.toThrow('send_report kind must be one of');
    expect(await exists(join(root, 'reports'))).toBe(false);
  });

  it('调度会话不可用时报未送达并保留存档', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root);
    const service = new SuperAgentService(
      makeContext({
        sessionController: { resolveAgent: async () => ({ error: new Error('offline') }) },
      }),
      { home },
    );
    await seedTask(service, 'worker');
    const result = await service.sendReport({ kind: 'progress', text: 'hello' }, 'worker');
    expect(result).toMatchObject({
      delivered: false,
      reason: 'delivery_failed: dispatch session is unavailable: offline',
    });
    expect(result.reportPath).toMatch(/^reports\/worker-.*\/report-.*\.md$/);
    expect(await exists(join(root, 'reports'))).toBe(true);
    const [task] = (await readTaskState(root)).tasks;
    expect(task?.reportIds).toEqual([result.reportId]);
    expect(task?.deliveredReportIds).toEqual([]);
    expect((await runGit(['status', '--porcelain'], root)).stdout.trim()).toBe('');
  });

  it('为被管理会话投递失败块，未被管理的会话不投递', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root);
    const steer = vi.fn();
    const service = new SuperAgentService(
      makeContext({ sessionController: { resolveAgent: async () => ({ agent: { steer } }) } }),
      { home },
    );
    const { taskId } = await seedTask(service, 'worker');
    await service.notifyFailure('worker', { message: 'provider failed' });
    const block = messageText(steer.mock.calls[0]?.[0]);
    expect(block).toContain(`<task_session_failure sessionid="worker" taskid="${taskId}">`);
    expect(block).toContain('<error>\nprovider failed\n</error>');

    await service.notifyFailure('other', new Error('failed'));
    expect(steer).toHaveBeenCalledOnce();
  });

  it('调度会话不可用时失败通知只记日志', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root);
    const warnings: unknown[][] = [];
    await seedTask(new SuperAgentService(makeContext({}), { home }), 'worker');
    const unavailable = new SuperAgentService(makeContext({}, warnings), { home });
    await expect(unavailable.notifyFailure('worker', new Error('failed'))).resolves.toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.[0])).toContain('sessionController');
  });

  it('投递的消息停在待处理队列且调度会话已空闲时改为 followup', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root);
    const nextStep: { id: string }[] = [];
    const followup = vi.fn();
    const dispatch = {
      status: 'idle',
      steer: (message: { id: string }) => {
        nextStep.push({ id: message.id });
      },
      inbox: {
        nextStep,
        remove: (id: string) => {
          const index = nextStep.findIndex((item) => item.id === id);
          if (index >= 0) nextStep.splice(index, 1);
        },
      },
      followup,
    };
    const warnings: unknown[][] = [];
    const service = new SuperAgentService(
      makeContext(
        { sessionController: { resolveAgent: async () => ({ agent: dispatch }) } },
        warnings,
      ),
      { home },
    );
    const { taskId } = await seedTask(service, 'worker');

    await service.notifyFailure('worker', new Error('boom'));

    expect(followup).toHaveBeenCalledOnce();
    expect(messageText(followup.mock.calls[0]?.[0])).toContain(
      `<task_session_failure sessionid="worker" taskid="${taskId}">`,
    );
    expect(nextStep).toEqual([]);
    expect(String(warnings[0]?.[0])).toContain('delivering');
  });

  it('归档被管理会话时结束任务并写待注入记录，不投递即时消息', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root);
    const steer = vi.fn();
    const service = new SuperAgentService(
      makeContext({ sessionController: { resolveAgent: async () => ({ agent: { steer } }) } }),
      { home },
    );
    const { taskId } = await seedTask(service, 'worker');

    await service.notifyArchived('worker');
    expect(steer).not.toHaveBeenCalled();
    expect((await readTaskState(root)).tasks).toEqual([]);
    expect(await readArchivedTask(root, taskId)).toMatchObject({
      id: taskId,
      endReason: 'session_archived',
    });
    const notices = await readArchiveNotices(root);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ taskId, sessionId: 'worker' });
    expect(notices[0]?.id).toBe(`${taskId}:${notices[0]?.time}`);

    await service.notifyArchived('other');
    expect(await readArchiveNotices(root)).toHaveLength(1);
  });

  it('pruneTasks 归档已归档与已不存在的会话', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root);
    const ctx = makeContext({
      workspaceRegistry: { archivedSessionIds: ['archived'] },
      sessionQuery: { listSessions: async () => [{ header: { id: 'live' }, persisted: true }] },
    });
    const service = new SuperAgentService(ctx, { home });
    const archived = await seedTask(service, 'archived');
    const missing = await seedTask(service, 'missing');
    const live = await seedTask(service, 'live');

    await expect(service.pruneTasks()).resolves.toEqual({ ended: 2 });
    expect((await readTaskState(root)).tasks.map((task: Task) => task.sessionId)).toEqual(['live']);
    expect(await readArchivedTask(root, archived.taskId)).toMatchObject({
      endReason: 'session_archived',
    });
    expect(await readArchivedTask(root, missing.taskId)).toMatchObject({
      endReason: 'session_missing',
    });
    expect(await exists(join(root, 'archive', live.taskId))).toBe(false);
  });

  it('manageSession 拒绝调度会话、已管理会话与不存在的会话', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'dispatch');
    const agents = new Map<string, AgentLike>();
    const ctx = makeContext({
      sessionController: { resolveAgent: async (id: string) => agents.get(id) ?? null },
      workspaceRegistry: { list: () => [{ id: 'workspace-a', path: '/project' }] },
      sessionTitle: { get: () => ({ title: 'Fix widget' }) },
    });
    const service = new SuperAgentService(ctx, { home });

    await expect(service.manageSession('  ')).rejects.toThrow('session_manage needs a session id');
    await expect(service.manageSession('dispatch')).rejects.toThrow(
      'the dispatch session cannot be managed',
    );
    await expect(service.manageSession('ghost')).rejects.toThrow('session ghost does not exist');

    agents.set('worker', { session: { title: 'Fix widget', header: { cwd: '/project' } } });
    await expect(service.manageSession('worker')).resolves.toMatchObject({
      sessionId: 'worker',
      title: 'Fix widget',
    });
    await expect(service.managedTask('worker')).resolves.toMatchObject({
      sessionId: 'worker',
      title: 'Fix widget',
      workspaceId: 'workspace-a',
      cwd: '/project',
      messages: [{ text: 'Fix widget' }],
    });
    await expect(service.manageSession('worker')).rejects.toThrow(
      'session worker is already managed',
    );
  });

  it('manageSession 用会话首条用户消息作为任务消息', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'dispatch');
    const events = [
      { type: 'user/message', data: { content: [{ type: 'text', text: 'Please fix login' }] } },
    ];
    const session = {
      id: 'reporter',
      cwd: '/project',
      surface: { nodes: [0] },
      eventAt: (seq: number) => events[seq],
    };
    const ctx = makeContext({
      sessionController: { resolveAgent: async () => ({ agent: { session } }) },
      sessionTitle: { get: () => ({ title: 'Reporter' }) },
    });
    const service = new SuperAgentService(ctx, { home });
    await service.manageSession('reporter');
    await expect(service.managedTask('reporter')).resolves.toMatchObject({
      title: 'Reporter',
      workspaceId: null,
      messages: [{ text: 'Please fix login' }],
    });
  });

  it('manageSession 接管多行首条消息的会话后 updateTask 可找到任务', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'dispatch');
    const first = 'Fix login\n\nDetails:\nline three';
    const events = [{ type: 'user/message', data: { content: [{ type: 'text', text: first }] } }];
    const session = {
      id: 'multi',
      cwd: '/project',
      surface: { nodes: [0] },
      eventAt: (seq: number) => events[seq],
    };
    const ctx = makeContext({
      sessionController: { resolveAgent: async () => ({ agent: { session } }) },
      sessionTitle: { get: () => ({ title: 'Multi\nline title' }) },
    });
    const service = new SuperAgentService(ctx, { home });
    const { taskId, title } = await service.manageSession('multi');
    expect(title).toBe('Multi line title');
    await expect(
      service.updateTask({ taskId, status: 'waiting_user', addMessage: { text: 'a\nb' } }),
    ).resolves.toEqual({ taskId, status: 'waiting_user' });
    await expect(service.updateTask({ taskId, title: 'Renamed' })).resolves.toMatchObject({
      taskId,
    });
    expect((await service.managedTask('multi'))?.messages[0]?.text).toBe(first);
  });

  it('manageSession 在标题缺失时用会话 id 作为初始标题', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'dispatch');
    const session = { id: 'raw', cwd: '/project' };
    const ctx = makeContext({
      sessionController: { resolveAgent: async () => ({ agent: { session } }) },
      sessionTitle: { get: () => undefined },
    });
    const service = new SuperAgentService(ctx, { home });

    await expect(service.manageSession('raw')).resolves.toMatchObject({ title: 'raw' });
  });

  it('manageSession 把只有空白的标题回退为会话 id', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'dispatch');
    const session = { id: 'blank', cwd: '/project' };
    const ctx = makeContext({
      sessionController: { resolveAgent: async () => ({ agent: { session } }) },
      sessionTitle: { get: () => ({ title: '  \r\n\t ' }) },
    });
    const service = new SuperAgentService(ctx, { home });

    await expect(service.manageSession('blank')).resolves.toMatchObject({ title: 'blank' });
  });

  it('manageSession 在宿主没有标题服务时用会话 id 作为初始标题', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'dispatch');
    const session = { id: 'bare', cwd: '/project' };
    const service = new SuperAgentService(
      makeContext({
        sessionController: { resolveAgent: async () => ({ agent: { session } }) },
      }),
      { home },
    );

    await expect(service.manageSession('bare')).resolves.toMatchObject({ title: 'bare' });
  });

  it('调度会话已归档时新建并投递', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'archived');
    const steer = vi.fn();
    const ensure = vi.fn(async () => {
      await setBridgeState(home, root, 'rebuilt');
      return { sessionId: 'rebuilt' };
    });
    const service = new SuperAgentService(
      makeContext({
        sessionController: {
          resolveAgent: async (id: string) =>
            id === 'rebuilt' ? { agent: { steer } } : { agent: { steer: vi.fn() } },
        },
        workspaceRegistry: { archivedSessionIds: ['archived'] },
      }),
      { home, ensureDispatchSession: ensure, reportId: () => 'report-20260102030405-abc123' },
    );
    const { taskId } = await seedTask(service, 'worker');
    const result = await service.sendReport({ kind: 'progress', text: '归档后' }, 'worker');
    expect(result.delivered).toBe(true);
    expect(ensure).toHaveBeenCalledOnce();
    expect(String(ensure.mock.calls[0]?.[0]).replaceAll('\\', '/')).toBe(
      root.replaceAll('\\', '/'),
    );
    expect(steer).toHaveBeenCalledOnce();
    const block = messageText(steer.mock.calls[0]?.[0]);
    expect(block).toContain('<task_snapshot>');
    expect(block).toContain(`reports/${taskId}/report-20260102030405-abc123.md`);
    expect(block).toContain('before you reply');
    expect((await readBridgeState(home)).sessionId).toBe('rebuilt');
    expect((await readTaskState(root)).tasks[0]?.deliveredReportIds).toEqual([result.reportId]);
  });

  it('调度会话不存在时新建并投递', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'gone');
    const steer = vi.fn();
    const ensure = vi.fn(async () => {
      await setBridgeState(home, root, 'fresh');
      return { sessionId: 'fresh' };
    });
    const service = new SuperAgentService(
      makeContext({
        sessionController: {
          resolveAgent: async (id: string) =>
            id === 'gone' ? { error: sessionNotFound(id) } : { agent: { steer } },
        },
      }),
      { home, ensureDispatchSession: ensure },
    );
    await seedTask(service, 'worker');
    const result = await service.sendReport({ kind: 'progress', text: '缺失后' }, 'worker');
    expect(result.delivered).toBe(true);
    expect(ensure).toHaveBeenCalledOnce();
    expect(steer).toHaveBeenCalledOnce();
    expect((await readBridgeState(home)).sessionId).toBe('fresh');
  });

  it('调度会话解析返回其他错误时不新建', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'broken');
    const ensure = vi.fn();
    const service = new SuperAgentService(
      makeContext({
        sessionController: { resolveAgent: async () => ({ error: new Error('offline') }) },
      }),
      { home, ensureDispatchSession: ensure },
    );
    await seedTask(service, 'worker');
    const result = await service.sendReport({ kind: 'progress', text: '离线' }, 'worker');
    expect(result.delivered).toBe(false);
    expect(result.reason).toMatch(/^delivery_failed:/);
    expect(ensure).not.toHaveBeenCalled();
    expect(await exists(join(root, 'reports'))).toBe(true);
  });

  it('投递块列出全部未读报告并在送达后标记', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'dispatch');
    const steer = vi.fn();
    const service = new SuperAgentService(
      makeContext({ sessionController: { resolveAgent: async () => ({ agent: { steer } }) } }),
      { home, reportId: () => 'report-20260102030405-abc123' },
    );
    const { taskId } = await seedTask(service, 'worker');
    const ledgerPath = join(root, 'message-task-status.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8')) as {
      tasks: Array<{ id: string; reportIds: string[]; deliveredReportIds?: string[] }>;
    };
    const task = ledger.tasks[0];
    if (task !== undefined) {
      task.reportIds.push('report-20260101090000-old001');
      task.deliveredReportIds = [];
    }
    await writeFile(ledgerPath, JSON.stringify(ledger), 'utf8');

    const result = await service.sendReport({ kind: 'progress', text: '新的' }, 'worker');
    expect(result.delivered).toBe(true);
    const block = messageText(steer.mock.calls[0]?.[0]);
    expect(block).toContain(
      `<unread_report taskid="${taskId}" reportid="report-20260101090000-old001">reports/${taskId}/report-20260101090000-old001.md</unread_report>`,
    );
    expect(block).toContain(
      `<unread_report taskid="${taskId}" reportid="report-20260102030405-abc123">reports/${taskId}/report-20260102030405-abc123.md</unread_report>`,
    );
    expect((await readTaskState(root)).tasks[0]?.deliveredReportIds).toEqual([
      'report-20260101090000-old001',
      'report-20260102030405-abc123',
    ]);
    expect((await runGit(['status', '--porcelain'], root)).stdout.trim()).toBe('');
  });

  it('投递失败重试一次后成功', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'dispatch');
    const steer = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('steer failed');
      })
      .mockResolvedValue(undefined);
    const service = new SuperAgentService(
      makeContext({ sessionController: { resolveAgent: async () => ({ agent: { steer } }) } }),
      { home },
    );
    await seedTask(service, 'worker');
    const result = await service.sendReport({ kind: 'progress', text: '重试' }, 'worker');
    expect(result.delivered).toBe(true);
    expect(steer).toHaveBeenCalledTimes(2);
    expect((await readTaskState(root)).tasks[0]?.deliveredReportIds).toEqual([result.reportId]);
  });

  it('没有工作区时忽略报告', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(null, 'dispatch');
    const ensure = vi.fn();
    const service = new SuperAgentService(makeContext({}), { home, ensureDispatchSession: ensure });
    const result = await service.sendReport({ kind: 'progress', text: '无处存放' }, 'worker');
    expect(result).toEqual({ delivered: false, reason: 'no_workspace' });
    expect(ensure).not.toHaveBeenCalled();
    expect(await exists(join(root, 'reports'))).toBe(false);
    expect((await readBridgeState(home)).sessionId).toBe('dispatch');
  });

  it('并发上报只新建一个调度会话并按顺序投递', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, null);
    const steer = vi.fn();
    const ensure = vi.fn(async () => {
      await setBridgeState(home, root, 'shared');
      return { sessionId: 'shared' };
    });
    const service = new SuperAgentService(
      makeContext({ sessionController: { resolveAgent: async () => ({ agent: { steer } }) } }),
      { home, ensureDispatchSession: ensure },
    );
    await seedTask(service, 'worker-a');
    await seedTask(service, 'worker-b');
    const results = await Promise.all([
      service.sendReport({ kind: 'progress', text: '第一份' }, 'worker-a'),
      service.sendReport({ kind: 'progress', text: '第二份' }, 'worker-b'),
    ]);
    expect(results.map((result) => result.delivered)).toEqual([true, true]);
    expect(ensure).toHaveBeenCalledOnce();
    const blocks = steer.mock.calls.map((call) => messageText(call[0]));
    const reportIds = blocks.flatMap((block) =>
      [...block.matchAll(/<unread_report taskid="[^"]*" reportid="([^"]*)"/g)].map(
        (match) => match[1],
      ),
    );
    expect(reportIds).toHaveLength(2);
    expect(new Set(reportIds).size).toBe(2);
    expect(blocks.some((block) => block.includes('<task_snapshot>'))).toBe(true);
    const tasks = (await readTaskState(root)).tasks;
    expect(tasks.reduce((total, task) => total + task.deliveredReportIds.length, 0)).toBe(2);
  });

  it('恢复归档会话时解除归档、恢复任务并重新置顶', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(normalizeWorkspacePath(root));
    const unarchive = vi.fn(async () => undefined);
    const pin = vi.fn(async () => undefined);
    const ctx = makeContext({
      workspaceRegistry: {
        archivedSessionIds: ['worker'],
        unarchiveSession: unarchive,
        pinSession: pin,
      },
    });
    const service = new SuperAgentService(ctx, { home });
    const seeded = await seedTask(service, 'worker');
    await service.notifyArchived('worker');
    expect(await readArchiveNotices(root)).toHaveLength(1);

    await expect(service.restoreSession(' worker ', { pin: true })).resolves.toEqual({
      sessionId: 'worker',
      taskId: seeded.taskId,
      taskRestored: true,
      pinned: true,
    });
    expect(unarchive).toHaveBeenCalledWith('worker');
    expect(pin).toHaveBeenCalledWith('worker');
    await expect(service.managedTask('worker')).resolves.toMatchObject({
      id: seeded.taskId,
      status: 'in_progress',
    });
    expect(await readArchiveNotices(root)).toEqual([]);
  });

  it('恢复已完成任务的会话时不恢复任务并给出原因', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(normalizeWorkspacePath(root));
    const ctx = makeContext({
      workspaceRegistry: {
        archivedSessionIds: ['worker'],
        unarchiveSession: vi.fn(async () => undefined),
        pinSession: vi.fn(async () => undefined),
      },
    });
    const service = new SuperAgentService(ctx, { home });
    const seeded = await seedTask(service, 'worker');
    await service.endTask(seeded.taskId, 'completed');

    const result = await service.restoreSession('worker', { pin: true });
    expect(result.taskRestored).toBe(false);
    expect(result).not.toHaveProperty('taskId');
    expect(result.warning).toContain('completed');
    await expect(service.managedTask('worker')).resolves.toBeUndefined();
  });

  it('拒绝恢复未归档会话，pin: false 时保持未置顶', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(normalizeWorkspacePath(root));
    const unarchive = vi.fn(async () => undefined);
    const pin = vi.fn(async () => undefined);
    const archived = new Set<string>();
    const ctx = makeContext({
      workspaceRegistry: {
        get archivedSessionIds() {
          return [...archived];
        },
        unarchiveSession: unarchive,
        pinSession: pin,
      },
    });
    const service = new SuperAgentService(ctx, { home });

    await expect(service.restoreSession('worker', { pin: true })).rejects.toThrow(
      /is not archived/,
    );
    expect(unarchive).not.toHaveBeenCalled();

    archived.add('worker');
    const result = await service.restoreSession('worker', { pin: false });
    expect(result).toMatchObject({ sessionId: 'worker', taskRestored: false, pinned: false });
    expect(pin).not.toHaveBeenCalled();
  });

  it('置顶失败时保留已完成的恢复并给出警告', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(normalizeWorkspacePath(root));
    const ctx = makeContext({
      workspaceRegistry: {
        archivedSessionIds: ['worker'],
        unarchiveSession: vi.fn(async () => undefined),
        pinSession: vi.fn(async () => {
          throw new Error('pin refused');
        }),
      },
    });
    const service = new SuperAgentService(ctx, { home });
    const seeded = await seedTask(service, 'worker');
    await service.endTask(seeded.taskId, 'session_archived');

    const result = await service.restoreSession('worker', { pin: true });
    expect(result).toMatchObject({ taskId: seeded.taskId, taskRestored: true, pinned: false });
    expect(result.warning).toContain('pinning the session failed: pin refused');
  });

  it('没有调度工作区时只解除归档', async () => {
    const home = await bridgeHome(null);
    const unarchive = vi.fn(async () => undefined);
    const ctx = makeContext({
      workspaceRegistry: {
        archivedSessionIds: ['worker'],
        unarchiveSession: unarchive,
        pinSession: vi.fn(async () => undefined),
      },
    });
    const service = new SuperAgentService(ctx, { home });

    const result = await service.restoreSession('worker', { pin: false });
    expect(unarchive).toHaveBeenCalledWith('worker');
    expect(result).toMatchObject({ sessionId: 'worker', taskRestored: false, pinned: false });
    expect(result.warning).toContain('has no workspaceRoot');
  });

  it('注册表缺失时拒绝恢复', async () => {
    const service = new SuperAgentService(makeContext({}), { home: await bridgeHome('/dispatch') });
    await expect(service.restoreSession('worker', { pin: true })).rejects.toThrow(
      /workspaceRegistry is unavailable/,
    );
  });

  it('仅在 Windows 上转换盘符工作区', async () => {
    const ctx = makeContext({});
    const home = await bridgeHome('/z/dispatch-root');
    const rootFor = async (platform: NodeJS.Platform) => {
      const service = new SuperAgentService(ctx, { home, platform });
      const state = await (
        service as unknown as { bridgeState(): Promise<{ workspaceRoot: string | null }> }
      ).bridgeState();
      return state.workspaceRoot;
    };
    await expect(rootFor('win32')).resolves.toBe('Z:/dispatch-root');
    await expect(rootFor('linux')).resolves.toBe('/z/dispatch-root');
  });
});

describe('SuperAgentService 接管补发', () => {
  it('manageSession 建立任务后把会话与任务标识交给补发入口', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'dispatch');
    const ctx = makeContext({
      sessionController: {
        resolveAgent: async () => ({
          agent: { session: { header: { cwd: '/project' } } },
        }),
      },
      sessionTitle: { get: () => ({ title: 'Worker' }) },
    });
    const service = new SuperAgentService(ctx, { home });
    const catchUp = vi.fn(async () => undefined);
    service.setTakeoverReporter({ catchUp });

    const result = await service.manageSession('worker');

    expect(catchUp).toHaveBeenCalledExactlyOnceWith('worker', result.taskId);
    await expect(service.managedTask('worker')).resolves.toMatchObject({ sessionId: 'worker' });
  });

  it('补发失败时接管照常成功并写日志', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'dispatch');
    const warnings: unknown[][] = [];
    const ctx = makeContext(
      {
        sessionController: {
          resolveAgent: async () => ({
            agent: { session: { header: { cwd: '/project' } } },
          }),
        },
        sessionTitle: { get: () => ({ title: 'Worker' }) },
      },
      warnings,
    );
    const service = new SuperAgentService(ctx, { home });
    service.setTakeoverReporter({
      catchUp: async () => {
        throw new Error('dispatch offline');
      },
    });

    await expect(service.manageSession('worker')).resolves.toMatchObject({
      sessionId: 'worker',
      title: 'Worker',
    });
    const warning = warnings.find((args) => String(args[0]).includes('takeover report failed'));
    expect(warning?.[1]).toEqual(new Error('dispatch offline'));
  });

  it('直接建任务不触发补发', async () => {
    const root = await temporaryDirectory();
    const home = await bridgeHome(root, 'dispatch');
    const service = new SuperAgentService(makeContext({}), { home });
    const catchUp = vi.fn(async () => undefined);
    service.setTakeoverReporter({ catchUp });

    await service.createTask({
      title: 'Created',
      sessionId: 'created',
      workspaceId: null,
      cwd: '/project',
      message: { text: 'do it' },
    });

    expect(catchUp).not.toHaveBeenCalled();
  });
});
