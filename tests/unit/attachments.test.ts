// 附件解析测试：两种解析顺序、路径写法、形态判定与四类不可用情形。
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AttachmentError,
  attachmentCandidates,
  attachmentKind,
  MAX_NOTIFY_ATTACHMENTS,
  resolveAttachments as resolveAll,
  resolveAttachment,
} from '../../src/attachments.ts';

let root = '';
let workspace = '';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lark-attach-'));
  workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 建一个指定大小的文件。 */
async function makeFile(path: string, bytes = 4): Promise<void> {
  await writeFile(path, 'data');
  if (bytes > 4) await truncate(path, bytes);
}

/** 断言失败码。 */
async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    throw new Error('should throw');
  } catch (error) {
    expect(error).toBeInstanceOf(AttachmentError);
    expect((error as AttachmentError).code).toBe(code);
  }
}

describe('attachmentCandidates', () => {
  it('相对路径先按工作区解析，再按完整路径', () => {
    const candidates = attachmentCandidates('docs/a.md', workspace);
    expect(candidates[0]).toBe(resolve(workspace, 'docs/a.md'));
    expect(candidates[1]).toBe(resolve('docs/a.md'));
  });

  it('完整路径只有一个候选', () => {
    expect(attachmentCandidates('/srv/a.md', workspace)).toEqual([resolve('/srv/a.md')]);
  });

  it.runIf(process.platform === 'win32')('Windows 盘符路径直接使用', () => {
    expect(attachmentCandidates('C:/work/a.md', workspace)).toEqual([resolve('C:/work/a.md')]);
  });

  it.runIf(process.platform === 'win32')('/c/ 风格路径在 Windows 上转成盘符形式', () => {
    expect(attachmentCandidates('/c/work/a.md', workspace)).toEqual([resolve('C:/work/a.md')]);
  });

  it('~ 展开为用户主目录', () => {
    expect(attachmentCandidates('~/a.md', workspace)).toEqual([resolve(join(homedir(), 'a.md'))]);
  });
});

describe('attachmentKind', () => {
  it.each(['a.png', 'b.JPG', 'c.webp', 'd.heic'])('%s 是图片', (name) => {
    expect(attachmentKind(name)).toBe('image');
  });

  it.each(['a.pdf', 'b.md', 'c.mp4', 'd.zip', 'noext'])('%s 是文件', (name) => {
    expect(attachmentKind(name)).toBe('file');
  });
});

describe('resolveAttachment', () => {
  it('工作区相对命中时用工作区里的文件', async () => {
    await makeFile(join(workspace, 'report.md'));
    const attachment = await resolveAttachment('report.md', workspace);
    expect(attachment).toEqual({
      path: join(workspace, 'report.md'),
      name: 'report.md',
      dir: workspace,
      kind: 'file',
    });
  });

  it('完整路径命中时用完整路径', async () => {
    await makeFile(join(root, 'outside.png'));
    const attachment = await resolveAttachment(join(root, 'outside.png'), workspace);
    expect(attachment.name).toBe('outside.png');
    expect(attachment.kind).toBe('image');
  });

  it('工作区与完整路径都有时取工作区', async () => {
    await makeFile(join(workspace, 'same.txt'));
    const nested = join(root, 'workspace', 'same.txt');
    expect((await resolveAttachment('same.txt', workspace)).path).toBe(nested);
  });

  it('路径含空格与中文时保留原名', async () => {
    await makeFile(join(workspace, '报告 v2.md'));
    const attachment = await resolveAttachment('报告 v2.md', workspace);
    expect(attachment.name).toBe('报告 v2.md');
  });

  it('Windows 下文件名含 shell 元字符时判为不可用', async () => {
    await makeFile(join(workspace, 'a&b.txt'));
    await expectCode(
      resolveAttachment('a&b.txt', workspace, 'win32'),
      'attachment-name-unsupported',
    );
  });

  it('两种解析都失败时报 attachment-not-found', async () => {
    await expectCode(resolveAttachment('missing.md', workspace), 'attachment-not-found');
  });

  it('指向目录时报 attachment-not-found', async () => {
    await mkdir(join(workspace, 'folder'));
    await expectCode(resolveAttachment('folder', workspace), 'attachment-not-found');
  });

  it('空路径报 invalid-attachment', async () => {
    await expectCode(resolveAttachment('   ', workspace), 'invalid-attachment');
  });

  it('图片超过 10 MB 时报 attachment-too-large', async () => {
    await makeFile(join(workspace, 'big.png'), 10 * 1024 * 1024 + 1);
    await expectCode(resolveAttachment('big.png', workspace), 'attachment-too-large');
  });

  it('文件超过 30 MB 时报 attachment-too-large', async () => {
    await makeFile(join(workspace, 'big.pdf'), 30 * 1024 * 1024 + 1);
    await expectCode(resolveAttachment('big.pdf', workspace), 'attachment-too-large');
  });

  it('文件正好等于上限时可用', async () => {
    await makeFile(join(workspace, 'edge.pdf'), 30 * 1024 * 1024);
    await expect(resolveAttachment('edge.pdf', workspace)).resolves.toMatchObject({
      kind: 'file',
    });
  });
});

describe('resolveAttachments', () => {
  it('按输入顺序返回', async () => {
    await makeFile(join(workspace, 'a.png'));
    await makeFile(join(workspace, 'b.pdf'));
    const attachments = await resolveAll(['b.pdf', 'a.png'], workspace);
    expect(attachments.map((attachment) => attachment.name)).toEqual(['b.pdf', 'a.png']);
  });

  it('超过数量上限时报 too-many-attachments', async () => {
    const raws = Array.from({ length: MAX_NOTIFY_ATTACHMENTS + 1 }, (_, index) => `${index}.txt`);
    await expectCode(resolveAll(raws, workspace), 'too-many-attachments');
  });
});
