// 预设补丁结构测试：主行、调度服务行与调度预设，以及与标准快照的差异。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

type Entry = {
  id: string;
  name: string;
  config?: unknown;
  [key: string]: unknown;
};

type PresetConfig = {
  id: string;
  name: string;
  description: string;
  plugins: Entry[];
  [key: string]: unknown;
};

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('期望对象');
  }
  return value as Record<string, unknown>;
}

function readYaml(file: string): unknown {
  return parse(readFileSync(path.join(ROOT, file), 'utf8'), {
    customTags: [
      {
        tag: 'tag:yaml.org,2002:js',
        resolve: (value: string) => value,
      },
    ],
  });
}

function insertedRows(patch: unknown): Entry[] {
  const operations = patch as unknown[];
  expect(Array.isArray(operations)).toBe(true);
  expect(operations).toHaveLength(1);
  const operation = asRecord(operations[0]);
  expect(Object.keys(operation)).toEqual(['insert']);
  return operation.insert as Entry[];
}

function preset(rows: Entry[], rowId: string): PresetConfig {
  const row = rows.find((entry) => entry.id === rowId);
  expect(row).toBeDefined();
  return asRecord(row?.config) as PresetConfig;
}

const rows = insertedRows(readYaml('cordis.patch.yml'));
const standardRows = insertedRows(readYaml('tests/support/standard-preset.yml'));
const standard = preset(standardRows, 'preset-standard');
const dispatch = preset(rows, 'preset-sa-dispatch');

describe('SA 预设补丁', () => {
  it('主行之后声明调度服务与调度预设，入口名正确', () => {
    expect(rows.map((row) => row.id)).toEqual([
      'dsh-plugin-lark-bridge',
      'lark-super-agent',
      'preset-sa-dispatch',
    ]);
    expect(rows.map((row) => row.name)).toEqual([
      'dsh-plugin-lark-bridge',
      'dsh-plugin-lark-bridge/lark-super-agent',
      '@deepseek-ai/dsh-agent-preset',
    ]);
    expect(dispatch).toMatchObject({
      id: 'sa-dispatch',
      name: 'SA-调度会话',
      description: expect.any(String),
    });
    expect(dispatch.description.trim()).not.toBe('');
  });

  it('调度服务行不带默认配置', () => {
    const row = rows.find((entry) => entry.id === 'lark-super-agent');
    expect(row?.config).toBeUndefined();
  });

  it('主行配置只有 workspaceRoot', () => {
    expect(rows[0]?.config).toEqual({ workspaceRoot: '' });
  });

  it('调度预设只含契约子行与平台条件', () => {
    expect(dispatch.plugins.map((entry) => [entry.id, entry.name])).toEqual([
      ['persona', '@deepseek-ai/dsh-persona'],
      ['agent-instructions', '@deepseek-ai/dsh-agent-instructions'],
      ['time-context', '@deepseek-ai/dsh-time-context'],
      ['tool-bash', '@deepseek-ai/dsh-tool-bash'],
      ['tool-pwsh', '@deepseek-ai/dsh-tool-pwsh'],
      ['tool-fs', '@deepseek-ai/dsh-tool-fs'],
      ['tool-fs-search', '@deepseek-ai/dsh-tool-fs-search'],
      ['tool-web', '@deepseek-ai/dsh-tool-web'],
      ['skill-filesystem', '@deepseek-ai/dsh-skill-filesystem'],
      ['tool-skill', '@deepseek-ai/dsh-tool-skill'],
      ['compaction', 'cordis:group'],
      ['meta-tools', 'dsh-plugin-meta-tools'],
      ['sa-dispatch', 'dsh-plugin-lark-bridge/sa-dispatch'],
    ]);
    expect(dispatch.plugins.find((entry) => entry.id === 'tool-bash')?.disabled).toBe(
      "process.platform === 'win32'",
    );
    expect(dispatch.plugins.find((entry) => entry.id === 'tool-pwsh')?.disabled).toBe(
      "process.platform !== 'win32'",
    );
  });

  it('调度预设的 compaction-basic 使用调优后的压缩参数，其余压缩子行相同', () => {
    const dispatchChildren = asRecord(
      dispatch.plugins.find((entry) => entry.id === 'compaction') ?? {},
    ).config as Entry[];
    const standardChildren = asRecord(
      standard.plugins.find((entry) => entry.id === 'compaction') ?? {},
    ).config as Entry[];
    expect(dispatchChildren.map((entry) => entry.id)).toEqual([
      'compaction-basic',
      'command-compact',
      'tool-result-pruner',
    ]);
    expect(dispatchChildren.find((entry) => entry.id === 'compaction-basic')?.config).toEqual({
      headroomTokens: 16384,
      thresholdRatio: 0.8,
      retainRatio: 0.1,
      maxTokens: 16384,
      compactionRetries: 0,
    });
    expect(
      standardChildren.find((entry) => entry.id === 'compaction-basic')?.config,
    ).toBeUndefined();
    const withoutThreshold = (entries: Entry[]) =>
      entries.filter((entry) => entry.id !== 'compaction-basic');
    expect(withoutThreshold(dispatchChildren)).toEqual(withoutThreshold(standardChildren));
  });

  it('meta-tools 关闭 session_create 由 sa-dispatch 覆写，其余十三项全开', () => {
    const metaTools = dispatch.plugins.find((entry) => entry.id === 'meta-tools');
    expect(metaTools?.config).toEqual({
      workspace_list: true,
      workspace_create: true,
      workspace_remove: true,
      workspace_rename: true,
      session_list: true,
      session_get: true,
      session_create: false,
      session_stop: true,
      session_send: true,
      session_pin: true,
      session_archive: true,
      list_models: true,
      // 开关名是 session_switch_model，工具名是 session_model。
      session_switch_model: true,
      list_presets: true,
    });
  });

  it('调度预设无 ask-user，skill-filesystem 不含 customSkillDirs', () => {
    expect(dispatch.plugins.some((entry) => entry.id === 'tool-ask-user')).toBe(false);
    expect(dispatch.plugins.some((entry) => entry.name === '@deepseek-ai/dsh-tool-ask-user')).toBe(
      false,
    );
    const skill = dispatch.plugins.find((entry) => entry.id === 'skill-filesystem');
    expect(skill?.name).toBe('@deepseek-ai/dsh-skill-filesystem');
    expect(asRecord(skill ?? {}).config).toBeUndefined();
  });

  it('不设默认预设，不修改标准预设或预设注册服务', () => {
    expect(Object.keys(dispatch).sort()).toEqual(['description', 'id', 'name', 'plugins']);
    expect(rows.some((row) => row.id === 'preset-standard')).toBe(false);
    expect(rows.some((row) => row.id === 'agent-preset-registry')).toBe(false);
    expect(rows.some((row) => row.name === '@deepseek-ai/dsh-agent-preset-registry')).toBe(false);
  });
});
