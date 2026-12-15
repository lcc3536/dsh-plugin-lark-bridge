#!/usr/bin/env node
/**
 * E2E-C5 自动量化记分器：
 * 读取 tests/e2e-manifest.json（固定分母真值表）与 L4 真宿主实跑生成的客观证据文件
 * （.dsh/skills/real-device-test/last-run-evidence.json），并实时运行 check-e2e-guard.mjs
 * 核算 MDR，输出精确分子/分母百分比与未覆盖缺口列表。
 *
 * 用法：
 *   node scripts/e2e-scorecard.mjs
 *   node scripts/e2e-scorecard.mjs --strict   # P0 JC < 100% 或 MDR > 0% 时非零退出
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = join(ROOT, 'tests', 'e2e-manifest.json');
const EVIDENCE_PATH = join(ROOT, '.dsh', 'skills', 'real-device-test', 'last-run-evidence.json');
const SCORECARD_OUT = join(ROOT, '.dsh', 'skills', 'real-device-test', 'last-scorecard.json');

const strict = process.argv.includes('--strict');

if (!existsSync(MANIFEST_PATH)) {
  console.error(`[e2e-scorecard] 缺少真值清单: ${MANIFEST_PATH}`);
  process.exit(1);
}
if (!existsSync(EVIDENCE_PATH)) {
  console.error(
    `[e2e-scorecard] 缺少 L4 真宿主实跑证据文件: ${EVIDENCE_PATH}\n请先运行: npm run test:e2e:real-host`,
  );
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
const evidence = JSON.parse(readFileSync(EVIDENCE_PATH, 'utf8'));

/** 运行静态守卫核算 MDR（Mock 退化率）。 */
let guardPassed = false;
try {
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'check-e2e-guard.mjs')], {
    cwd: ROOT,
    stdio: 'pipe',
  });
  guardPassed = true;
} catch {
  guardPassed = false;
}

function scoreDimension(items, hitList) {
  const hitSet = new Set(Array.isArray(hitList) ? hitList : []);
  const matched = items.filter((item) => hitSet.has(item.id));
  const missing = items.filter((item) => !hitSet.has(item.id));
  const total = items.length;
  const count = matched.length;
  const pct = total === 0 ? 100 : Number(((count / total) * 100).toFixed(1));
  return { count, total, pct, matchedIds: matched.map((x) => x.id), missing };
}

const jc = scoreDimension(manifest.journeys, evidence.journeys);
const bhc = scoreDimension(manifest.boundaries, evidence.boundaries);
const stc = scoreDimension(manifest.stateTransitions, evidence.stateTransitions);
const frc = scoreDimension(manifest.faults, evidence.faults);
const mockedBoundaries = guardPassed ? Number(evidence.mockedInternalBoundaries ?? 0) : 1;
const mdrTotal = Math.max(1, bhc.count);
const mdrPct = Number(((mockedBoundaries / mdrTotal) * 100).toFixed(1));

const scorecard = {
  generatedAt: new Date().toISOString(),
  evidenceRunAt: evidence.runAt ?? null,
  totalDurationMs: evidence.totalDurationMs ?? null,
  metrics: {
    JC: { count: jc.count, total: jc.total, pct: jc.pct },
    BHC: { count: bhc.count, total: bhc.total, pct: bhc.pct },
    STC: { count: stc.count, total: stc.total, pct: stc.pct },
    MDR: { mocked: mockedBoundaries, total: mdrTotal, pct: mdrPct, guardPassed },
    FRC: { count: frc.count, total: frc.total, pct: frc.pct },
  },
  telemetry: evidence.telemetry ?? {},
  missing: {
    journeys: jc.missing.map((x) => `${x.id}: ${x.name}`),
    boundaries: bhc.missing.map((x) => `${x.id}: ${x.name}`),
    stateTransitions: stc.missing.map((x) => `${x.id}: ${x.name}`),
    faults: frc.missing.map((x) => `${x.id}: ${x.name}`),
  },
};

writeFileSync(SCORECARD_OUT, `${JSON.stringify(scorecard, null, 2)}\n`, 'utf8');

console.log('\n================ E2E-C5 自动量化记分卡 ================');
console.log(`JC  (P0 核心旅程覆盖率)     : ${jc.count}/${jc.total} (${jc.pct}%)`);
console.log(`BHC (跨模块真实边界覆盖率)  : ${bhc.count}/${bhc.total} (${bhc.pct}%)`);
console.log(`STC (异步状态机迁移覆盖率)  : ${stc.count}/${stc.total} (${stc.pct}%)`);
console.log(
  `MDR (Mock 退化率 · 越低越好): ${mockedBoundaries}/${mdrTotal} (${mdrPct}%) [guard=${guardPassed ? 'PASS' : 'FAIL'}]`,
);
console.log(`FRC (故障注入与恢复覆盖率)  : ${frc.count}/${frc.total} (${frc.pct}%)`);
if (evidence.totalDurationMs !== undefined) {
  console.log(`实跑总耗时                  : ${evidence.totalDurationMs}ms`);
}
console.log('=======================================================');

for (const [label, list] of [
  ['未覆盖旅程', scorecard.missing.journeys],
  ['未覆盖边界', scorecard.missing.boundaries],
  ['未覆盖状态迁移', scorecard.missing.stateTransitions],
  ['未覆盖故障模式', scorecard.missing.faults],
]) {
  if (list.length > 0) {
    console.log(`\n[${label}] (${list.length}):`);
    for (const item of list) console.log(`  - ${item}`);
  }
}

if (strict && (!guardPassed || mockedBoundaries > 0 || jc.pct < 100 || frc.pct < 100)) {
  console.error('\n[e2e-scorecard] --strict 门禁未达标！');
  process.exit(1);
}
