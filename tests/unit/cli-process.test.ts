// CLI 进程构造测试：跨平台命令形状、安全参数与同步启动异常。
import { describe, expect, it, vi } from 'vitest';

import {
  type CliCommand,
  CliError,
  createCliProcess,
  createSpawnSpec,
  resolveNativeLarkCli,
} from '../../src/cli.ts';

const LOCAL_COMMAND: CliCommand = { file: 'lark-cli', args: [] };

describe('createSpawnSpec', () => {
  it('Unix 使用 lark-cli 与独立参数数组，不启用 shell', () => {
    expect(createSpawnSpec(LOCAL_COMMAND, ['auth', 'status', '--json'], 'linux')).toEqual({
      file: 'lark-cli',
      args: ['auth', 'status', '--json'],
      shell: false,
    });
  });

  it('Windows 把安全 token 组成单一命令字符串，不传参数数组', () => {
    expect(
      createSpawnSpec(
        LOCAL_COMMAND,
        ['im', '+messages-send', '--user-id', 'ou_1', '--text', '-'],
        'win32',
      ),
    ).toEqual({
      file: 'lark-cli im +messages-send --user-id ou_1 --text -',
      args: [],
      shell: true,
    });
  });

  it('Windows 给含空格或非 ASCII 的 token 加双引号', () => {
    expect(
      createSpawnSpec(LOCAL_COMMAND, ['im', '+messages-send', '--image', './报告 v2.png'], 'win32'),
    ).toEqual({
      file: 'lark-cli im +messages-send --image "./报告 v2.png"',
      args: [],
      shell: true,
    });
  });

  it('Windows 在引号前补足末尾反斜杠', () => {
    expect(createSpawnSpec(LOCAL_COMMAND, ['a b\\'], 'win32').file).toBe('lark-cli "a b\\\\"');
  });

  it.each([
    'line\nbreak',
    '%PATH%',
    '!COMSPEC!',
    '&whoami',
    'a|b',
    'a>b',
    'a<b',
    'a^b',
    'say "hi"',
  ])('Windows 拒绝危险参数 %j', (value) => {
    expect(() => createSpawnSpec(LOCAL_COMMAND, [value], 'win32')).toThrowError(CliError);
    try {
      createSpawnSpec(LOCAL_COMMAND, [value], 'win32');
    } catch (error) {
      expect((error as CliError).code).toBe('unsafe-arg');
    }
  });
});

describe('createCliProcess', () => {
  it('Windows shell 调用不接收参数数组', () => {
    const spawn = vi.fn(() => ({}) as never);
    const missing = { file: 'lark-cli-missing-test-bin', args: [] as readonly string[] };
    createCliProcess(missing, ['--version'], {}, 'win32', spawn as never);
    expect(spawn).toHaveBeenCalledWith('lark-cli-missing-test-bin --version', { shell: true });
  });

  it('把 cwd 传给子进程', () => {
    const spawn = vi.fn(() => ({}) as never);
    createCliProcess(
      LOCAL_COMMAND,
      ['--version'],
      { cwd: '/tmp/attachments' },
      'linux',
      spawn as never,
    );
    expect(spawn).toHaveBeenCalledWith('lark-cli', ['--version'], {
      cwd: '/tmp/attachments',
      shell: false,
    });
  });

  it('同步 spawn 异常转换为 spawn-failed', () => {
    const spawn = vi.fn(() => {
      throw new Error('EINVAL');
    });
    try {
      createCliProcess(LOCAL_COMMAND, ['--version'], {}, 'win32', spawn as never);
      throw new Error('should throw');
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).code).toBe('spawn-failed');
      expect((error as CliError).message).toContain('EINVAL');
    }
  });

  it('resolveNativeLarkCli 与 createCliProcess 优先尊重显式环境变量 LARK_CLI_BIN', () => {
    expect(
      resolveNativeLarkCli(
        'win32',
        {
          LARK_CLI_BIN: ' C:\\custom\\lark-shim.exe ',
          APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
        },
        () => true,
      ),
    ).toBe('C:\\custom\\lark-shim.exe');
    expect(
      resolveNativeLarkCli('linux', { LARK_CLI_BIN: '/opt/custom/lark-cli' }, () => false),
    ).toBe('/opt/custom/lark-cli');

    const prev = process.env['LARK_CLI_BIN'];
    process.env['LARK_CLI_BIN'] = 'C:\\custom\\lark-shim.exe';
    try {
      const spawn = vi.fn(() => ({}) as never);
      createCliProcess(LOCAL_COMMAND, ['--version'], {}, 'win32', spawn as never);
      expect(spawn).toHaveBeenCalledWith('C:\\custom\\lark-shim.exe', ['--version'], {
        shell: false,
      });
    } finally {
      if (prev === undefined) delete process.env['LARK_CLI_BIN'];
      else process.env['LARK_CLI_BIN'] = prev;
    }
  });
});
