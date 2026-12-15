#!/usr/bin/env node
/**
 * Hermetic E2E 静态守卫脚本。
 * 扫描 tests/hermetic-e2e/ 目录，禁止对内部跨行模块或跨行服务进行 Mock/Spy 截断，
 * 保证封闭式端到端测试始终满足「内部三行全真装配，仅最外层外部边界可替身」的硬标准。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const E2E_DIR = path.join(ROOT, 'tests', 'hermetic-e2e');

/** 允许的唯一外层边界模块（Lark CLI 网络/子进程边界与配置路径重定向除外，严格禁止内部跨行模块）。 */
const FORBIDDEN_MOCK_PATTERNS = [
  {
    name: '禁止 vi.mock 内部业务模块（index / bridge / sessions / tools / lark-super-agent / sa-dispatch）',
    regex:
      /\bvi\.mock\(\s*['"`][^'"`]*\/src\/(index|bridge|sessions|tools|notify-card|notify-tasks|reactions|routes|restart-recovery|lark-super-agent|sa-dispatch)[^'"`]*['"`]/g,
  },
  {
    name: '禁止 vi.spyOn 截断内部核心模块（EventBridge / SessionManager / SuperAgentService / NotesStore）',
    regex:
      /\bvi\.spyOn\(\s*(EventBridge|SessionManager|SuperAgentService|NotesStore|AutoArchiveScheduler|RestartRecoveryScheduler)\b/g,
  },
  {
    name: '禁止手工伪造跨行服务对象 larkSuperAgent / larkBridgeSessions（必须通过真实插件 apply 注册）',
    regex: /\b(larkSuperAgent|larkBridgeSessions)\s*:\s*\{/g,
  },
  {
    name: '禁止引用仓外本机用户目录路径（~/.dsh/profiles）',
    regex: /['"`][^'"`]*\.dsh[/\\]profiles[/\\]lark-sa[^'"`]*['"`]/g,
  },
];

function collectFiles(dir) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full));
    } else if (/\.(ts|tsx|mjs|js)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function lineNumberAt(text, index) {
  return text.slice(0, index).split('\n').length;
}

const files = collectFiles(E2E_DIR);
const violations = [];

for (const file of files) {
  const content = readFileSync(file, 'utf8');
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  for (const rule of FORBIDDEN_MOCK_PATTERNS) {
    rule.regex.lastIndex = 0;
    let match = rule.regex.exec(content);
    while (match !== null) {
      violations.push({
        file: rel,
        line: lineNumberAt(content, match.index),
        rule: rule.name,
        snippet: match[0],
      });
      match = rule.regex.exec(content);
    }
  }
}

if (violations.length > 0) {
  console.error('[check-e2e-guard] 检测到违反 Hermetic E2E 硬标准的内部 Mock 或环境耦合：');
  for (const v of violations) {
    console.error(`  - ${v.file}:${v.line} | ${v.rule}\n      命中: ${v.snippet}`);
  }
  process.exit(1);
}

console.log(
  `[check-e2e-guard] 通过：已扫描 ${files.length} 个 hermetic-e2e 文件，零内部跨行 Mock。`,
);
