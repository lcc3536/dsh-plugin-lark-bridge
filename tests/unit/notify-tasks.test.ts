// 任务解析与活跃任务快照测试：按 task_id 读取台账，覆盖未配置工作区、台账损坏与任务缺失。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { findTaskByThreadOrRoot, readActiveTasks, resolveTask } from '../../src/notify-tasks.ts';

const directories: string[] = [];

async function temporary(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'notify-tasks-'));
  directories.push(directory);
  return directory;
}

async function setup(workspaceRoot: string | null, ledger?: unknown) {
  const home = await temporary();
  await mkdir(join(home, 'lark-bridge'), { recursive: true });
  await writeFile(
    join(home, 'lark-bridge', 'state.json'),
    JSON.stringify({ sessionId: 'dispatch', workspaceRoot }),
    'utf8',
  );
  if (workspaceRoot !== null && ledger !== undefined) {
    await writeFile(
      join(workspaceRoot, 'message-task-status.json'),
      typeof ledger === 'string' ? ledger : JSON.stringify(ledger),
      'utf8',
    );
  }
  return home;
}

const task = {
  id: 'task-20260101000000-abcd',
  title: '修复登录',
  status: 'in_progress',
  sessionId: 'worker-1',
  workspaceId: null,
  cwd: '/tmp',
  reportIds: [],
  messages: [{ text: 'start', time: '2026-01-01T00:00:00.000+08:00' }],
  createdAt: '2026-01-01T00:00:00.000+08:00',
  updatedAt: '2026-01-01T00:00:00.000+08:00',
};

afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('resolveTask', () => {
  it('返回未结束任务的标题与任务会话', async () => {
    const root = await temporary();
    const home = await setup(root, { version: 2, tasks: [task] });
    await expect(resolveTask(task.id, home)).resolves.toEqual({
      id: task.id,
      title: '修复登录',
      sessionId: 'worker-1',
    });
  });

  it('活跃台账未命中时回退读取 archive/<taskId>/task.json 并标记 archived', async () => {
    const root = await temporary();
    const home = await setup(root, { version: 2, tasks: [] });
    const archiveDir = join(root, 'archive', task.id);
    await mkdir(archiveDir, { recursive: true });
    await writeFile(
      join(archiveDir, 'task.json'),
      JSON.stringify({ ...task, archivedAt: '2026-01-01T01:00:00.000+08:00' }),
      'utf8',
    );
    await expect(resolveTask(task.id, home)).resolves.toEqual({
      id: task.id,
      title: '修复登录',
      sessionId: 'worker-1',
      archived: true,
    });
  });

  it('拒绝包含路径穿越字符的 taskId，直接抛 task-not-found', async () => {
    const root = await temporary();
    const home = await setup(root, { version: 2, tasks: [] });
    await expect(resolveTask('../message-task-status', home)).rejects.toMatchObject({
      code: 'task-not-found',
    });
  });

  it('任务不存在且未归档时抛 task-not-found', async () => {
    const root = await temporary();
    const home = await setup(root, { version: 2, tasks: [] });
    await expect(resolveTask('task-20260101000000-ffff', home)).rejects.toMatchObject({
      code: 'task-not-found',
    });
  });

  it('未配置调度工作区时抛 task-ledger-unavailable', async () => {
    const home = await setup(null);
    await expect(resolveTask(task.id, home)).rejects.toMatchObject({
      code: 'task-ledger-unavailable',
    });
  });

  it('台账校验失败时抛 task-ledger-unavailable 而不是 task-not-found', async () => {
    const root = await temporary();
    const home = await setup(root, '{ not json');
    await expect(resolveTask(task.id, home)).rejects.toMatchObject({
      code: 'task-ledger-unavailable',
    });
  });
});

describe('readActiveTasks', () => {
  it('返回活跃任务的标识、标题与任务会话', async () => {
    const root = await temporary();
    const home = await setup(root, { version: 2, tasks: [task] });
    await expect(readActiveTasks(home)).resolves.toEqual({
      available: true,
      tasks: [{ id: task.id, title: '修复登录', sessionId: 'worker-1' }],
    });
  });

  it('台账为空时返回 available 为 true 且任务列表为空', async () => {
    const root = await temporary();
    const home = await setup(root, { version: 2, tasks: [] });
    await expect(readActiveTasks(home)).resolves.toEqual({ available: true, tasks: [] });
  });

  it('未配置调度工作区或台账校验失败时返回 available 为 false', async () => {
    const homeNoRoot = await setup(null);
    await expect(readActiveTasks(homeNoRoot)).resolves.toEqual({ available: false, tasks: [] });

    const root = await temporary();
    const homeBroken = await setup(root, '{ not json');
    await expect(readActiveTasks(homeBroken)).resolves.toEqual({ available: false, tasks: [] });
  });
});

describe('findTaskByThreadOrRoot', () => {
  it('按 threadId 或 rootMessageId 命中活跃任务，并透出根消息与话题标识', async () => {
    const root = await temporary();
    const threadedTask = {
      ...task,
      rootMessageId: 'om_root_1',
      threadId: 'omt_thread_1',
    };
    const home = await setup(root, { version: 2, tasks: [threadedTask] });
    await expect(findTaskByThreadOrRoot({ threadId: 'omt_thread_1' }, home)).resolves.toEqual({
      id: task.id,
      title: '修复登录',
      sessionId: 'worker-1',
      rootMessageId: 'om_root_1',
      threadId: 'omt_thread_1',
    });
    await expect(findTaskByThreadOrRoot({ rootId: 'om_root_1' }, home)).resolves.toEqual({
      id: task.id,
      title: '修复登录',
      sessionId: 'worker-1',
      rootMessageId: 'om_root_1',
      threadId: 'omt_thread_1',
    });
  });

  it('活跃台账未命中时回退检索 archive 目录并返回 archived: true', async () => {
    const root = await temporary();
    const home = await setup(root, { version: 2, tasks: [] });
    const archiveDir = join(root, 'archive', task.id);
    await mkdir(archiveDir, { recursive: true });
    await writeFile(
      join(archiveDir, 'task.json'),
      JSON.stringify({
        ...task,
        rootMessageId: 'om_root_arch',
        threadId: 'omt_arch',
        archivedAt: '2026-01-01T01:00:00.000+08:00',
        endReason: 'completed',
      }),
      'utf8',
    );
    await expect(findTaskByThreadOrRoot({ rootId: 'om_root_arch' }, home)).resolves.toEqual({
      id: task.id,
      title: '修复登录',
      sessionId: 'worker-1',
      rootMessageId: 'om_root_arch',
      threadId: 'omt_arch',
      archived: true,
    });
    await expect(
      findTaskByThreadOrRoot({ threadId: 'omt_missing' }, home),
    ).resolves.toBeUndefined();
    await expect(findTaskByThreadOrRoot({}, home)).resolves.toBeUndefined();
  });
});
