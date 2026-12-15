import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createSpawnSpec, resolveNativeLarkCli } from '../../src/cli.ts';
import {
  createHybridReactionClient,
  createOpenApiReactionClient,
  readLarkCliAppConfig,
  resolveOpenApiCredentials,
} from '../../src/openapi-reactions.ts';
import type { ReactionClient } from '../../src/reactions.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('native lark-cli resolution (Plan A)', () => {
  it('resolves Windows native lark-cli.exe under APPDATA npm prefix and bypasses shell', () => {
    const expected =
      'C:\\Users\\demo\\AppData\\Roaming\\npm\\node_modules\\@larksuite\\cli\\bin\\lark-cli.exe';
    const resolved = resolveNativeLarkCli(
      'win32',
      { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' },
      (candidate) => candidate.toLowerCase() === expected.toLowerCase(),
    );
    expect(resolved).toBe(expected);

    const spec = createSpawnSpec({ file: expected, args: [] }, ['im', '+messages-send'], 'win32');
    expect(spec).toEqual({
      file: expected,
      args: ['im', '+messages-send'],
      shell: false,
    });
  });

  it('returns undefined on non-Windows platforms', () => {
    expect(resolveNativeLarkCli('linux', {}, () => true)).toBeUndefined();
  });
});

describe('OpenAPI reaction client & DPAPI credential resolution (Plan B)', () => {
  it('reads appId and brand baseUrl from lark-cli config.json', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'lark-cfg-'));
    try {
      const cfgFile = path.join(dir, 'config.json');
      writeFileSync(
        cfgFile,
        JSON.stringify({
          apps: [{ appId: 'cli_a12345', brand: 'feishu', appSecret: { source: 'keychain' } }],
        }),
      );
      expect(readLarkCliAppConfig(cfgFile)).toEqual({
        appId: 'cli_a12345',
        brand: 'feishu',
        baseUrl: 'https://open.feishu.cn',
      });

      writeFileSync(cfgFile, JSON.stringify({ apps: [{ appId: 'cli_b999', brand: 'lark' }] }));
      expect(readLarkCliAppConfig(cfgFile)).toEqual({
        appId: 'cli_b999',
        brand: 'lark',
        baseUrl: 'https://open.larksuite.com',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves credentials from env first and falls back to DPAPI decryptor', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'lark-cred-'));
    try {
      const cfgFile = path.join(dir, 'config.json');
      writeFileSync(cfgFile, JSON.stringify({ apps: [{ appId: 'cli_app1', brand: 'feishu' }] }));

      const fromEnv = resolveOpenApiCredentials({
        configPath: cfgFile,
        env: { LARK_APP_SECRET: 'sec_from_env' },
        decryptDpapi: () => 'sec_from_dpapi',
      });
      expect(fromEnv).toMatchObject({
        appId: 'cli_app1',
        appSecret: 'sec_from_env',
        secretSource: 'env',
      });

      const fromDpapi = resolveOpenApiCredentials({
        configPath: cfgFile,
        env: {},
        secretFile: path.join(dir, 'lark-secret.dpapi'),
        decryptDpapi: () => 'sec_from_dpapi',
      });
      expect(fromDpapi).toMatchObject({
        appId: 'cli_app1',
        appSecret: 'sec_from_dpapi',
        secretSource: 'dpapi',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caches tenant_access_token across calls and auto-refreshes on token expiry code', async () => {
    let tokenCalls = 0;
    let addCalls = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        tokenCalls += 1;
        return jsonResponse({
          code: 0,
          tenant_access_token: `t_token_${tokenCalls}`,
          expire: 7200,
        });
      }
      if (url.endsWith('/open-apis/im/v1/messages/om_1/reactions') && init?.method === 'POST') {
        addCalls += 1;
        if (addCalls === 2) {
          return jsonResponse({ code: 99991663, msg: 'token expired' });
        }
        return jsonResponse({ code: 0, data: { reaction_id: `rx_${addCalls}` } });
      }
      if (
        url.endsWith('/open-apis/im/v1/messages/om_1/reactions/rx_1') &&
        init?.method === 'DELETE'
      ) {
        return jsonResponse({ code: 0, data: {} });
      }
      return jsonResponse({ code: 500, msg: 'unexpected' }, 500);
    });

    const client = createOpenApiReactionClient({
      appId: 'cli_app',
      appSecret: 'sec_test',
      baseUrl: 'https://open.feishu.cn',
      fetchFn: fetchMock,
    });

    // First add + delete share 1 token fetch
    expect(await client.addReaction('om_1', 'Get')).toBe('rx_1');
    await client.deleteReaction('om_1', 'rx_1');
    expect(tokenCalls).toBe(1);

    // Second add hits 99991663 -> refreshes token automatically and succeeds on retry
    expect(await client.addReaction('om_1', 'Typing')).toBe('rx_3');
    expect(tokenCalls).toBe(2);
  });

  it('falls back to lark-cli when OpenAPI request fails', async () => {
    const fallback: ReactionClient = {
      addReaction: vi.fn(async () => 'cli_rx_1'),
      deleteReaction: vi.fn(async () => undefined),
    };
    const warn = vi.fn();
    const failingFetch = vi.fn<typeof fetch>(async () => {
      throw new Error('network down');
    });

    const hybrid = createHybridReactionClient({
      fallback,
      logger: { warn },
      credentials: {
        appId: 'cli_app',
        appSecret: 'sec_test',
        brand: 'feishu',
        baseUrl: 'https://open.feishu.cn',
        secretSource: 'dpapi',
      },
      fetchFn: failingFetch,
    });

    expect(hybrid.mode).toBe('openapi');
    expect(await hybrid.client.addReaction('om_9', 'DONE')).toBe('cli_rx_1');
    await hybrid.client.deleteReaction('om_9', 'rx_old');
    expect(fallback.addReaction).toHaveBeenCalledWith('om_9', 'DONE');
    expect(fallback.deleteReaction).toHaveBeenCalledWith('om_9', 'rx_old');
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
