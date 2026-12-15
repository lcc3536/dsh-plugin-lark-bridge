#!/usr/bin/env node
/**
 * Top 5：真实无头浏览器（Chrome / Edge）Web GUI 端到端冒烟测试。
 *
 * 严格遵守最高安全红线：
 * - 100% 物理隔离：独立 tempDir / 独立 DSH_HOME / 独立 Fake Lark / 独立浏览器 user-data-dir / 随机端口；
 * - 绝不触碰本机正在运行的生产 DSH 服务（127.0.0.1:28888）；
 * - 零第三方浏览器包依赖：复用本机已安装的 Chrome/Edge + Node 原生 WebSocket 直连 CDP；
 * - 验证打包后的 dist/client.js 在真实浏览器 DOM + window.__DSH_BOOT__ 下挂载成功、零白屏、
 *   零未捕获 JS 异常，且同源调通 /lark-bridge/status 与 /lark-bridge/tasks。
 */
import assert from 'node:assert/strict';
import { execFileSync, execSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..', '..');
const HOST_WORKER = join(HERE, 'dsh-host-worker.mjs');
const MOCK_PROVIDER = join(HERE, 'mock-provider.mjs');
const LARK_CLI_SHIM = join(HERE, 'lark-cli-shim.mjs');

const toPosix = (p) => p.replaceAll('\\', '/');

function findBrowserExecutable() {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveDshRoot() {
  if (process.env.RDT_DSH_ROOT && existsSync(process.env.RDT_DSH_ROOT)) {
    return process.env.RDT_DSH_ROOT;
  }
  const npmRoot = execSync('npm root -g', { encoding: 'utf8' }).trim();
  const globalDsh = join(npmRoot, '@deepseek-ai', 'dsh');
  if (existsSync(globalDsh)) return globalDsh;
  throw new Error('Cannot locate @deepseek-ai/dsh installation root.');
}

async function allocateFreePort() {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const port = addr.port;
      srv.close(() => resolvePort(port));
    });
    srv.on('error', reject);
  });
}

function forceKillTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // ignore already exited
  }
}

async function waitUntil(predicate, label, timeoutMs = 25_000, intervalMs = 150) {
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
  throw new Error(
    `waitUntil timeout (${timeoutMs}ms): ${label}${lastError ? ` (${lastError.message})` : ''}`,
  );
}

function createIsolatedShimBin(tempRoot) {
  const binDir = join(tempRoot, 'shim-bin');
  mkdirSync(binDir, { recursive: true });
  const nodeExe = process.execPath;
  if (process.platform === 'win32') {
    const cmdPath = join(binDir, 'lark-cli.cmd');
    writeFileSync(cmdPath, `@echo off\r\n"${nodeExe}" "${LARK_CLI_SHIM}" %*\r\n`, 'utf8');
    return { binDir, shimBin: cmdPath };
  }
  const shPath = join(binDir, 'lark-cli');
  writeFileSync(shPath, `#!/usr/bin/env sh\nexec "${nodeExe}" "${LARK_CLI_SHIM}" "$@"\n`, 'utf8');
  return { binDir, shimBin: shPath };
}

