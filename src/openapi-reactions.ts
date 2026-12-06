/**
 * 飞书 OpenAPI 表情直连客户端：
 * 启动时从 `~/.lark-cli/config.json` 读取 appId/brand，并从环境变量或 Windows DPAPI 加密文件解密 appSecret，
 * 在常驻进程内缓存 `tenant_access_token` 并复用 HTTP Keep-Alive 直连飞书表情接口；
 * 未配置凭据或 OpenAPI 异常时自动回退到 `lark-cli`。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ReactionClient, ReactionLogger } from './reactions.ts';
import { describeError } from './utils.ts';

/** 默认的 Windows DPAPI 加密密钥文件路径（脱离代码仓库）。 */
export const DEFAULT_DPAPI_SECRET_FILE = path.join(
  os.homedir(),
  '.dsh',
  'profiles',
  'lark-sa',
  'lark-secret.dpapi',
);

/** 默认的 lark-cli 配置文件路径。 */
export const DEFAULT_LARK_CLI_CONFIG_FILE = path.join(os.homedir(), '.lark-cli', 'config.json');

/** 从 `~/.lark-cli/config.json` 提取的应用基本信息。 */
export interface LarkCliAppConfig {
  readonly appId: string;
  readonly brand: 'feishu' | 'lark';
  readonly baseUrl: string;
}

/** 飞书 OpenAPI 凭据。 */
export interface OpenApiCredentials extends LarkCliAppConfig {
  readonly appSecret: string;
  readonly secretSource: 'env' | 'dpapi';
}

const TOKEN_REFRESH_LEAD_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_TTL_SECONDS = 7200;
const REQUEST_TIMEOUT_MS = 10_000;
const DPAPI_TIMEOUT_MS = 10_000;

/** 飞书 OpenAPI 中表示 tenant_access_token 失效或过期的错误码。 */
const TOKEN_EXPIRED_CODES = new Set<number>([99991661, 99991663, 99991664]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** 按飞书/Lark 品牌解析 OpenAPI 基础域名。 */
export function resolveOpenApiBaseUrl(brand: string | undefined): {
  readonly brand: 'feishu' | 'lark';
  readonly baseUrl: string;
} {
  if (brand?.toLowerCase() === 'lark') {
    return { brand: 'lark', baseUrl: 'https://open.larksuite.com' };
  }
  return { brand: 'feishu', baseUrl: 'https://open.feishu.cn' };
}

/** 读取 `~/.lark-cli/config.json` 中的 appId 与品牌域名。 */
export function readLarkCliAppConfig(
  configPath: string = DEFAULT_LARK_CLI_CONFIG_FILE,
): LarkCliAppConfig | undefined {
  if (!existsSync(configPath)) return undefined;
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed['apps']) || parsed['apps'].length === 0) {
      return undefined;
    }
    const first = parsed['apps'][0];
    if (!isRecord(first)) return undefined;
    const appId = typeof first['appId'] === 'string' ? first['appId'].trim() : '';
    if (appId === '') return undefined;
    const brandRaw = typeof first['brand'] === 'string' ? first['brand'] : undefined;
    const { brand, baseUrl } = resolveOpenApiBaseUrl(brandRaw);
    return { appId, brand, baseUrl };
  } catch {
    return undefined;
  }
}

/** 通过 Windows CurrentUser DPAPI 解密本地加密密钥文件（仅在启动时调用一次）。 */
export function decryptWindowsDpapiFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'win32' || !existsSync(filePath)) return undefined;
  const encoded = readFileSync(filePath, 'utf8').trim();
  if (encoded === '') return undefined;
  const script = [
    'Add-Type -AssemblyName System.Security;',
    '$b = [Convert]::FromBase64String($env:DSH_DPAPI_PAYLOAD);',
    '$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($p));',
  ].join(' ');
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      encoding: 'utf8',
      timeout: DPAPI_TIMEOUT_MS,
      windowsHide: true,
      env: { ...process.env, DSH_DPAPI_PAYLOAD: encoded },
    },
  );
  const secret = out.trim();
  return secret === '' ? undefined : secret;
}

