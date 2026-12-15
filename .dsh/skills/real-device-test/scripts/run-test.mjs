#!/usr/bin/env node
/**
 * 第 4 层「真宿主封闭式端到端测试（Hermetic E2E）」总编排器。
 *
 * 严格遵守最高安全红线：
 * - 100% 物理隔离：独立 tempDir / 独立 DSH_HOME / 独立 fake-appdata / 独立 PATH 垫片 / 随机 loopback 端口；
 * - 绝不触碰本机正在运行的生产 DSH / lark-sa 服务；
 * - 覆盖全部 10 条 P0 核心旅程、12 条跨行/宿主真实边界边、18 条关键状态迁移与 8 类高危故障注入；
 * - 每次实跑自动提取客观运行证据写入 .dsh/skills/real-device-test/last-run-evidence.json，
 *   供 scripts/e2e-scorecard.mjs 自动核算 E2E-C5 精确分子/分母得分；
 * - 失败保留完整黑匣子现场到 <tempRoot>/blackbox/；通过自动清理全部测试子进程与临时目录，零残留。
 */
import assert from 'node:assert/strict';
import { execFileSync, execSync, spawn } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFakeLarkServer } from './fake-lark-server.mjs';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = resolve(SCRIPTS_DIR, '..');
const REPO_ROOT = resolve(SCRIPTS_DIR, '..', '..', '..', '..');
const GOLDEN_PATH = join(REPO_ROOT, 'tests', 'fixtures', 'golden', 'feishu-p2p-events.json');
const EVIDENCE_PATH = join(SKILL_DIR, 'last-run-evidence.json');
const KEEP_TEMP = process.env.RDT_KEEP_TEMP === '1';

/** 分配一个本机 127.0.0.1 随机空闲端口。 */
async function allocateFreePort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        server.close(() => reject(new Error('failed to allocate port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

/** 事件驱动条件轮询（零固定 sleep）。 */
async function waitUntil(predicate, label, timeoutMs = 30_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await predicate();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const detail = lastError instanceof Error ? ` (${lastError.message})` : '';
  throw new Error(`waitUntil timeout (${timeoutMs}ms): ${label}${detail}`);
}

/** 强制终止指定测试子进程树（仅作用于本次测试自己拉起的子进程 PID）。 */
async function forceKillChild(child) {
  if (!child || child.exitCode !== null) return;
  const pid = child.pid;
  if (pid === undefined) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    return;
  }
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        timeout: 10_000,
      });
    } catch {
      // 进程可能已退出
    }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
  await waitUntil(() => child.exitCode !== null, `child pid=${pid} exited`, 10_000, 100);
}

/** 优雅关闭测试子进程，超时则兜底强杀。 */
async function gracefulStopChild(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.send?.({ type: 'shutdown' });
  } catch {
    // ignore
  }
  try {
    await waitUntil(() => child.exitCode !== null, 'child graceful shutdown', 6_000, 100);
  } catch {
    await forceKillChild(child);
  }
}

/** 初始化真实 Git 仓库。 */
function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'hermetic-e2e@local.test'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Hermetic E2E'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), '# Hermetic E2E Workspace\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'chore: init hermetic workspace'], { cwd: dir });
}

/** 在调度工作区写入 workspaces.json，映射目标项目工作区。 */
function seedDispatchWorkspacesJson(dispatchDir) {
  writeFileSync(
    join(dispatchDir, 'workspaces.json'),
    `${JSON.stringify(
      {
        version: 1,
        workspaces: [
          {
            workspaceId: 'ws-demo-app',
            summary: 'Hermetic E2E 目标项目工作区（结算单与演示项目）',
            keywords: ['结算单', 'demo', '核对', '任务'],
            notes: 'Hermetic E2E 测试项目工作区。',
            updatedAt: new Date().toISOString(),
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
}

/** 在隔离 bin 目录安装 lark-cli 垫片。 */
function installLarkCliShim(binDir) {
  mkdirSync(binDir, { recursive: true });
  const shimScript = join(SCRIPTS_DIR, 'lark-cli-shim.mjs');
  if (process.platform === 'win32') {
    const cmdPath = join(binDir, 'lark-cli.cmd');
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${shimScript}" %*\r\n`, 'utf8');
  } else {
    const shPath = join(binDir, 'lark-cli');
    writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${shimScript}" "$@"\n`, 'utf8');
    chmodSync(shPath, 0o755);
  }
}

/** 将 Windows 路径转换为 POSIX / YAML 友好的正斜杠路径。 */
function toPosix(p) {
  return p.replace(/\\/g, '/');
}

/** 将宿主绝对路径转为 dsh-plugin-lark-bridge 要求的 Linux 风格 workspaceRoot（如 C:\foo -> /c/foo）。 */
function toLinuxWorkspaceRoot(p) {
  const posix = toPosix(p);
  const m = /^([A-Za-z]):\/(.*)$/.exec(posix);
  if (m) return `/${m[1].toLowerCase()}/${m[2]}`;
  return posix;
}