function createIsolatedProfile(tempRoot, dshDir) {
  const dshHome = join(tempRoot, 'dsh-home');
  const profileName = 'rdt-gui-smoke';
  const profileDir = join(dshHome, 'profiles', profileName);
  const nodeModulesDir = join(profileDir, 'node_modules');
  const storageDir = join(profileDir, 'test-storage');
  const dispatchDir = join(tempRoot, 'ws-dispatch');

  mkdirSync(nodeModulesDir, { recursive: true });
  mkdirSync(storageDir, { recursive: true });
  mkdirSync(dispatchDir, { recursive: true });

  const globalNodeModules = execSync('npm root -g', { encoding: 'utf8' }).trim();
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
    linkOrJunction(source, join(nodeModulesDir, ...pkgName.split('/')));
  }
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

  const mockProviderUrl = pathToFileURL(MOCK_PROVIDER).href;
  writeFileSync(
    join(profileDir, 'cordis.patch.yml'),
    [
      '- id: dsh-plugin-lark-bridge',
      '  config:',
      `    workspaceRoot: ${JSON.stringify(toPosix(dispatchDir))}`,
      '    sessionTitle: GUI Smoke Dispatch',
      '    authCheckOnStartup: true',
      '- id: agent-default-model',
      '  config:',
      '    provider: mock',
      '    model: mock-model',
      '- id: storage-json',
      '  config:',
      `    root: ${JSON.stringify(toPosix(storageDir))}`,
      '- id: auth-file',
      '  disabled: true',
      '- insert:',
      '    - id: rdt-mock',
      `      name: ${JSON.stringify(mockProviderUrl)}`,
      '',
    ].join('\n'),
    'utf8',
  );

  const nowIso = new Date().toISOString();
  writeFileSync(
    join(storageDir, 'workspace.json'),
    `${JSON.stringify(
      {
        unit: { name: 'workspace', version: 2 },
        global: { initialized: true, workspaceIds: ['ws-dispatch'] },
        tables: {
          workspaces: {
            'ws-dispatch': {
              path: dispatchDir,
              title: 'GUI Smoke Dispatch',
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

  return { dshHome, profileName, profileDir, dispatchDir };
}

async function startIsolatedHost(tempRoot, dshDir, profile, fakeLarkUrl, shimBin, binDir) {
  const port = await allocateFreePort();
  const pathSep = process.platform === 'win32' ? ';' : ':';
  const fakeAppData = join(tempRoot, 'fake-appdata');
  mkdirSync(fakeAppData, { recursive: true });
  const cleanedPath = (process.env.PATH ?? '')
    .split(pathSep)
    .filter((seg) => !/AppData[\\/]+Roaming[\\/]+npm$/i.test(seg.trim()))
    .join(pathSep);

  const child = spawn(process.execPath, [HOST_WORKER], {
    cwd: profile.profileDir,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      APPDATA: fakeAppData,
      DSH_HOME: profile.dshHome,
      DSH_PROFILE: profile.profileName,
      DSH_PROFILE_DIR: profile.profileDir,
      DSH_TELEMETRY_DISABLED: '1',
      LARK_CLI_BIN: shimBin,
      RDT_DSH_PKG: join(dshDir, 'package.json'),
      RDT_PROFILE_DIR: profile.profileDir,
      RDT_HOST_PORT: String(port),
      RDT_FAKE_LARK_URL: fakeLarkUrl,
      PATH: `${binDir}${pathSep}${cleanedPath}`,
    },
  });

  let stdout = '';
  let stderr = '';
  let webToken = null;
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stdout += text;
    const urlMatch = /dsh web:\s+http:\/\/127\.0\.0\.1:\d+\/\?token=([^\s]+)/.exec(stdout);
    if (urlMatch) webToken = urlMatch[1];
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  await waitUntil(
    () => {
      if (child.exitCode !== null) {
        throw new Error(`dsh-host-worker exited prematurely (${child.exitCode}): ${stderr}`);
      }
      return stdout.includes('RDT_HOST_READY ');
    },
    'Isolated DSH host ready for GUI smoke test',
    35_000,
  );

  const webOrigin = `http://127.0.0.1:${port}`;
  const guiUrl = webToken ? `${webOrigin}/?token=${encodeURIComponent(webToken)}` : `${webOrigin}/`;
  return { child, port, webOrigin, webToken, guiUrl };
}

class CdpClient {
  #ws;
  #seq = 0;
  #pending = new Map();
  #listeners = new Map();

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === 'number') {
        const entry = this.#pending.get(msg.id);
        if (entry) {
          this.#pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
          else entry.resolve(msg.result);
        }
        return;
      }
      if (typeof msg.method === 'string') {
        const set = this.#listeners.get(msg.method);
        if (set) {
          for (const fn of set) fn(msg.params);
        }
      }
    });
  }

  on(method, fn) {
    let set = this.#listeners.get(method);
    if (!set) {
      set = new Set();
      this.#listeners.set(method, set);
    }
    set.add(fn);
  }

  send(method, params = {}) {
    const id = ++this.#seq;
    return new Promise((resolveResult, reject) => {
      this.#pending.set(id, { resolve: resolveResult, reject });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.#ws.close();
    } catch {
      // ignore
    }
  }
}

