// 卡片本地索引测试：记录、持久化重载、上限淘汰与损坏文件容错。
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { CardIndexStore } from '../../src/card-index.ts';

const dirs: string[] = [];

async function tempFile(name = 'card-index.json'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'lark-card-index-'));
  dirs.push(dir);
  return join(dir, name);
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('CardIndexStore', () => {
  it('记录并持久化卡片元信息，新建实例可重新读取', async () => {
    const file = await tempFile();
    const store = new CardIndexStore(file);
    await store.record(
      'om_card_1',
      { summary: '登录重构完成', taskId: 'task-1', taskTitle: '修复登录' },
      1000,
    );
    expect(await store.lookup('om_card_1')).toEqual({
      summary: '登录重构完成',
      taskId: 'task-1',
      taskTitle: '修复登录',
      recordedAt: 1000,
    });

    const reloaded = new CardIndexStore(file);
    expect(await reloaded.lookup('om_card_1')).toEqual({
      summary: '登录重构完成',
      taskId: 'task-1',
      taskTitle: '修复登录',
      recordedAt: 1000,
    });
  });

  it('超过上限时按 recordedAt 淘汰最旧记录', async () => {
    const file = await tempFile();
    const store = new CardIndexStore(file, 2);
    await store.record('om_1', { summary: '第一条' }, 100);
    await store.record('om_2', { summary: '第二条' }, 200);
    await store.record('om_3', { summary: '第三条' }, 300);

    expect(await store.lookup('om_1')).toBeUndefined();
    expect((await store.lookup('om_2'))?.summary).toBe('第二条');
    expect((await store.lookup('om_3'))?.summary).toBe('第三条');
  });

  it('文件缺失或内容损坏时安全回退为空索引', async () => {
    const missing = await tempFile('missing.json');
    expect(await new CardIndexStore(missing).lookup('om_x')).toBeUndefined();

    const broken = await tempFile('broken.json');
    await writeFile(broken, '{not-json', 'utf8');
    expect(await new CardIndexStore(broken).lookup('om_x')).toBeUndefined();
  });
});