/** 解析 OpenAPI 凭据：优先环境变量 `LARK_APP_SECRET`，其次 Windows DPAPI 加密文件。 */
export function resolveOpenApiCredentials(
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly configPath?: string;
    readonly secretFile?: string;
    readonly decryptDpapi?: (filePath: string) => string | undefined;
    readonly logger?: ReactionLogger;
  } = {},
): OpenApiCredentials | undefined {
  const env = options.env ?? process.env;
  const cliApp = readLarkCliAppConfig(options.configPath);
  const envAppId = env['LARK_APP_ID']?.trim();
  const appId = envAppId !== undefined && envAppId !== '' ? envAppId : cliApp?.appId;
  if (appId === undefined || appId === '') return undefined;

  const { brand, baseUrl } =
    env['LARK_BRAND'] !== undefined && env['LARK_BRAND'].trim() !== ''
      ? resolveOpenApiBaseUrl(env['LARK_BRAND'])
      : cliApp !== undefined
        ? { brand: cliApp.brand, baseUrl: cliApp.baseUrl }
        : resolveOpenApiBaseUrl(undefined);

  const envSecret = env['LARK_APP_SECRET']?.trim();
  if (envSecret !== undefined && envSecret !== '') {
    return { appId, appSecret: envSecret, brand, baseUrl, secretSource: 'env' };
  }

  const secretFile =
    env['LARK_APP_SECRET_FILE']?.trim() || options.secretFile || DEFAULT_DPAPI_SECRET_FILE;
  const decrypt = options.decryptDpapi ?? decryptWindowsDpapiFile;
  try {
    const decrypted = decrypt(secretFile);
    if (decrypted !== undefined && decrypted !== '') {
      return { appId, appSecret: decrypted, brand, baseUrl, secretSource: 'dpapi' };
    }
  } catch (error) {
    options.logger?.warn(
      `lark-bridge: failed to decrypt DPAPI secret file ${secretFile}: ${describeError(error)}`,
    );
  }
  return undefined;
}

class OpenApiRequestError extends Error {
  readonly code: number | undefined;
  readonly status: number;

  constructor(message: string, status: number, code?: number) {
    super(message);
    this.name = 'OpenApiRequestError';
    this.status = status;
    this.code = code;
  }

  get isTokenExpired(): boolean {
    return this.status === 401 || (this.code !== undefined && TOKEN_EXPIRED_CODES.has(this.code));
  }
}

export interface OpenApiReactionClientOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly baseUrl: string;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