async function main() {
  const startedAt = Date.now();
  const browserBin = findBrowserExecutable();
  assert.ok(browserBin, '未找到本机 Chrome 或 Edge 可执行文件，无法执行无头浏览器 GUI 冒烟');
  assert.ok(existsSync(join(REPO_ROOT, 'dist', 'client.js')), '请先构建 dist/client.js');

  const dshDir = resolveDshRoot();
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-lark-gui-smoke-'));
  const ownerOpenId = 'ou_gui_smoke_owner_001';

  let fakeLark = null;
  let host = null;
  let browser = null;
  let cdp = null;

  try {
    console.log(`[gui-smoke] 隔离沙箱: ${tempRoot}`);
    console.log(`[gui-smoke] 无头浏览器: ${browserBin}`);
    fakeLark = await startFakeLarkServer({ ownerOpenId, logDir: join(tempRoot, 'logs') });
    const { binDir, shimBin } = createIsolatedShimBin(tempRoot);
    const profile = createIsolatedProfile(tempRoot, dshDir);
    host = await startIsolatedHost(tempRoot, dshDir, profile, fakeLark.baseUrl, shimBin, binDir);
    console.log(`[gui-smoke] 隔离 DSH Web 宿主就绪: ${host.webOrigin} (pid=${host.child.pid})`);

    const cdpPort = await allocateFreePort();
    const userDataDir = join(tempRoot, 'browser-profile');
    mkdirSync(userDataDir, { recursive: true });
    browser = spawn(
      browserBin,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitUntil(async () => {
      const resp = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      if (!resp.ok) return null;
      const list = await resp.json();
      return list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? null;
    }, 'Headless browser CDP endpoint ready');

    const ws = new WebSocket(targets.webSocketDebuggerUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      ws.addEventListener('open', () => resolveOpen(), { once: true });
      ws.addEventListener('error', (err) => rejectOpen(err), { once: true });
    });
    cdp = new CdpClient(ws);

    const uncaughtExceptions = [];
    const consoleErrors = [];
    const failedPluginAssets = [];
    const loadedPluginAssets = [];

    cdp.on('Runtime.exceptionThrown', (params) => {
      const desc =
        params?.exceptionDetails?.exception?.description ??
        params?.exceptionDetails?.text ??
        JSON.stringify(params);
      uncaughtExceptions.push(desc);
    });
    cdp.on('Console.messageAdded', (params) => {
      if (params?.message?.level === 'error') {
        consoleErrors.push(params.message.text ?? JSON.stringify(params.message));
      }
    });
    cdp.on('Network.responseReceived', (params) => {
      const url = params?.response?.url ?? '';
      const status = params?.response?.status ?? 0;
      if (url.includes('lark-bridge')) {
        if (status >= 400) failedPluginAssets.push({ url, status });
        else loadedPluginAssets.push({ url, status });
      }
    });

    await cdp.send('Runtime.enable');
    await cdp.send('Console.enable');
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');

    await cdp.send('Page.navigate', { url: host.guiUrl });

    // 等待真实 React DOM 渲染且 window.__DSH_BOOT__ 就绪（零白屏）
    const domSnapshot = await waitUntil(async () => {
      const evalRes = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const root = document.querySelector('#root') || document.body;
          const htmlLen = root ? root.innerHTML.length : 0;
          const textLen = root ? (root.innerText || '').trim().length : 0;
          const hasBoot = typeof window.__DSH_BOOT__ === 'object' && window.__DSH_BOOT__ !== null;
          return { htmlLen, textLen, hasBoot, title: document.title };
        })()`,
        returnByValue: true,
      });
      const val = evalRes?.result?.value;
      if (val && val.hasBoot && val.htmlLen > 200 && val.textLen > 5) return val;
      return null;
    }, 'DSH Web GUI hydrated with window.__DSH_BOOT__ and non-empty DOM');

    // 在真实浏览器同源上下文中验证 /lark-bridge/status 与 /lark-bridge/tasks 路由
    const authHeader = host.webToken ? `Authorization: 'Bearer ${host.webToken}'` : '';
    const apiCheck = await cdp.send('Runtime.evaluate', {
      expression: `(async () => {
        const headers = { ${authHeader} };
        const s = await fetch('/lark-bridge/status', { headers });
        const sJson = await s.json();
        const t = await fetch('/lark-bridge/tasks', { headers });
        const tJson = await t.json();
        return { statusCode: s.status, statusOk: sJson?.ok, tasksCode: t.status, tasksOk: tJson?.ok };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    const apiVal = apiCheck?.result?.value;
    assert.equal(apiVal?.statusCode, 200, '浏览器内 /lark-bridge/status 应返回 200');
    assert.equal(apiVal?.statusOk, true, '浏览器内 /lark-bridge/status 应返回 ok: true');
    assert.equal(apiVal?.tasksCode, 200, '浏览器内 /lark-bridge/tasks 应返回 200');
    assert.equal(apiVal?.tasksOk, true, '浏览器内 /lark-bridge/tasks 应返回 ok: true');

    assert.equal(
      uncaughtExceptions.length,
      0,
      `Web GUI 不应有未捕获 JS 异常，实际: ${uncaughtExceptions.join('; ')}`,
    );
    assert.equal(
      failedPluginAssets.length,
      0,
      `插件前端资源加载不应返回 4xx/5xx，实际: ${JSON.stringify(failedPluginAssets)}`,
    );

    const elapsed = Date.now() - startedAt;
    console.log(
      `[gui-smoke] ✓ 无头浏览器 Web GUI 冒烟通过 (${elapsed}ms, DOM=${domSnapshot.htmlLen}B, text=${domSnapshot.textLen}chars, pluginAssets=${loadedPluginAssets.length}, uncaughtErrors=0, consoleErrors=${consoleErrors.length})`,
    );
  } finally {
    if (cdp) cdp.close();
    if (browser?.pid) forceKillTree(browser.pid);
    if (host?.child?.pid) forceKillTree(host.child.pid);
    if (fakeLark) await fakeLark.close();
    rmSync(tempRoot, { recursive: true, force: true });
    console.log('[gui-smoke] 已彻底清理无头浏览器与隔离沙箱，零残留。');
  }
}

await main();
