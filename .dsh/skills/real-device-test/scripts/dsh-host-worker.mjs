// 独立可强杀的真 DSH 宿主子进程入口：
// 由 run-test.mjs 通过 child_process.spawn 拉起，在 100% 隔离的 DSH_HOME / DSH_PROFILE_DIR 中
// 启动真实 @deepseek-ai/dsh 宿主并加载仓库真实 dist/ 三行产物与 Stub LLM 插件。
import { execSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const profileName = process.env.DSH_PROFILE;
const profileDir = process.env.DSH_PROFILE_DIR;
const port = process.env.RDT_HOST_PORT ?? '0';

if (!profileName || !profileDir) {
  console.error('DSH_PROFILE and DSH_PROFILE_DIR are required');
  process.exit(1);
}

const dshPkg =
  process.env.RDT_DSH_PKG ??
  join(execSync('npm root -g', { encoding: 'utf8' }).trim(), '@deepseek-ai', 'dsh', 'package.json');

const require = createRequire(dshPkg);
const { createLaunchEnvironmentSnapshot } = await import(
  pathToFileURL(require.resolve('@deepseek-ai/dsh-launch-environment'))
);

async function loadRunProfile(libDir) {
  const files = readdirSync(libDir)
    .filter((f) => /^profile-boot.*\.js$/.test(f))
    .sort((a, b) => a.length - b.length);
  for (const f of files) {
    const mod = await import(pathToFileURL(join(libDir, f)));
    if (typeof mod.runProfile === 'function') return mod;
  }
  throw new Error(`runProfile not found in ${libDir}`);
}

const { runProfile } = await loadRunProfile(join(dirname(dshPkg), 'lib'));

const runtime = await runProfile({
  profile: profileName,
  environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]),
  patchFiles: [],
  args: ['--no-open', '--port', String(port)],
});

const app = runtime.ctx;
const registry = app.get('workspaceRegistry');
const registeredWorkspaces =
  registry && typeof registry.list === 'function' ? await registry.list() : [];
const activeRows = [...app.loader.entries()].map((e) => ({
  id: e.id,
  name: e.options?.name,
  state: e.fiber?.state ?? null,
}));

// 向总编排器输出结构化就绪信号
process.stdout.write(
  `RDT_HOST_READY ${JSON.stringify({
    pid: process.pid,
    port: Number(port),
    activeRowsCount: activeRows.length,
    registeredWorkspaces: registeredWorkspaces.map((w) => ({ id: w.id, path: w.path })),
    larkRows: activeRows.filter(
      (r) =>
        typeof r.name === 'string' &&
        (r.name.includes('dsh-plugin-lark-bridge') || r.id === 'preset-sa-dispatch'),
    ),
  })}\n`,
);

// 收到优雅关闭指令时主动释放宿主资源
process.on('message', async (msg) => {
  if (msg && typeof msg === 'object' && msg.type === 'shutdown') {
    try {
      await runtime.shutdown.shutdown(0);
    } finally {
      process.exit(0);
    }
  }
});

// 保持宿主子进程运行，直到收到 shutdown 指令或被编排器真实强杀（闭环 2）
setInterval(() => {}, 60_000);