/** 基于飞书 OpenAPI 的常驻直连表情客户端（缓存 2 小时 tenant_access_token）。 */
export function createOpenApiReactionClient(options: OpenApiReactionClientOptions): ReactionClient {
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  let cachedToken: string | undefined;
  let expiresAtMs = 0;
  let inflightToken: Promise<string> | undefined;

  async function fetchTenantAccessToken(): Promise<string> {
    const response = await fetchFn(
      `${options.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: options.appId, app_secret: options.appSecret }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    const body = (await response.json()) as Record<string, unknown>;
    const code = typeof body['code'] === 'number' ? body['code'] : undefined;
    if (!response.ok || (code !== undefined && code !== 0)) {
      const msg = typeof body['msg'] === 'string' ? body['msg'] : `HTTP ${response.status}`;
      throw new OpenApiRequestError(`tenant_access_token failed: ${msg}`, response.status, code);
    }
    const token =
      typeof body['tenant_access_token'] === 'string' ? body['tenant_access_token'] : '';
    if (token === '') {
      throw new OpenApiRequestError('tenant_access_token missing in response', response.status);
    }
    const expireSec =
      typeof body['expire'] === 'number' && body['expire'] > 0
        ? body['expire']
        : DEFAULT_TOKEN_TTL_SECONDS;
    cachedToken = token;
    expiresAtMs = now() + Math.max(60_000, expireSec * 1000 - TOKEN_REFRESH_LEAD_MS);
    return token;
  }

  async function getToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && cachedToken !== undefined && now() < expiresAtMs) {
      return cachedToken;
    }
    if (forceRefresh) {
      cachedToken = undefined;
      expiresAtMs = 0;
    }
    if (inflightToken === undefined) {
      inflightToken = fetchTenantAccessToken().finally(() => {
        inflightToken = undefined;
      });
    }
    return inflightToken;
  }

  async function callApi<T>(
    method: 'POST' | 'DELETE',
    endpoint: string,
    payload?: unknown,
  ): Promise<T> {
    const execute = async (forceRefresh: boolean): Promise<T> => {
      const token = await getToken(forceRefresh);
      const response = await fetchFn(`${options.baseUrl}${endpoint}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(payload === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = (await response.json()) as Record<string, unknown>;
      const code = typeof body['code'] === 'number' ? body['code'] : undefined;
      if (!response.ok || (code !== undefined && code !== 0)) {
        const msg = typeof body['msg'] === 'string' ? body['msg'] : `HTTP ${response.status}`;
        throw new OpenApiRequestError(
          `OpenAPI ${method} ${endpoint} failed: ${msg}`,
          response.status,
          code,
        );
      }
      return body as T;
    };

    try {
      return await execute(false);
    } catch (error) {
      if (error instanceof OpenApiRequestError && error.isTokenExpired) {
        return await execute(true);
      }
      throw error;
    }
  }

  return {
    async addReaction(messageId: string, emojiType: string): Promise<string | undefined> {
      const res = await callApi<{ data?: { reaction_id?: string } }>(
        'POST',
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
        { reaction_type: { emoji_type: emojiType } },
      );
      const reactionId = res.data?.reaction_id;
      return typeof reactionId === 'string' && reactionId !== '' ? reactionId : undefined;
    },
    async deleteReaction(messageId: string, reactionId: string): Promise<void> {
      await callApi(
        'DELETE',
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`,
      );
    },
  };
}

export interface HybridReactionClientResult {
  readonly client: ReactionClient;
  readonly mode: 'openapi' | 'cli';
  readonly detail: string;
}

/** 混合表情客户端：配置了 OpenAPI 凭据时走直连，失败或未配置时自动回退到 `lark-cli`。 */
export function createHybridReactionClient(options: {
  readonly fallback: ReactionClient;
  readonly logger: ReactionLogger;
  readonly credentials?: OpenApiCredentials | undefined;
  readonly fetchFn?: typeof fetch;
}): HybridReactionClientResult {
  const credentials = options.credentials ?? resolveOpenApiCredentials({ logger: options.logger });
  if (credentials === undefined) {
    return {
      client: options.fallback,
      mode: 'cli',
      detail: 'no appSecret configured (fallback to lark-cli)',
    };
  }
  const primary = createOpenApiReactionClient({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    baseUrl: credentials.baseUrl,
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
  });

  const client: ReactionClient = {
    async addReaction(messageId: string, emojiType: string): Promise<string | undefined> {
      try {
        return await primary.addReaction(messageId, emojiType);
      } catch (error) {
        options.logger.warn(
          `lark-bridge: OpenAPI addReaction failed, falling back to lark-cli: ${describeError(error)}`,
        );
        return options.fallback.addReaction(messageId, emojiType);
      }
    },
    async deleteReaction(messageId: string, reactionId: string): Promise<void> {
      try {
        await primary.deleteReaction(messageId, reactionId);
      } catch (error) {
        options.logger.warn(
          `lark-bridge: OpenAPI deleteReaction failed, falling back to lark-cli: ${describeError(error)}`,
        );
        await options.fallback.deleteReaction(messageId, reactionId);
      }
    },
  };

  return {
    client,
    mode: 'openapi',
    detail: `appId=${credentials.appId} brand=${credentials.brand} source=${credentials.secretSource}`,
  };
}
