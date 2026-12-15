#!/usr/bin/env node
// 隔离 lark-cli 垫片：仅在测试子进程临时 PATH 生效，将所有 CLI 命令转发到本机 Fake Lark Server。
// 绝不影响系统全局 lark-cli 或本机生产服务。
import { statSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';

const baseUrl = process.env.RDT_FAKE_LARK_URL;
if (!baseUrl) {
  process.stderr.write('RDT_FAKE_LARK_URL is not set\n');
  process.exit(1);
}

const argv = process.argv.slice(2);

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
}

function argValue(flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : '';
}

async function main() {
  // 1. 版本探测
  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write('lark-cli 1.9.0-hermetic\n');
    return;
  }

  // 2. 鉴权状态查询
  if (argv[0] === 'auth') {
    const resp = await fetch(`${baseUrl}/auth/status`);
    process.stdout.write(await resp.text());
    return;
  }

  // 3. 长连接事件订阅流（保持连接直到父进程停止）
  if (argv[0] === 'event') {
    await new Promise((resolve) => {
      const req = http.get(`${baseUrl}/events/stream`, (res) => {
        res.on('data', (chunk) => {
          process.stdout.write(chunk);
        });
        res.on('end', () => resolve());
        res.on('error', () => resolve());
      });
      req.on('error', () => resolve());
      const shutdown = () => {
        req.destroy();
        resolve();
      };
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
    });
    return;
  }

  // 4. 引用原消息查询（im +messages-mget，必须在 reactions 判断之前，避免被 --no-reactions 误命中）
  if (argv.some((a) => a.includes('messages-mget'))) {
    const ids = argValue('--message-ids');
    const resp = await fetch(`${baseUrl}/im/messages-mget?message_ids=${encodeURIComponent(ids)}`);
    const text = await resp.text();
    if (!resp.ok) {
      process.stderr.write(`${text}\n`);
      process.exit(1);
    }
    process.stdout.write(text);
    return;
  }

  // 5. 表情增删
  if (argv.some((a) => a.includes('reactions') && a !== '--no-reactions')) {
    const op = argv.some((a) => a.includes('delete')) ? 'delete' : 'add';
    const resp = await fetch(`${baseUrl}/im/reactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        op,
        messageId: argValue('--message-id'),
        emoji: argValue('--emoji-type'),
      }),
    });
    process.stdout.write(await resp.text());
    return;
  }

  // 6. 发送图片/文件附件（--image / --file）与交互卡片（Card 2.0）
  if (
    argv.includes('interactive') ||
    argv.some((a) => a.includes('messages-reply') || a.includes('messages-send'))
  ) {
    const imageName = argValue('--image');
    const fileName = argValue('--file');
    if (imageName || fileName) {
      const kind = imageName ? 'image' : 'file';
      const name = imageName || fileName;
      const cwd = process.cwd();
      const fullPath = join(cwd, name);
      const st = statSync(fullPath);
      const resp = await fetch(`${baseUrl}/im/send-attachment`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ argv, kind, name, cwd, byteLength: st.size }),
      });
      const text = await resp.text();
      if (!resp.ok) {
        process.stderr.write(`${text}\n`);
        process.exit(1);
      }
      process.stdout.write(text);
      return;
    }

    const input = await readStdin();
    const resp = await fetch(`${baseUrl}/im/send-card`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ argv, input }),
    });
    const text = await resp.text();
    if (!resp.ok) {
      process.stderr.write(`${text}\n`);
      process.exit(1);
    }
    process.stdout.write(text);
    return;
  }

  // 7. 其他命令默认返回空成功 JSON
  process.stdout.write(JSON.stringify({ ok: true }));
}

await main();