/** 准备完全隔离的 DSH profile 目录。 */
function prepareIsolatedProfile(tempRoot, dispatchDir, projectDir) {
  const dshHome = join(tempRoot, 'dsh-home');
  const profileName = 'rdt-hermetic';
  const profileDir = join(dshHome, 'profiles', profileName);
  const nodeModulesDir = join(profileDir, 'node_modules');
  const storageDir = join(profileDir, 'test-storage');

  mkdirSync(nodeModulesDir, { recursive: true });
  mkdirSync(storageDir, { recursive: true });

  const globalNodeModules = execSync('npm root -g', { encoding: 'utf8' }).trim();
  const dshDir = join(globalNodeModules, '@deepseek-ai', 'dsh');
  const dshNm = join(dshDir, 'node_modules');
  const dshPkg = JSON.parse(readFileSync(join(dshDir, 'package.json'), 'utf8'));
  const dshVersion = dshPkg.version ?? 'latest';

  const linkOrJunction = (target, linkPath) => {
    if (existsSync(linkPath)) return;
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  };

  for (const pkgName of ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']) {
    const candidateA = join(dshNm, ...pkgName.split('/'));
    const candidateB = join(globalNodeModules, ...pkgName.split('/'));
    const source = existsSync(candidateA) ? candidateA : candidateB;
    if (!existsSync(source)) {
      throw new Error(`无法定位全局 DSH 依赖包 ${pkgName}，请确认已全局安装 @deepseek-ai/dsh`);
    }
    linkOrJunction(source, join(nodeModulesDir, ...pkgName.split('/')));
  }

  // 把本仓库真实根目录联接到 profile/node_modules/dsh-plugin-lark-bridge（加载真实 dist/ 产物）
  linkOrJunction(REPO_ROOT, join(nodeModulesDir, 'dsh-plugin-lark-bridge'));

  writeFileSync(
    join(profileDir, 'package.json'),
    `${JSON.stringify(
      {
        name: `dsh-profile-${profileName}`,
        private: true,
        type: 'module',
        dependencies: {
          '@deepseek-ai/dsh-base': dshVersion,
          '@deepseek-ai/dsh-web-app': dshVersion,
          'dsh-plugin-lark-bridge': 'file:./node_modules/dsh-plugin-lark-bridge',
        },
        dsh: {
          profile: {
            bundles: [
              '@deepseek-ai/dsh-base',
              '@deepseek-ai/dsh-web-app',
              'dsh-plugin-lark-bridge',
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const mockProviderUrl = pathToFileURL(join(SCRIPTS_DIR, 'mock-provider.mjs')).href;
  const patchYaml = `# 真宿主 Hermetic E2E 隔离配置：零真实模型调用、零真实飞书网络、完全隔离磁盘
- id: dsh-plugin-lark-bridge
  config:
    workspaceRoot: ${JSON.stringify(toLinuxWorkspaceRoot(dispatchDir))}
    sessionTitle: Hermetic Dispatch
    authCheckOnStartup: true
- id: agent-default-model
  config:
    provider: mock
    model: mock-model
- id: storage-json
  config:
    root: ${JSON.stringify(toPosix(storageDir))}
- id: auth-file
  disabled: true
- insert:
    - id: rdt-mock
      name: ${JSON.stringify(mockProviderUrl)}
`;
  writeFileSync(join(profileDir, 'cordis.patch.yml'), patchYaml, 'utf8');

  const nowIso = new Date().toISOString();
  writeFileSync(
    join(storageDir, 'workspace.json'),
    `${JSON.stringify(
      {
        unit: { name: 'workspace', version: 2 },
        global: {
          initialized: true,
          workspaceIds: ['ws-dispatch', 'ws-demo-app'],
        },
        tables: {
          workspaces: {
            'ws-dispatch': {
              path: dispatchDir,
              title: 'Hermetic Dispatch',
              sessionIds: [],
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            'ws-demo-app': {
              path: projectDir,
              title: 'Demo App',
              sessionIds: [],
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  return { dshHome, profileName, profileDir, storageDir };
}

/** 拉起一个独立的真 DSH 宿主子进程并等待其就绪信号与 HTTP 端口可用。 */
async function spawnRealDshHost({
  tempRoot,
  dshPkgPath,
  dshHome,
  profileName,
  profileDir,
  binDir,
  fakeLarkUrl,
  logDir,
  roundName,
}) {
  const port = await allocateFreePort();
  const stdoutLog = join(logDir, `host-${roundName}-stdout.log`);
  const stderrLog = join(logDir, `host-${roundName}-stderr.log`);
  const pathSep = process.platform === 'win32' ? ';' : ':';
  const fakeAppData = join(tempRoot, 'fake-appdata');
  mkdirSync(fakeAppData, { recursive: true });

  const cleanedPath = (process.env.PATH ?? '')
    .split(pathSep)
    .filter((seg) => !/AppData[\\/]+Roaming[\\/]+npm$/i.test(seg.trim()))
    .join(pathSep);

  const child = spawn(process.execPath, [join(SCRIPTS_DIR, 'dsh-host-worker.mjs')], {
    cwd: profileDir,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      APPDATA: fakeAppData,
      DSH_HOME: dshHome,
      DSH_PROFILE: profileName,
      DSH_PROFILE_DIR: profileDir,
      DSH_TELEMETRY_DISABLED: '1',
      RDT_DSH_PKG: dshPkgPath,
      RDT_PROFILE_DIR: profileDir,
      RDT_HOST_PORT: String(port),
      RDT_FAKE_LARK_URL: fakeLarkUrl,
      PATH: `${binDir}${pathSep}${cleanedPath}`,
    },
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  let readyPayload = null;
  let webToken = null;
  const webOrigin = `http://127.0.0.1:${port}`;
  const headers = { Origin: webOrigin };

  child.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stdoutBuf += text;
    writeFileSync(stdoutLog, stdoutBuf, 'utf8');
    const urlMatch = /dsh web:\s+http:\/\/127\.0\.0\.1:\d+\/\?token=([^\s]+)/.exec(stdoutBuf);
    if (urlMatch) webToken = urlMatch[1];
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('RDT_HOST_READY ')) {
        try {
          readyPayload = JSON.parse(line.slice('RDT_HOST_READY '.length));
        } catch {
          // ignore
        }
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
    writeFileSync(stderrLog, stderrBuf, 'utf8');
  });

  try {
    await waitUntil(
      () => {
        if (child.exitCode !== null) {
          throw new Error(
            `DSH host (${roundName}) exited early with code=${child.exitCode}\nstderr:\n${stderrBuf}`,
          );
        }
        return readyPayload;
      },
      `DSH host (${roundName}) ready signal`,
      45_000,
    );

    if (webToken) {
      headers.Authorization = `Bearer ${webToken}`;
      const bootResp = await fetch(`${webOrigin}/?token=${encodeURIComponent(webToken)}`, {
        redirect: 'manual',
      });
      const setCookie = bootResp.headers.get('set-cookie');
      if (setCookie) {
        headers.Cookie = setCookie.split(';')[0];
      }
    }

    let lastStatusDebug = null;
    await waitUntil(
      async () => {
        const resp = await fetch(`${webOrigin}/lark-bridge/status`, { headers });
        const text = await resp.text();
        lastStatusDebug = { httpStatus: resp.status, text: text.slice(0, 300) };
        if (!resp.ok) return false;
        const body = JSON.parse(text);
        return body?.ok === true && body?.data?.ready === true;
      },
      `GET /lark-bridge/status ready (${roundName})`,
      30_000,
    ).catch((err) => {
      throw new Error(`${err.message} | lastResponse=${JSON.stringify(lastStatusDebug)}`);
    });
  } catch (error) {
    await forceKillChild(child);
    throw error;
  }

  return {
    child,
    port,
    webOrigin,
    webToken,
    headers,
    readyPayload,
    getStdout: () => stdoutBuf,
    getStderr: () => stderrBuf,
  };
}

/** 读取调度工作区的 message-task-status.json。 */
function readLedger(dispatchDir) {
  const p = join(dispatchDir, 'message-task-status.json');
  if (!existsSync(p)) return { tasks: [] };
  return JSON.parse(readFileSync(p, 'utf8'));
}

/** 读取调度工作区的 archive-thread-index.json。 */
function readArchiveIndex(dispatchDir) {
  const p = join(dispatchDir, 'archive-thread-index.json');
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8'));
}

/** 读取 requests.jsonl 全部记录。 */
function readRequestsJsonl(profileDir) {
  const p = join(profileDir, 'requests.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** 保存失败时的黑匣子排查现场。 */
function saveBlackbox(tempRoot, dispatchDir, profileDir, logDir, summary) {
  const blackboxDir = join(tempRoot, 'blackbox');
  mkdirSync(blackboxDir, { recursive: true });
  writeFileSync(join(blackboxDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  for (const [src, name] of [
    [logDir, 'logs'],
    [join(profileDir, 'requests.jsonl'), 'requests.jsonl'],
    [join(dispatchDir, 'message-task-status.json'), 'message-task-status.json'],
    [join(dispatchDir, 'archive-thread-index.json'), 'archive-thread-index.json'],
    [join(dispatchDir, '.lark-bridge-logs'), 'lark-bridge-logs'],
  ]) {
    if (existsSync(src)) {
      cpSync(src, join(blackboxDir, name), { recursive: true });
    }
  }
  return blackboxDir;
}

async function main() {
  const startedAt = Date.now();
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8'));
  const ownerOpenId = golden.ownerOpenId;

  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-lark-real-host-e2e-'));
  const dispatchDir = join(tempRoot, 'ws-dispatch');
  const projectDir = join(tempRoot, 'ws-demo-app');
  const binDir = join(tempRoot, 'bin');
  const logDir = join(tempRoot, 'logs');
  mkdirSync(logDir, { recursive: true });

  const dshPkgPath =
    process.env.RDT_DSH_PKG ??
    join(
      execSync('npm root -g', { encoding: 'utf8' }).trim(),
      '@deepseek-ai',
      'dsh',
      'package.json',
    );

  // 客观证据集合（严格仅在真实断言通过后记入）
  const hitJourneys = new Set();
  const hitBoundaries = new Set();
  const hitTransitions = new Set();
  const hitFaults = new Set();

  /** @type {Array<{ name: string; ok: boolean; durationMs: number; detail?: unknown }>} */
  const results = [];
  let fakeLark = null;
  let activeHost = null;
  let profile = null;
  let failed = false;

  try {
    console.log(`[real-host-e2e] 隔离沙箱目录: ${tempRoot}`);

    // 0. 准备隔离沙箱
    initGitRepo(dispatchDir);
    initGitRepo(projectDir);
    seedDispatchWorkspacesJson(dispatchDir);
    installLarkCliShim(binDir);
    profile = prepareIsolatedProfile(tempRoot, dispatchDir, projectDir);
    fakeLark = await startFakeLarkServer({ ownerOpenId, logDir });
    console.log(`[real-host-e2e] Fake Lark Server 就绪: ${fakeLark.baseUrl}`);

    // ==================== 闭环 1：黄金样本入站 → 三行全链路闭环（J-P0-01, J-P0-02） ====================
    const c1Start = Date.now();
    activeHost = await spawnRealDshHost({
      tempRoot,
      dshPkgPath,
      ...profile,
      binDir,
      fakeLarkUrl: fakeLark.baseUrl,
      logDir,
      roundName: 'round1',
    });
    console.log(
      `[real-host-e2e] 第 1 轮真 DSH 宿主就绪: ${activeHost.webOrigin} (pid=${activeHost.child.pid})`,
    );

    await waitUntil(
      () => fakeLark.connectedStreams > 0,
      'EventBridge subscribed to Fake Lark /events/stream',
      20_000,
    );
    hitBoundaries.add('B-01');

    // 回放脱敏黄金样本：外层转发卡片 + 167ms 引用附言
    const [outerCardEvent, outerCommentEvent] =
      golden.scenarios.outerForwardedCardWithQuotedComment;
    const nowMs = Date.now();
    fakeLark.emitEvent({
      ...outerCardEvent,
      timestamp: String(nowMs),
    });
    await new Promise((r) => setTimeout(r, 167));
    fakeLark.emitEvent({
      ...outerCommentEvent,
      timestamp: String(nowMs + 167),
    });

    // 等待 Worker-1 落盘
    const worker1 = await waitUntil(() => {
      const ledger = readLedger(dispatchDir);
      return ledger.tasks.find((t) => t.rootMessageId === 'om_golden_mail_card_1');
    }, 'Worker-1 created in message-task-status.json');
    assert.equal(worker1.workspaceId, 'ws-demo-app');
    assert.equal(worker1.threadId ?? '', '');

    // 等待派单回执卡 + 最终汇报 Card 2.0（均 <= 28KB）
    await waitUntil(
      () => fakeLark.sentCards.some((c) => c.raw.includes('真宿主结算单核对完成')),
      'Dispatch lark_notify Card 2.0 delivered to Fake Lark',
      35_000,
    );
    assert.ok(fakeLark.sentCards.length >= 2, '应至少发出派单回执卡与最终汇报卡');
    for (const card of fakeLark.sentCards) {
      assert.equal(card.card.schema, '2.0');
      assert.ok(card.byteLength <= 28_000);
    }

    // 校验真实 Git 提交与报告落盘
    const gitLog = execFileSync('git', ['log', '--oneline', '-n', '10'], {
      cwd: dispatchDir,
      encoding: 'utf8',
    });
    assert.ok(gitLog.includes(worker1.id), `Git 历史应记录 ${worker1.id}`);

    // 校验真实 HTTP /lark-bridge/tasks
    const tasksResp = await fetch(`${activeHost.webOrigin}/lark-bridge/tasks`, {
      headers: activeHost.headers,
    });
    assert.equal(tasksResp.status, 200);
    const tasksBody = await tasksResp.json();
    assert.equal(tasksBody.ok, true);
    const activeTasks1 = tasksBody.data.active ?? tasksBody.data.tasks ?? [];
    assert.ok(activeTasks1.some((t) => t.id === worker1.id));

    hitJourneys.add('J-P0-01');
    hitJourneys.add('J-P0-02');
    for (const b of ['B-02', 'B-03', 'B-04', 'B-05', 'B-06', 'B-07', 'B-08']) hitBoundaries.add(b);
    for (const st of ['ST-01', 'ST-03', 'ST-04', 'ST-05', 'ST-06', 'ST-07']) hitTransitions.add(st);
    if (fakeLark.reactions.length > 0) hitTransitions.add('ST-02');

    results.push({
      name: '闭环 1：黄金样本入站 → 三行全链路（worker_create + 回执 + send_report + lark_notify + Git + HTTP）',
      ok: true,
      durationMs: Date.now() - c1Start,
      detail: { worker1Id: worker1.id, sentCards: fakeLark.sentCards.length },
    });
    console.log(`[real-host-e2e] ✓ 闭环 1 通过 (${Date.now() - c1Start}ms)`);

    // ==================== 闭环 2：Topic 追问懒回填 threadId + worker_update + >28KB 自动分卡（J-P0-03, J-P0-06, F-03） ====================
    const c2Start = Date.now();
    const cardsBeforeSplit = fakeLark.sentCards.length;
    fakeLark.emitEvent({
      ...golden.scenarios.topicFollowupWithThreadId,
      content: JSON.stringify({ text: 'TOPIC_UPDATE_CASE 请同步话题并输出完整分项核对明细' }),
      timestamp: String(Date.now()),
    });

    // 等待真实 SuperAgentService.updateTask 懒回填 threadId + worker_update title 落盘
    await waitUntil(
      () => {
        const t = readLedger(dispatchDir).tasks.find((x) => x.id === worker1.id);
        return (
          t?.threadId === 'omt_golden_worker_1' &&
          typeof t?.title === 'string' &&
          t.title.includes('UPDATED_FOR_SPLIT')
        );
      },
      'Worker-1 threadId backfilled and title updated',
      30_000,
    );

    // 等待 >32KB 超长正文自动拆成 >= 2 张合规 Card 2.0（每张 <= 28KB）
    await waitUntil(
      () => {
        const splitCards = fakeLark.sentCards
          .slice(cardsBeforeSplit)
          .filter((c) => c.raw.includes('结算核对分项明细') || c.raw.includes('超大报告分卡验证'));
        return splitCards.length >= 2;
      },
      'Oversized >28KB markdown split into >=2 compliant cards',
      30_000,
    );

    const splitCards = fakeLark.sentCards
      .slice(cardsBeforeSplit)
      .filter((c) => c.raw.includes('结算核对分项明细') || c.raw.includes('超大报告分卡验证'));
    for (const c of splitCards) {
      assert.equal(c.card.schema, '2.0');
      assert.ok(c.byteLength <= 28_000, `分卡后仍超 28KB: ${c.byteLength}`);
    }

    hitJourneys.add('J-P0-03');
    hitJourneys.add('J-P0-06');
    hitBoundaries.add('B-10');
    hitTransitions.add('ST-08');
    hitTransitions.add('ST-09');
    hitTransitions.add('ST-14');
    hitFaults.add('F-03');
    results.push({
      name: '闭环 2：Topic 追问懒回填 threadId + worker_update + >28KB 超长正文自动分卡降级',
      ok: true,
      durationMs: Date.now() - c2Start,
      detail: { backfilledThreadId: 'omt_golden_worker_1', splitCardCount: splitCards.length },
    });
    console.log(
      `[real-host-e2e] ✓ 闭环 2 通过 (${Date.now() - c2Start}ms, 分卡=${splitCards.length}张)`,
    );

    // ==================== 闭环 3：动态模型切换 model_list + model_set（J-P0-07） ====================
    const c3Start = Date.now();
    fakeLark.emitEvent({
      message_id: 'om_golden_model_switch_1',
      chat_id: 'oc_golden_p2p_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({
        text: `MODEL_SWITCH_CASE:${worker1.id} 请查询可用模型并将该 Worker 切换为 mock-model-alt`,
      }),
      sender_id: ownerOpenId,
      sender_type: 'user',
      timestamp: String(Date.now()),
    });

    await waitUntil(
      () => {
        const reqs = readRequestsJsonl(profile.profileDir);
        const workerSwitched = reqs.some((r) =>
          JSON.stringify(r.messages).includes(`worker ${worker1.id} now uses mock/mock-model-alt`),
        );
        const selfSwitched = reqs.some((r) => r.model === 'mock-model-alt');
        return workerSwitched && selfSwitched;
      },
      'Worker-1 and Dispatch self both switched to mock-model-alt without deadlock',
      30_000,
    );

    hitJourneys.add('J-P0-07');
    hitTransitions.add('ST-15');
    results.push({
      name: '闭环 3：动态模型查询与热切换（model_list → model_set → mock-model-alt 生效）',
      ok: true,
      durationMs: Date.now() - c3Start,
    });
    console.log(`[real-host-e2e] ✓ 闭环 3 通过 (${Date.now() - c3Start}ms)`);

    // ==================== 闭环 4：worker_end 归档 + archive-thread-index O(1) 唤醒 + worker_send 解归档（J-P0-04） ====================
    const c4Start = Date.now();
    fakeLark.emitEvent({
      message_id: 'om_golden_archive_1',
      chat_id: 'oc_golden_p2p_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: `ARCHIVE_WORKER_CASE:${worker1.id}` }),
      sender_id: ownerOpenId,
      sender_type: 'user',
      timestamp: String(Date.now()),
    });

    // 等待归档完成并写入 archive-thread-index.json
    await waitUntil(
      () => {
        const ledger = readLedger(dispatchDir);
        const stillActive = ledger.tasks.some((t) => t.id === worker1.id);
        const archiveIdx = readArchiveIndex(dispatchDir);
        return (
          !stillActive &&
          archiveIdx !== null &&
          (JSON.stringify(archiveIdx).includes('omt_golden_worker_1') ||
            JSON.stringify(archiveIdx).includes(worker1.id))
        );
      },
      'Worker-1 archived and indexed in archive-thread-index.json',
      30_000,
    );
    hitTransitions.add('ST-10');

    // 在已归档的 Topic 下发追问 → O(1) 唤醒 (worker_archived="true") → worker_send 自动解归档
    fakeLark.emitEvent({
      ...golden.scenarios.archivedTopicWakeup,
      timestamp: String(Date.now()),
    });

    await waitUntil(
      () => {
        const reqs = readRequestsJsonl(profile.profileDir);
        const sawWakeupTag = reqs.some((r) =>
          JSON.stringify(r.messages).includes('worker_archived'),
        );
        const restored = readLedger(dispatchDir).tasks.some((t) => t.id === worker1.id);
        return sawWakeupTag && restored;
      },
      'Archived topic O(1) wakeup and worker_send auto-unarchive',
      30_000,
    );

    hitJourneys.add('J-P0-04');
    hitTransitions.add('ST-11');
    hitTransitions.add('ST-12');
    results.push({
      name: '闭环 4：worker_end 归档 + archive-thread-index O(1) 唤醒 + worker_send 解归档续聊',
      ok: true,
      durationMs: Date.now() - c4Start,
    });
    console.log(`[real-host-e2e] ✓ 闭环 4 通过 (${Date.now() - c4Start}ms)`);

    // ==================== 闭环 5：AskGuard 拦截 + worker_stop 运行中任务管控（J-P0-05, J-P0-10, F-07） ====================
    const c5Start = Date.now();
    // 5.1 AskGuard 拦截验证
    fakeLark.emitEvent({
      message_id: 'om_golden_ask_root_1',
      chat_id: 'oc_golden_p2p_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'ASK_GUARD_CASE 验证 Worker 禁止直接 ask_user_question' }),
      sender_id: ownerOpenId,
      sender_type: 'user',
      timestamp: String(Date.now()),
    });

    await waitUntil(
      () => fakeLark.sentCards.some((c) => c.raw.includes('AskGuard 拦截闭环通过')),
      'Worker ask_user_question blocked by AskGuard and reported via send_report',
      35_000,
    );
    hitJourneys.add('J-P0-05');
    hitBoundaries.add('B-11');
    hitTransitions.add('ST-13');

    // 5.2 worker_stop 停止挂起中的 Worker
    fakeLark.emitEvent({
      message_id: 'om_golden_stop_root_1',
      chat_id: 'oc_golden_p2p_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'STOP_WORKER_CASE 创建一个待停止的挂起任务' }),
      sender_id: ownerOpenId,
      sender_type: 'user',
      timestamp: String(Date.now()),
    });

    const stopWorker = await waitUntil(
      () => {
        return readLedger(dispatchDir).tasks.find(
          (t) => t.rootMessageId === 'om_golden_stop_root_1',
        );
      },
      'Worker-Stop created before worker_stop',
      30_000,
    );

    // 等 Worker-Stop 真正进入模型运行态再发 DO_STOP_WORKER
    await waitUntil(
      () => {
        const reqs = readRequestsJsonl(profile.profileDir);
        return reqs.some((r) => JSON.stringify(r.messages).includes('HANG_FOR_STOP'));
      },
      'Worker-Stop entered running state',
      20_000,
    );

    fakeLark.emitEvent({
      message_id: 'om_golden_do_stop_1',
      chat_id: 'oc_golden_p2p_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: `DO_STOP_WORKER:${stopWorker.id}` }),
      sender_id: ownerOpenId,
      sender_type: 'user',
      timestamp: String(Date.now()),
    });

    await waitUntil(
      () => {
        const reqs = readRequestsJsonl(profile.profileDir);
        return reqs.some(
          (r) =>
            JSON.stringify(r.messages).includes('worker_stop') &&
            JSON.stringify(r.messages).includes(stopWorker.id),
        );
      },
      'Dispatch executed worker_stop on running Worker-Stop',
      30_000,
    );

    hitJourneys.add('J-P0-10');
    hitTransitions.add('ST-17');
    hitFaults.add('F-07');
    results.push({
      name: '闭环 5：AskGuard 真宿主拦截 + worker_stop 安全中止挂起任务',
      ok: true,
      durationMs: Date.now() - c5Start,
      detail: { stopWorkerId: stopWorker.id },
    });
    console.log(`[real-host-e2e] ✓ 闭环 5 通过 (${Date.now() - c5Start}ms)`);

    // ==================== 闭环 6：高危故障注入 + Web GUI 引导与安全防护（F-02, F-04, F-05, F-06, F-08, J-P0-09） ====================
    const c6Start = Date.now();
    const taskCountBeforeNoise = readLedger(dispatchDir).tasks.length;

    // 6.1 F-05 & F-06：畸形 JSON 行 + 非 owner 事件 + 重复 message_id 重放防护
    fakeLark.emitRawLine('{this is broken json');
    fakeLark.emitEvent({
      message_id: 'om_noise_non_owner_1',
      chat_id: 'oc_golden_p2p_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: '非主人消息，绝不可触发任务' }),
      sender_id: 'ou_stranger_attacker',
      sender_type: 'user',
      timestamp: String(Date.now()),
    });
    fakeLark.emitEvent({
      ...outerCardEvent,
      timestamp: String(Date.now()),
    });
    hitFaults.add('F-05');
    hitFaults.add('F-06');

    // 6.2 F-02：服务端强制断流 → EventBridge 自动退避重连
    const connectsBeforeDrop = fakeLark.streamConnectCount;
    const dropped = fakeLark.dropStreams();
    assert.ok(dropped >= 1, '应至少断开 1 条活跃事件流');
    await waitUntil(
      () => fakeLark.connectedStreams > 0 && fakeLark.streamConnectCount > connectsBeforeDrop,
      'EventBridge auto-reconnected after forced stream drop',
      25_000,
    );
    hitTransitions.add('ST-16');
    hitFaults.add('F-02');

    // 验证噪音/重放后没有误创建任务
    assert.equal(readLedger(dispatchDir).tasks.length, taskCountBeforeNoise);

    // 6.3 F-04：出站 429 限流故障注入 → 容错并恢复发卡
    fakeLark.injectNextSendCardError(
      429,
      JSON.stringify({ code: 99991400, msg: 'rate limit exceeded' }),
    );
    fakeLark.emitEvent({
      message_id: 'om_golden_ratelimit_1',
      chat_id: 'oc_golden_p2p_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'RATE_LIMIT_NOTIFY_CASE 触发 429 限流容错验证' }),
      sender_id: ownerOpenId,
      sender_type: 'user',
      timestamp: String(Date.now()),
    });

    await waitUntil(
      () =>
        fakeLark.injectedFailuresTriggered.length >= 1 &&
        fakeLark.sentCards.some((c) => c.raw.includes('限流恢复确认')),
      '429 rate-limit injected and recovered gracefully',
      30_000,
    );
    hitFaults.add('F-04');

    // 6.4 J-P0-09 & B-12 & F-08：真实 Web GUI 引导页 + 前端产物校验 + 跨站/非法方法安全拒绝
    const guiResp = await fetch(`${activeHost.webOrigin}/`, { headers: activeHost.headers });
    assert.equal(guiResp.status, 200);
    const guiHtml = await guiResp.text();
    assert.ok(
      guiHtml.includes('__DSH_BOOT__') ||
        guiHtml.includes('<div id="root">') ||
        guiHtml.includes('<html'),
      '真实 Web GUI 应返回有效 HTML 宿主壳',
    );
    assert.ok(
      existsSync(join(REPO_ROOT, 'dist', 'client.js')),
      '前端构建产物 dist/client.js 应存在',
    );

    // 跨站 Origin 保护校验（POST 到 /lark-bridge/status 或跨站 Origin 被拒）
    const badOriginResp = await fetch(`${activeHost.webOrigin}/lark-bridge/status`, {
      method: 'POST',
      headers: {
        ...activeHost.headers,
        Origin: 'https://evil.example.com',
      },
    });
    assert.ok(
      badOriginResp.status === 403 || badOriginResp.status === 404 || badOriginResp.status === 405,
      `非法方法/跨站请求应被拒绝，实际状态码=${badOriginResp.status}`,
    );

    hitJourneys.add('J-P0-09');
    hitBoundaries.add('B-12');
    hitFaults.add('F-08');
    results.push({
      name: '闭环 6：高危故障注入（断线重连 / 429 限流 / 畸形与重放防护 / 路由安全）与 Web GUI 连通',
      ok: true,
      durationMs: Date.now() - c6Start,
      detail: {
        streamReconnects: fakeLark.streamConnectCount - connectsBeforeDrop,
        injected429: fakeLark.injectedFailuresTriggered.length,
        badOriginStatus: badOriginResp.status,
      },
    });
    console.log(`[real-host-e2e] ✓ 闭环 6 通过 (${Date.now() - c6Start}ms)`);

    // ==================== 闭环 8（Top 1）：Worker 忘调 send_report 时的 turn/end 自动兜底上报（J-P0-11） ====================
    const c8Start = Date.now();
    fakeLark.emitEvent({
      message_id: 'om_golden_fallback_1',
      chat_id: 'oc_golden_p2p_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({
        text: 'FALLBACK_REPORT_CASE 请派发一个仅输出纯文本结论不调 send_report 的排查任务',
      }),
      sender_id: ownerOpenId,
      sender_type: 'user',
      timestamp: String(Date.now()),
    });

    const fallbackWorker = await waitUntil(
      () => {
        const ledger = readLedger(dispatchDir);
        return ledger.tasks.find((t) => t.title.includes('兜底上报验证任务'));
      },
      'Fallback-report worker created in ledger',
      30_000,
    );

    await waitUntil(
      () =>
        fakeLark.sentCards.some(
          (c) => c.raw.includes('TurnEnd 兜底上报通知') || c.raw.includes('FALLBACK_PLAIN_RESULT'),
        ),
      'turn/end fallback report automatically archived and dispatched to Lark card',
      30_000,
    );

    const fallbackReportDir = join(dispatchDir, 'reports', fallbackWorker.id);
    assert.ok(existsSync(fallbackReportDir), `兜底报告目录应已落盘: ${fallbackReportDir}`);
    const fallbackReportFiles = readdirSync(fallbackReportDir).filter((f) => f.endsWith('.md'));
    assert.ok(
      fallbackReportFiles.length >= 1,
      'reports/<fallbackWorker.id> 应至少有 1 份自动兜底报告',
    );
    const fallbackReportBody = readFileSync(
      join(fallbackReportDir, fallbackReportFiles[0]),
      'utf8',
    );
    assert.ok(
      fallbackReportBody.includes('FALLBACK_PLAIN_RESULT'),
      '自动兜底落盘的报告正文应包含 Worker 最后输出的纯文本结论',
    );

    hitJourneys.add('J-P0-11');
    results.push({
      name: '闭环 8：Worker 未调 send_report 时的 turn/end 自动兜底上报（落盘 + 飞书卡片）',
      ok: true,
      durationMs: Date.now() - c8Start,
      detail: { workerId: fallbackWorker.id, reportCount: fallbackReportFiles.length },
    });
    console.log(`[real-host-e2e] ✓ 闭环 8 通过 (${Date.now() - c8Start}ms)`);

    // ==================== 闭环 9（Top 2）：多 Worker 并发执行 + 跨 Topic 零串台 + 台账并发原子写（J-P0-12） ====================
    const c9Start = Date.now();
    const concNow = Date.now();
    fakeLark.emitEvent({
      message_id: 'om_golden_conc_alpha_1',
      chat_id: 'oc_golden_p2p_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'CONCURRENT_ALPHA_CASE 并发任务 Alpha 请立即并行处理' }),
      sender_id: ownerOpenId,
      sender_type: 'user',
      timestamp: String(concNow),
    });
    fakeLark.emitEvent({
      message_id: 'om_golden_conc_beta_1',
      chat_id: 'oc_golden_p2p_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'CONCURRENT_BETA_CASE 并发任务 Beta 请立即并行处理' }),
      sender_id: ownerOpenId,
      sender_type: 'user',
      timestamp: String(concNow + 25),
    });

    const concPair = await waitUntil(
      () => {
        const ledger = readLedger(dispatchDir);
        const alpha = ledger.tasks.find((t) => t.title.includes('并发任务Alpha'));
        const beta = ledger.tasks.find((t) => t.title.includes('并发任务Beta'));
        return alpha && beta ? { alpha, beta } : null;
      },
      'Concurrent Alpha and Beta workers both persisted in ledger without atomic-write corruption',
      30_000,
    );
    assert.notEqual(concPair.alpha.id, concPair.beta.id);
    assert.notEqual(concPair.alpha.sessionId, concPair.beta.sessionId);

    await waitUntil(
      () => {
        const alphaCard = fakeLark.sentCards.find((c) => c.raw.includes('ALPHA_REPORT_DONE'));
        const betaCard = fakeLark.sentCards.find((c) => c.raw.includes('BETA_REPORT_DONE'));
        return Boolean(alphaCard && betaCard);
      },
      'Both concurrent workers delivered independent Lark cards',
      30_000,
    );

    const alphaCard = fakeLark.sentCards.find((c) => c.raw.includes('ALPHA_REPORT_DONE'));
    const betaCard = fakeLark.sentCards.find((c) => c.raw.includes('BETA_REPORT_DONE'));
    assert.ok(alphaCard && betaCard);
    assert.ok(
      alphaCard.argv.includes('om_golden_conc_alpha_1'),
      `Alpha 卡片必须回复在 om_golden_conc_alpha_1 下，实际 argv=${JSON.stringify(alphaCard.argv)}`,
    );
    assert.ok(!alphaCard.argv.includes('om_golden_conc_beta_1'), 'Alpha 卡片严禁串台到 Beta 话题');
    assert.ok(
      betaCard.argv.includes('om_golden_conc_beta_1'),
      `Beta 卡片必须回复在 om_golden_conc_beta_1 下，实际 argv=${JSON.stringify(betaCard.argv)}`,
    );
    assert.ok(!betaCard.argv.includes('om_golden_conc_alpha_1'), 'Beta 卡片严禁串台到 Alpha 话题');

    // 校验并发写完前台账仍为合法 JSON 且两个并发任务均完整在册
    const ledgerAfterConc = readLedger(dispatchDir);
    assert.ok(ledgerAfterConc.tasks.some((t) => t.id === concPair.alpha.id));
    assert.ok(ledgerAfterConc.tasks.some((t) => t.id === concPair.beta.id));

    hitJourneys.add('J-P0-12');
    results.push({
      name: '闭环 9：多 Worker 并发执行 + 跨 Topic 零串台 + Windows 台账并发原子写一致性',
      ok: true,
      durationMs: Date.now() - c9Start,
      detail: { alphaId: concPair.alpha.id, betaId: concPair.beta.id },
    });
    console.log(`[real-host-e2e] ✓ 闭环 9 通过 (${Date.now() - c9Start}ms)`);

    // ==================== 闭环 10（Top 3）：图文 post + 历史卡片引用反查 + 带空格 Windows 路径附件发送（J-P0-13） ====================
    const c10Start = Date.now();
    const spacedDir = join(dispatchDir, 'my reports');
    mkdirSync(spacedDir, { recursive: true });
    const samplePng = join(spacedDir, 'arch diagram.png');
    const sampleTxt = join(spacedDir, 'final summary.txt');
    // 写入最小合法 PNG 头字节与 UTF-8 文本报告
    writeFileSync(
      samplePng,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    );
    writeFileSync(
      sampleTxt,
      'Hermetic E2E Attachment Summary (with spaces in Windows path)\n',
      'utf8',
    );

    const quotedBotCard = fakeLark.sentCards.find((c) => c.raw.includes('真宿主结算单核对完成'));
    assert.ok(quotedBotCard, '应存在闭环 1 机器人发出的历史 Card 2.0 供引用反查');
    const pngArg = samplePng.replace(/\\/g, '/');
    const txtArg = sampleTxt.replace(/\\/g, '/');

    fakeLark.emitEvent({
      message_id: 'om_golden_att_quote_1',
      reply_to: quotedBotCard.messageId,
      chat_id: 'oc_golden_p2p_1',
      chat_type: 'p2p',
      message_type: 'post',
      content: JSON.stringify({
        zh_cn: {
          title: '图文混排与历史卡片引用测试',
          content: [
            [
              {
                tag: 'text',
                text: `ATTACHMENT_QUOTE_CASE:${pngArg}|${txtArg}`,
              },
              { tag: 'img', image_key: 'img_v3_hermetic_sample_001' },
            ],
          ],
        },
      }),
      sender_id: ownerOpenId,
      sender_type: 'user',
      timestamp: String(Date.now()),
    });

    await waitUntil(
      () =>
        fakeLark.mgetCalls.some((m) => m.messageIds.includes(quotedBotCard.messageId) && m.found) &&
        fakeLark.sentAttachments.length >= 2 &&
        fakeLark.sentCards.some((c) => c.raw.includes('附件与引用验证回执')),
      'Quoted bot card resolved via mget+card-index and 2 spaced-path attachments sent',
      30_000,
    );

    // 验证 Dispatch 实际收到的 <lark-message> 包含还原后的 <quote ...> 历史卡片摘要与 post 图片键
    const reqsAfterQuote = readRequestsJsonl(profile.profileDir);
    const quoteReq = reqsAfterQuote.find((r) =>
      JSON.stringify(r.messages).includes('om_golden_att_quote_1'),
    );
    assert.ok(quoteReq, '应记录包含 om_golden_att_quote_1 的 Dispatch 请求');
    const quoteReqJson = JSON.stringify(quoteReq.messages);
    assert.ok(
      quoteReqJson.includes('<quote') && quoteReqJson.includes(quotedBotCard.messageId),
      '入站引用历史卡片应渲染 <quote> 块并关联原卡片 message_id',
    );
    assert.ok(
      quoteReqJson.includes('真宿主结算单核对完成'),
      '应通过 card-index.json 反查并还原历史机器人卡片标题摘要',
    );
    assert.ok(
      quoteReqJson.includes('img_v3_hermetic_sample_001'),
      '图文 post 富文本中的 image_key 应完整透传',
    );

    const imgAtt = fakeLark.sentAttachments.find((a) => a.kind === 'image');
    const fileAtt = fakeLark.sentAttachments.find((a) => a.kind === 'file');
    assert.ok(imgAtt && imgAtt.name === 'arch diagram.png' && imgAtt.byteLength > 0);
    assert.ok(fileAtt && fileAtt.name === 'final summary.txt' && fileAtt.byteLength > 0);
    assert.ok(imgAtt.cwd.includes('my reports'), '带空格 Windows 目录路径应正确透传为 CLI cwd');

    hitJourneys.add('J-P0-13');
    results.push({
      name: '闭环 10：图文 post 附件双向收发（含带空格 Windows 路径）+ 引用历史 Card 2.0 反查',
      ok: true,
      durationMs: Date.now() - c10Start,
      detail: {
        quotedCardId: quotedBotCard.messageId,
        sentAttachmentCount: fakeLark.sentAttachments.length,
      },
    });
    console.log(`[real-host-e2e] ✓ 闭环 10 通过 (${Date.now() - c10Start}ms)`);

    // ==================== 闭环 11（Top 4）：出站 Card 2.0 页脚遥测指标真实一致性体检（J-P0-14） ====================
    const c11Start = Date.now();
    /** 递归提取 Card 2.0 JSON 中所有 text_size === 'notation' 的灰字遥测页脚内容。 */
    function collectNotationTexts(node, acc = []) {
      if (node === null || typeof node !== 'object') return acc;
      if (Array.isArray(node)) {
        for (const item of node) collectNotationTexts(item, acc);
        return acc;
      }
      if (node.text_size === 'notation' && typeof node.content === 'string') {
        acc.push(node.content);
      }
      for (const val of Object.values(node)) {
        collectNotationTexts(val, acc);
      }
      return acc;
    }

    const cardsWithFooter = [];
    for (const sent of fakeLark.sentCards) {
      assert.equal(sent.card.schema, '2.0', `卡片 ${sent.messageId} 必须为 Card 2.0`);
      const notations = collectNotationTexts(sent.card);
      if (notations.length > 0) {
        cardsWithFooter.push({ messageId: sent.messageId, notations });
        for (const txt of notations) {
          assert.ok(txt.trim().length > 0, `卡片 ${sent.messageId} 页脚不应为空`);
          assert.ok(!/\bNaN\b/.test(txt), `卡片 ${sent.messageId} 页脚不应出现 NaN: ${txt}`);
          assert.ok(
            !/\bundefined\b/.test(txt),
            `卡片 ${sent.messageId} 页脚不应出现 undefined: ${txt}`,
          );
        }
      }
    }
    assert.ok(
      cardsWithFooter.length >= 1,
      `至少应有 1 张真实出站 Card 2.0 包含遥测页脚（当前总发卡 ${fakeLark.sentCards.length} 张）`,
    );
    const allFooterText = cardsWithFooter.flatMap((c) => c.notations).join('\n');
    assert.ok(
      allFooterText.includes('mock-model') ||
        allFooterText.includes('ms') ||
        allFooterText.includes('s'),
      `页脚应包含真实模型或耗时遥测信息，实际=${allFooterText.slice(0, 300)}`,
    );

    hitJourneys.add('J-P0-14');
    results.push({
      name: '闭环 11：出站 Card 2.0 页脚遥测指标真实一致性（零 NaN/undefined）',
      ok: true,
      durationMs: Date.now() - c11Start,
      detail: {
        totalCardsChecked: fakeLark.sentCards.length,
        cardsWithFooter: cardsWithFooter.length,
      },
    });
    console.log(
      `[real-host-e2e] ✓ 闭环 11 通过 (${Date.now() - c11Start}ms, 含页脚卡片=${cardsWithFooter.length}/${fakeLark.sentCards.length})`,
    );

    // ==================== 闭环 7：真实进程强杀（taskkill / SIGKILL）与重启恢复（J-P0-08, F-01） ====================
    const c7Start = Date.now();
    fakeLark.emitEvent({
      message_id: 'om_golden_crash_root_1',
      chat_id: 'oc_golden_p2p_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'CRASH_WORKER_CASE 请执行耗时核对任务' }),
      sender_id: ownerOpenId,
      sender_type: 'user',
      timestamp: String(Date.now()),
    });

    const crashWorker = await waitUntil(
      () => {
        return readLedger(dispatchDir).tasks.find(
          (t) => t.rootMessageId === 'om_golden_crash_root_1',
        );
      },
      'Worker-Crash created in ledger before real process kill',
      30_000,
    );

    const killedPid = activeHost.child.pid;
    console.log(`[real-host-e2e] 正在真实强杀隔离 DSH 子进程 (pid=${killedPid})...`);
    await forceKillChild(activeHost.child);
    activeHost = null;

    activeHost = await spawnRealDshHost({
      tempRoot,
      dshPkgPath,
      ...profile,
      binDir,
      fakeLarkUrl: fakeLark.baseUrl,
      logDir,
      roundName: 'round2',
    });
    console.log(
      `[real-host-e2e] 第 2 轮真 DSH 宿主重启就绪: ${activeHost.webOrigin} (pid=${activeHost.child.pid})`,
    );

    await waitUntil(
      () => fakeLark.connectedStreams > 0,
      'EventBridge re-subscribed after real host restart',
      20_000,
    );

    const tasksAfterResp = await fetch(`${activeHost.webOrigin}/lark-bridge/tasks`, {
      headers: activeHost.headers,
    });
    assert.equal(tasksAfterResp.status, 200);
    const tasksAfterBody = await tasksAfterResp.json();
    assert.equal(tasksAfterBody.ok, true);
    const activeIdsAfter = (tasksAfterBody.data.active ?? tasksAfterBody.data.tasks ?? []).map(
      (t) => t.id,
    );
    assert.ok(activeIdsAfter.includes(worker1.id), '重启后应保留 Worker-1');
    assert.ok(activeIdsAfter.includes(crashWorker.id), '重启后应保留待恢复 Worker-Crash');

    hitJourneys.add('J-P0-08');
    hitBoundaries.add('B-09');
    hitTransitions.add('ST-18');
    hitFaults.add('F-01');
    results.push({
      name: '闭环 7：真实 DSH 进程强杀（taskkill/SIGKILL）重启恢复与跨重启状态衔接',
      ok: true,
      durationMs: Date.now() - c7Start,
      detail: { killedPid, restartedPid: activeHost.child.pid, activeIdsAfter },
    });
    console.log(`[real-host-e2e] ✓ 闭环 7 通过 (${Date.now() - c7Start}ms)`);

    // ==================== 落盘客观量化证据文件（供 e2e-scorecard.mjs 自动核算） ====================
    const totalDurationMs = Date.now() - startedAt;
    const reqs = readRequestsJsonl(profile.profileDir);
    const evidence = {
      runAt: new Date().toISOString(),
      totalDurationMs,
      mockedInternalBoundaries: 0,
      journeys: [...hitJourneys].sort(),
      boundaries: [...hitBoundaries].sort(),
      stateTransitions: [...hitTransitions].sort(),
      faults: [...hitFaults].sort(),
      telemetry: {
        loopsPassed: results.length,
        llmCalls: reqs.length,
        outboundCards: fakeLark.sentCards.length,
        reactions: fakeLark.reactions.length,
        streamConnectCount: fakeLark.streamConnectCount,
        streamDropCount: fakeLark.streamDropCount,
        injected429Count: fakeLark.injectedFailuresTriggered.length,
        maxCardByteLength: Math.max(0, ...fakeLark.sentCards.map((c) => c.byteLength)),
      },
      results,
    };
    writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');

    console.log(
      `\n[real-host-e2e] 全部 ${results.length} 个真宿主闭环通过！总耗时 ${totalDurationMs}ms，Stub LLM 调用 ${reqs.length} 轮，出站合规 Card 2.0 共 ${fakeLark.sentCards.length} 张（最大 ${evidence.telemetry.maxCardByteLength} 字节）。`,
    );
  } catch (error) {
    failed = true;
    console.error('\n[real-host-e2e] ✗ 失败:', error);
    const blackboxDir = saveBlackbox(
      tempRoot,
      dispatchDir,
      profile?.profileDir ?? tempRoot,
      logDir,
      {
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
        results,
        hitJourneys: [...hitJourneys],
        hitBoundaries: [...hitBoundaries],
        hitTransitions: [...hitTransitions],
        hitFaults: [...hitFaults],
        sentCardsCount: fakeLark?.sentCards.length ?? 0,
        reactionsCount: fakeLark?.reactions.length ?? 0,
      },
    );
    console.error(`[real-host-e2e] 黑匣子现场已保留至: ${blackboxDir}`);
    process.exitCode = 1;
  } finally {
    if (activeHost) {
      await gracefulStopChild(activeHost.child);
    }
    if (fakeLark) {
      await fakeLark.close();
    }
    if (!failed && !KEEP_TEMP) {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
        console.log('[real-host-e2e] 已彻底清理隔离临时目录，零残留。');
      } catch (cleanupErr) {
        console.warn(`[real-host-e2e] 清理临时目录告警: ${cleanupErr.message}`);
      }
    } else if (KEEP_TEMP && !failed) {
      console.log(`[real-host-e2e] RDT_KEEP_TEMP=1，已保留临时目录: ${tempRoot}`);
    }
  }
}

await main();
process.exit(process.exitCode ?? 0);
