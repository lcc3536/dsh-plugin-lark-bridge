// @vitest-environment jsdom
/**
 * Client UI integration/system tests: mounts and exercises the real `src/client/*`
 * components, controllers, API client, config forms, conversation node definitions,
 * and plugin entry point (`apply`) together in jsdom.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ModelCatalogModel, ModelSelection } from '@deepseek-ai/dsh-api-remotes/client';
import type {} from '@deepseek-ai/dsh-client-locale/client';
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store';
import type {} from '@deepseek-ai/dsh-client-ui-chat/client';
import type {
  ConversationNodeContext,
  ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-layout/client';
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/src/client/directory.ts';
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type {} from '@deepseek-ai/dsh-client-ui-settings/client';
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import { act, createElement, type ReactElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock only MarkdownText (which pulls katex/shiki) while keeping all real UI primitives
// (Modal, Menu, Button, Pill, SettingsForm, SettingsFormModel, Tag, useClipboardCopy, etc.).
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    MarkdownText: (props: { text: string; variant?: string; labels?: unknown }) =>
      h(
        'div',
        { 'data-markdown': props.variant ?? '', 'data-labels': String(props.labels !== undefined) },
        props.text,
      ),
  };
});

// Interactive stub for host ModelSelect that subscribes to the real ModelDefaults store,
// invokes renderSlot (exercising renderModelSlot) and exposes load/select triggers.
vi.mock('@deepseek-ai/dsh-client-ui-model-selection/src/client/ModelSelect.tsx', async () => {
  const { createElement: h, useSyncExternalStore: useStore } = await import('react');
  return {
    ModelSelect: (props: {
      directory: SnapshotStore<ModelDirectoryState>;
      load: () => void;
      select: (selection: ModelSelection) => Promise<unknown>;
      locked: boolean;
      available: boolean;
      resolveText: (text: NonNullable<ModelCatalogModel['badge']>['text']) => string;
      renderSlot?: (name: string, owner: unknown) => unknown;
    }) => {
      const state = useStore(
        (notify) => props.directory.subscribe(notify),
        () => props.directory.getSnapshot(),
        () => props.directory.getSnapshot(),
      );
      const renderedLabel = props.renderSlot?.('conversation.input.model.label', {
        provider: { id: 'deepseek', name: 'DeepSeek' },
        model: { id: 'deepseek-reasoner', name: 'DeepSeek R1' },
      });
      const ignoredSlot = props.renderSlot?.('conversation.input.model.unknown', {});
      const badgeText = props.resolveText('beta' as never);
      return h(
        'div',
        {
          'data-dsh-lark-model-select': '',
          'data-locked': String(props.locked),
          'data-available': String(props.available),
          'data-status': state.status,
          'data-routable': String(state.routable),
          'data-current-provider': state.current?.provider ?? '',
          'data-current-model': state.current?.model ?? '',
          'data-current-effort': state.current?.reasoningEffort ?? '',
          'data-badge': badgeText,
          'data-ignored-slot': ignoredSlot === null ? 'null' : 'other',
        },
        renderedLabel as ReactElement,
        h(
          'button',
          {
            type: 'button',
            'data-test-model-load': '',
            disabled: props.locked,
            onClick: () => props.load(),
          },
          'Load models',
        ),
        h(
          'button',
          {
            type: 'button',
            'data-test-model-select-r1': '',
            disabled: props.locked,
            onClick: () =>
              void props.select({
                provider: 'deepseek',
                model: 'deepseek-reasoner',
                reasoningEffort: 'high',
              }),
          },
          'Select R1 High',
        ),
        h(
          'button',
          {
            type: 'button',
            'data-test-model-select-chat': '',
            disabled: props.locked,
            onClick: () =>
              void props.select({
                provider: 'deepseek',
                model: 'deepseek-chat',
              }),
          },
          'Select Chat',
        ),
      );
    },
  };
});

import {
  type ActiveTasksSnapshot,
  type BridgeStatus,
  callApi,
  checkAuth,
  fetchActiveTasks,
  fetchStatus,
} from '../../src/client/api.ts';
import {
  AuthOverlay,
  AuthOverlayContent,
  type AuthOverlayProps,
} from '../../src/client/auth-overlay.tsx';
import { AuthPanel, AuthPanelStatus } from '../../src/client/auth-panel.tsx';
import {
  type ConfigFormState,
  PluginConfigForm,
  ROW_ID,
  ROW_KEY,
} from '../../src/client/config-form.ts';
import {
  ConfigPage,
  type ConfigPageProps,
  renderModelSlot,
} from '../../src/client/config-page.tsx';
import { apply } from '../../src/client/index.ts';
import { en, type NS, zh } from '../../src/client/locales.ts';
import { ModelDefaults, type ModelDefaultsInjected } from '../../src/client/model-defaults.ts';
import { NotifyCard, type NotifyCardProps } from '../../src/client/notify-card.tsx';
import { NOTIFY_DEFINITION_KIND, NOTIFY_NODE_KIND } from '../../src/client/notify-node.ts';
import {
  PresetDefaults,
  type PresetDefaultsInjected,
  type PresetRemoteLike,
} from '../../src/client/preset-defaults.ts';
import { currentText, menuItems, PresetSelect } from '../../src/client/preset-select.tsx';
import { ReportCard, type ReportCardProps } from '../../src/client/report-card.tsx';
import { REPORT_DEFINITION_KIND, REPORT_NODE_KIND } from '../../src/client/report-node.ts';
import { StatusController } from '../../src/client/status-controller.ts';
import {
  defaultTaskTypeField,
  TASK_PRESET_EXCLUDED_IDS,
  TASK_ROW_ID,
  TASK_ROW_KEY,
  TaskConfigForm,
  TaskConfigPage,
  type TaskConfigPageProps,
  type TaskConfigState,
} from '../../src/client/task-config.tsx';
import {
  EMPTY_ACTIVE_TASKS,
  TaskStatusController,
  useActiveTasks,
} from '../../src/client/task-status-controller.ts';
import {
  type FakeConfigFormScope,
  makeClientCtx,
  makeConfigFormScope,
  makeUseWorkspaces,
  type WorkspaceViewInput,
} from '../helpers/index.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Translate helper backed by the real zh/en dictionary. */
function makeT(dict: Record<string, string> = zh): TranslateNS<typeof NS> {
  return (key, params) =>
    (dict[key] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) =>
      String(params?.[name] ?? ''),
    );
}

/** Build a BridgeStatus snapshot. */
function makeStatus(
  overrides: Partial<Pick<BridgeStatus, 'cli' | 'bot' | 'user' | 'checkedAt'>> = {},
): BridgeStatus {
  const cli = overrides.cli ?? 'connected';
  const bot = overrides.bot ?? 'connected';
  const user = overrides.user ?? 'connected';
  return {
    cli,
    bot,
    user,
    ready: cli === 'connected' && bot === 'connected' && user === 'connected',
    checkedAt: overrides.checkedAt ?? Date.now(),
  };
}

/** Build a mock Response object for globalThis.fetch. */
function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

/** Flush pending microtasks. */
async function flushMicrotasks(count = 6): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

/** Mounted React tree handle for deterministic cleanup. */
interface Mounted {
  readonly container: HTMLDivElement;
  readonly rerender: (element: ReactElement) => Promise<void>;
  readonly unmount: () => Promise<void>;
}

const mountedTrees: Mounted[] = [];

async function mount(element: ReactElement): Promise<Mounted> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  const handle: Mounted = {
    container,
    rerender: async (next: ReactElement) => {
      await act(async () => {
        root.render(next);
      });
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
  mountedTrees.push(handle);
  return handle;
}

/** Create a reactive hook wrapper around a SnapshotStore for mounted components. */
function makeStoreHook<T>(store: SnapshotStore<T>) {
  return function useStoreSelector<S>(selector: (state: T) => S): S {
    return useSyncExternalStore(
      (notify) => store.subscribe(notify),
      () => selector(store.getSnapshot()),
      () => selector(store.getSnapshot()),
    );
  };
}

/** Create an extended client Context with full remote, events, navigation, and agentPresets support. */
function makeFullClientHost(options?: {
  pluginNavigation?: { openBundle: ReturnType<typeof vi.fn> };
  layout?: { selectPanel: ReturnType<typeof vi.fn> };
  presets?: PresetRemoteLike;
  modelCatalog?: ReturnType<typeof vi.fn>;
  initialConfig?: Record<string, unknown>;
  initialTaskConfig?: Record<string, unknown>;
  mutateConfig?: (ops: unknown[]) => Promise<boolean>;
  mutateTaskConfig?: (ops: unknown[]) => Promise<boolean>;
}) {
  const base = makeClientCtx();
  const ctxListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const remoteListeners = new Map<string, Set<(...args: unknown[]) => void>>();

  const modelCatalog =
    options?.modelCatalog ??
    vi.fn(async () => ({
      ok: true as const,
      value: {
        groups: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            models: [
              { id: 'deepseek-reasoner', name: 'DeepSeek R1' },
              { id: 'deepseek-chat', name: 'DeepSeek Chat' },
            ],
          },
        ],
        failures: [],
      },
    }));

  const pluginFormScope = makeConfigFormScope<Record<string, unknown>>({
    status: 'ready',
    writable: true,
    value: {
      workspaceRoot: '',
      sessionProvider: '',
      sessionModel: '',
      sessionEffort: '',
      sessionPreset: '',
      ...(options?.initialConfig ?? {}),
    },
    mutate: options?.mutateConfig
      ? (ops) => options.mutateConfig!(ops)
      : async (ops) => {
          const current = { ...(pluginFormScope.scope.getSnapshot().value ?? {}) };
          for (const op of ops) {
            const key = op.path[0];
            if (typeof key === 'string') {
              if (op.op === 'set') current[key] = op.value;
              else delete current[key];
            }
          }
          pluginFormScope.publish({
            value: current,
            revision: (pluginFormScope.scope.getSnapshot().revision ?? 1) + 1,
          });
          return true;
        },
  });

  const taskFormScope = makeConfigFormScope<Record<string, unknown>>({
    status: 'ready',
    writable: true,
    value: {
      commonTaskProvider: '',
      commonTaskModel: '',
      commonTaskEffort: '',
      commonTaskPreset: '',
      complexTaskProvider: '',
      complexTaskModel: '',
      complexTaskEffort: '',
      complexTaskPreset: '',
      defaultTaskType: 'common',
      ...(options?.initialTaskConfig ?? {}),
    },
    mutate: options?.mutateTaskConfig
      ? (ops) => options.mutateTaskConfig!(ops)
      : async (ops) => {
          const current = { ...(taskFormScope.scope.getSnapshot().value ?? {}) };
          for (const op of ops) {
            const key = op.path[0];
            if (typeof key === 'string') {
              if (op.op === 'set') current[key] = op.value;
              else delete current[key];
            }
          }
          taskFormScope.publish({
            value: current,
            revision: (taskFormScope.scope.getSnapshot().revision ?? 1) + 1,
          });
          return true;
        },
  });

  const remote = {
    $on(event: string, listener: (...args: unknown[]) => void) {
      let set = remoteListeners.get(event);
      if (!set) {
        set = new Set();
        remoteListeners.set(event, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    },
    session: {
      modelCatalog,
    },
    ...(options?.presets === undefined ? {} : { agentPresets: options.presets }),
  };

  Object.defineProperty(base, 'remote', {
    configurable: true,
    get: () => remote,
  });

  Object.defineProperty(base, 'configForms', {
    configurable: true,
    get: () => ({
      get(entryId: string) {
        base._configFormRequests.push(entryId);
        const target = entryId === TASK_ROW_ID ? taskFormScope : pluginFormScope;
        base._configFormScopes.push(target);
        return target.scope;
      },
    }),
  });

  base.on = ((event: string, listener: (...args: unknown[]) => void) => {
    let set = ctxListeners.get(event);
    if (!set) {
      set = new Set();
      ctxListeners.set(event, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }) as typeof base.on;

  base.get = ((name: string) => {
    if (name === 'pluginNavigation') return options?.pluginNavigation;
    if (name === 'layout') return options?.layout;
    return undefined;
  }) as typeof base.get;

  if (options?.presets !== undefined) {
    base._grant('remote.agentPresets' as never);
  }

  return {
    ctx: base as unknown as Context & typeof base,
    pluginFormScope,
    taskFormScope,
    modelCatalog,
    emitCtxEvent(event: string, ...args: unknown[]) {
      for (const listener of ctxListeners.get(event) ?? []) listener(...args);
    },
    emitRemoteEvent(event: string, ...args: unknown[]) {
      for (const listener of remoteListeners.get(event) ?? []) listener(...args);
    },
  };
}

afterEach(async () => {
  while (mountedTrees.length > 0) {
    const handle = mountedTrees.pop();
    if (handle) await handle.unmount();
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

// ============================================================================
// 1. Full api.ts HTTP/RPC flows
// ============================================================================
describe('1. api.ts HTTP/RPC flows', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches status, checks auth, and fetches active tasks with expected endpoints & headers', async () => {
    const statusData = makeStatus({ cli: 'connected', bot: 'connected', user: 'disconnected' });
    const checkedData = makeStatus({ cli: 'connected', bot: 'connected', user: 'connected' });
    const tasksData: ActiveTasksSnapshot = {
      available: true,
      tasks: [{ id: 'task-42', title: 'Deploy UI', sessionId: 'sess-42' }],
    };

    fetchMock
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: statusData }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: checkedData }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: tasksData }));

    const controller = new AbortController();
    const statusRes = await fetchStatus(controller.signal);
    expect(statusRes).toEqual({ ok: true, data: statusData });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      `${window.location.origin}/lark-bridge/status`,
      expect.objectContaining({
        method: 'GET',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        signal: controller.signal,
      }),
    );

    const checkRes = await checkAuth();
    expect(checkRes).toEqual({ ok: true, data: checkedData });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      `${window.location.origin}/lark-bridge/check`,
      expect.objectContaining({
        method: 'POST',
        body: '{}',
        credentials: 'same-origin',
      }),
    );

    const tasksRes = await fetchActiveTasks();
    expect(tasksRes).toEqual({ ok: true, data: tasksData });
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      `${window.location.origin}/lark-bridge/tasks`,
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('handles structured API errors, missing error fields, non-object JSON, non-JSON, and network failures', async () => {
    fetchMock
      // Structured API failure
      .mockResolvedValueOnce(
        jsonResponse(
          { ok: false, error: { code: 'E_UNAUTHORIZED', message: 'Token expired' } },
          401,
        ),
      )
      // Structured failure with malformed error object
      .mockResolvedValueOnce(jsonResponse({ ok: false, error: { code: 500, message: null } }, 500))
      // Non-object JSON body (primitive null)
      .mockResolvedValueOnce(jsonResponse('null', 200))
      // Non-JSON HTML error page (>200 chars truncated)
      .mockResolvedValueOnce(jsonResponse(`<html>${'x'.repeat(260)}</html>`, 502))
      // Network Error instance
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      // Network non-Error rejection
      .mockRejectedValueOnce('socket hang up');

    const r1 = await callApi('status', { headers: { 'x-trace': '1' } });
    expect(r1).toEqual({
      ok: false,
      error: { code: 'E_UNAUTHORIZED', message: 'Token expired' },
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      `${window.location.origin}/lark-bridge/status`,
      expect.objectContaining({
        headers: { 'content-type': 'application/json', 'x-trace': '1' },
      }),
    );

    const r2 = await callApi('status');
    expect(r2).toEqual({ ok: false, error: { code: 'unknown', message: '请求失败' } });

    const r3 = await callApi('status');
    expect(r3).toEqual({ ok: false, error: { code: 'unknown', message: '请求失败' } });

    const r4 = await callApi('status');
    expect(r4.ok).toBe(false);
    if (!r4.ok) {
      expect(r4.error.code).toBe('invalid-response');
      expect(r4.error.message.length).toBe(200);
    }

    const r5 = await callApi('status');
    expect(r5).toEqual({ ok: false, error: { code: 'network', message: 'Failed to fetch' } });

    const r6 = await callApi('status');
    expect(r6).toEqual({ ok: false, error: { code: 'network', message: 'socket hang up' } });
  });
});

// ============================================================================
// 2. Full Auth UI flow (AuthOverlay + AuthPanel + TerminalCommand + StatusController)
// ============================================================================
describe('2. Auth UI user journey (AuthOverlay + AuthPanel + TerminalCommand + StatusController)', () => {
  const workspaces: WorkspaceViewInput[] = [
    { workspaceId: 'ws-1', path: 'D:\\Projects\\Alpha', title: 'Alpha Project' },
    { workspaceId: 'ws-2', path: '/home/dev/beta', title: 'Beta Project' },
  ];

  function createOverlayHarness(options?: {
    initialStatus?: BridgeStatus;
    initialWorkspace?: string;
    mutate?: (ops: unknown[]) => Promise<boolean>;
    checkAuth?: () => Promise<
      { ok: true; data: BridgeStatus } | { ok: false; error: { code: string; message: string } }
    >;
    fetchStatus?: () => Promise<
      { ok: true; data: BridgeStatus } | { ok: false; error: { code: string; message: string } }
    >;
  }) {
    const scope: FakeConfigFormScope<{
      workspaceRoot: string;
      sessionProvider: string;
      sessionModel: string;
      sessionEffort: string;
      sessionPreset: string;
    }> = makeConfigFormScope({
      status: 'ready',
      writable: true,
      value: {
        workspaceRoot: options?.initialWorkspace ?? '',
        sessionProvider: '',
        sessionModel: '',
        sessionEffort: '',
        sessionPreset: '',
      },
      mutate: options?.mutate
        ? (ops) => options.mutate!(ops)
        : async (ops) => {
            const next = { ...scope.scope.getSnapshot().value! };
            for (const op of ops) {
              if (op.path[0] === 'workspaceRoot' && op.op === 'set') {
                next.workspaceRoot = String(op.value);
              }
            }
            scope.publish({
              value: next,
              revision: (scope.scope.getSnapshot().revision ?? 1) + 1,
            });
            return true;
          },
    });
    const form = new PluginConfigForm(scope.scope);
    const injected = form.inject();
    const useConfigForm = makeStoreHook(injected.hooks.configForm);
    const openSettings = vi.fn();

    const initialStatus =
      options?.initialStatus ??
      makeStatus({ cli: 'disconnected', bot: 'disconnected', user: 'disconnected' });
    const checkFn =
      options?.checkAuth ?? vi.fn(async () => ({ ok: true as const, data: initialStatus }));
    const fetchFn =
      options?.fetchStatus ?? vi.fn(async () => ({ ok: true as const, data: initialStatus }));
    const controller = new StatusController({
      autoStart: false,
      checkAuth: checkFn,
      fetchStatus: fetchFn,
    });

    const props: AuthOverlayProps = {
      t: makeT(zh),
      useWorkspaces: makeUseWorkspaces(workspaces),
      useWorkspaceAccess: () => true,
      useConfigForm,
      edit: injected.edit,
      save: injected.save,
      discard: injected.discard,
      resetField: injected.resetField,
      controller,
      openSettings,
    } as unknown as AuthOverlayProps;

    return {
      scope,
      form,
      injected,
      controller,
      openSettings,
      props,
      dispose: () => {
        controller.dispose();
        form.dispose();
      },
    };
  }

  it('walks through disconnected -> check -> connected, copy command, workspace selection, failed save, and successful save closing the modal', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let allowSave = false;
    let pendingMutate: (() => void) | undefined;
    let checkStep = 0;
    const statuses: BridgeStatus[] = [
      makeStatus({ cli: 'disconnected', bot: 'disconnected', user: 'disconnected' }),
      makeStatus({ cli: 'connected', bot: 'connected', user: 'disconnected' }),
      makeStatus({ cli: 'connected', bot: 'connected', user: 'connected' }),
    ];

    const harness = createOverlayHarness({
      initialWorkspace: '',
      checkAuth: async () => {
        const next = statuses[Math.min(checkStep, statuses.length - 1)]!;
        checkStep += 1;
        return { ok: true, data: next };
      },
      mutate: (ops) =>
        new Promise<boolean>((resolve) => {
          pendingMutate = () => {
            if (!allowSave) {
              resolve(false);
              return;
            }
            const next = { ...harness.scope.scope.getSnapshot().value! };
            for (const op of ops) {
              if (op.path[0] === 'workspaceRoot' && op.op === 'set') {
                next.workspaceRoot = String(op.value);
              }
            }
            harness.scope.publish({
              value: next,
              revision: (harness.scope.scope.getSnapshot().revision ?? 1) + 1,
            });
            resolve(true);
          };
        }),
    });

    await mount(createElement(AuthOverlay, harness.props));

    // Modal should be rendered in document.body (portal)
    const dialog = () => document.querySelector('[role="dialog"]');
    expect(dialog()).not.toBeNull();
    expect(dialog()?.textContent).toContain(zh['auth.title']);

    // Initially checking state before first check
    const cliRow = () => document.querySelector('[data-dsh-lark-connection="cli"]');
    expect(cliRow()?.querySelector('[data-state]')?.getAttribute('data-state')).toBe('checking');

    // Click "检测 lark-cli" -> transitions to disconnected
    await act(async () => {
      cliRow()?.querySelector<HTMLButtonElement>('button')?.click();
      await flushMicrotasks();
    });
    expect(cliRow()?.querySelector('[data-state]')?.getAttribute('data-state')).toBe(
      'disconnected',
    );

    // Copy the CLI terminal command and verify clipboard + copied state
    const copyBtn = document.querySelector<HTMLButtonElement>(
      '[data-dsh-lark-command-row="cli"] button[aria-label="复制命令"]',
    );
    expect(copyBtn).not.toBeNull();
    await act(async () => {
      copyBtn?.click();
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledWith(zh['auth.command.cli']);
    expect(
      document.querySelector('[data-dsh-lark-command-row="cli"] button[data-copied]'),
    ).not.toBeNull();

    // Click "检测机器人身份" -> transitions to cli+bot connected, user disconnected
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-dsh-lark-connection="bot"] button')?.click();
      await flushMicrotasks();
    });
    expect(
      document
        .querySelector('[data-dsh-lark-connection="bot"] [data-state]')
        ?.getAttribute('data-state'),
    ).toBe('connected');
    expect(
      document
        .querySelector('[data-dsh-lark-connection="user"] [data-state]')
        ?.getAttribute('data-state'),
    ).toBe('disconnected');

    // Click "检测用户身份" -> all three connected, modal stays open because workspace is not selected
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-dsh-lark-connection="user"] button')
        ?.click();
      await flushMicrotasks();
    });
    expect(
      document
        .querySelector('[data-dsh-lark-connection="user"] [data-state]')
        ?.getAttribute('data-state'),
    ).toBe('connected');
    expect(dialog()).not.toBeNull();

    // Save button is disabled before selecting a workspace
    const findButton = (label: string) =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.trim() === label,
      );
    expect(findButton(zh['config.saveSelection'])?.disabled).toBe(true);

    // Open WorkspaceSelect menu and choose Alpha Project
    const wsTrigger = document.querySelector<HTMLButtonElement>(
      '[data-dsh-lark-config-workspace] button[aria-haspopup="menu"]',
    );
    expect(wsTrigger).not.toBeNull();
    await act(async () => {
      wsTrigger?.click();
    });
    expect(wsTrigger?.getAttribute('aria-expanded')).toBe('true');

    const menuItem = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Alpha Project'));
    expect(menuItem).not.toBeNull();
    await act(async () => {
      menuItem?.click();
    });

    // Save button is now enabled
    expect(findButton(zh['config.saveSelection'])?.disabled).toBe(false);

    // First save fails -> shows saving state, then error message, modal remains open
    await act(async () => {
      findButton(zh['config.saveSelection'])?.click();
    });
    expect(dialog()?.textContent).toContain(zh['config.saving']);
    await act(async () => {
      pendingMutate?.();
      await flushMicrotasks();
    });
    expect(dialog()).not.toBeNull();
    expect(dialog()?.textContent).toContain(zh['config.saveFailed']);

    // Second save succeeds -> saving transitions true -> false -> modal closes automatically
    allowSave = true;
    await act(async () => {
      findButton(zh['config.saveSelection'])?.click();
    });
    expect(dialog()?.textContent).toContain(zh['config.saving']);
    await act(async () => {
      pendingMutate?.();
      await flushMicrotasks();
    });
    expect(dialog()).toBeNull();

    harness.dispose();
  });

  it('handles Close while editing (discards draft), Close without editing (dismisses), and Open Settings button', async () => {
    // Case A: Close without editing -> dismisses modal
    const harnessA = createOverlayHarness();
    await mount(createElement(AuthOverlay, harnessA.props));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    const closeBtnA = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === zh['auth.close'],
    );
    await act(async () => {
      closeBtnA?.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    harnessA.dispose();

    // Case B: Edit workspace then Close -> calls discard() and closes
    const harnessB = createOverlayHarness();
    const discardSpy = vi.spyOn(harnessB.props, 'discard');
    await mount(createElement(AuthOverlay, harnessB.props));

    const wsTrigger = document.querySelector<HTMLButtonElement>(
      '[data-dsh-lark-config-workspace] button[aria-haspopup="menu"]',
    );
    await act(async () => {
      wsTrigger?.click();
    });
    const betaItem = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Beta Project'));
    await act(async () => {
      betaItem?.click();
    });
    expect(harnessB.injected.hooks.configForm.getSnapshot().dirty).toBe(true);

    const closeBtnB = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === zh['auth.close'],
    );
    await act(async () => {
      closeBtnB?.click();
    });
    expect(discardSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    harnessB.dispose();

    // Case C: Open Settings button invokes openSettings() and dismisses modal
    const harnessC = createOverlayHarness();
    await mount(createElement(AuthOverlay, harnessC.props));
    const openSettingsBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === zh['auth.openSettings'],
    );
    await act(async () => {
      openSettingsBtn?.click();
    });
    expect(harnessC.openSettings).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    harnessC.dispose();

    // Case D: Escape key closes modal via Modal's keyboard handler
    const harnessD = createOverlayHarness();
    await mount(createElement(AuthOverlay, harnessD.props));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    harnessD.dispose();
  });

  it('renders AuthOverlayContent in saving state, failed state, and without onOpenSettings', async () => {
    const controller = new StatusController({ autoStart: false });
    const savingForm: ConfigFormState = {
      available: true,
      writable: true,
      dirty: true,
      invalid: false,
      saving: true,
      failed: true,
      workspaceRoot: { text: '/home/dev/beta', overridden: true, invalid: true },
      sessionProvider: { text: '', overridden: false, invalid: false },
      sessionModel: { text: '', overridden: false, invalid: false },
      sessionEffort: { text: '', overridden: false, invalid: false },
      sessionPreset: { text: '', overridden: false, invalid: false },
    };
    const { container } = await mount(
      createElement(AuthOverlayContent, {
        t: makeT(zh),
        controller,
        useWorkspaces: makeUseWorkspaces(workspaces),
        form: savingForm,
        onEdit: vi.fn(),
        onSave: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(container.textContent).toContain(zh['config.saving']);
    expect(container.textContent).toContain(zh['config.saveFailed']);
    expect(container.textContent).toContain(zh['config.workspaceRoot.invalid']);
    expect(container.textContent).not.toContain(zh['auth.openSettings']);
    controller.dispose();
  });

  it('exercises StatusController error handling and AuthPanelStatus undefined status fallback', async () => {
    const onCheck = vi.fn();
    const { container } = await mount(
      createElement(AuthPanelStatus, {
        t: makeT(en),
        status: undefined,
        busy: false,
        onCheck,
      }),
    );
    expect(container.querySelectorAll('[data-state="checking"]')).toHaveLength(3);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-dsh-lark-connection="cli"] button')
        ?.click();
    });
    expect(onCheck).toHaveBeenCalledTimes(1);

    // StatusController: failed checkAuth resets busy to false; fetchStatus updates status on interval
    vi.useFakeTimers();
    const readyStatus = makeStatus({ cli: 'connected', bot: 'connected', user: 'connected' });
    const checkAuthFn = vi
      .fn()
      .mockResolvedValueOnce({ ok: false as const, error: { code: 'network', message: 'down' } });
    const fetchStatusFn = vi
      .fn()
      .mockResolvedValueOnce({ ok: false as const, error: { code: 'network', message: 'down' } })
      .mockResolvedValueOnce({ ok: true as const, data: readyStatus });
    const controller = new StatusController({
      autoStart: true,
      intervalMs: 1000,
      checkAuth: checkAuthFn,
      fetchStatus: fetchStatusFn,
    });
    // Calling start() twice is a no-op
    controller.start();
    await flushMicrotasks();
    expect(controller.getSnapshot().busy).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(fetchStatusFn).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().status.ready).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(fetchStatusFn).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().status.ready).toBe(true);

    controller.dispose();
    // start() after dispose is a no-op
    controller.start();
    vi.useRealTimers();

    // AuthOverlay auto-closes via sync effect when status becomes ready and workspace is already valid
    const autoCloseHarness = createOverlayHarness({
      initialWorkspace: '/home/dev/beta',
      checkAuth: async () => ({ ok: true as const, data: readyStatus }),
    });
    await mount(createElement(AuthOverlay, autoCloseHarness.props));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      await autoCloseHarness.controller.check();
      await flushMicrotasks();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    autoCloseHarness.dispose();
  });
});

// ============================================================================
// 3. Full Config Page & Task Config flow
// ============================================================================
describe('3. ConfigPage, TaskConfigPage, PresetSelect, ModelDefaults & PresetDefaults user journey', () => {
  const workspaces: WorkspaceViewInput[] = [
    { workspaceId: 'ws-a', path: 'C:\\repo\\alpha', title: 'Alpha' },
    { workspaceId: 'ws-b', path: '/srv/beta', title: 'Beta' },
  ];

  it('mounts ConfigPage: renders summary & detail views, switches workspace/model/preset, saves and discards', async () => {
    const presetList = vi.fn(async () => ({
      ok: true as const,
      value: {
        presets: [
          { id: 'coding', name: 'Coding Assistant' },
          { id: 'unnamed-preset', name: '   ' },
          { id: 'broken-preset', name: 'Broken', broken: 'missing file' },
        ],
      },
    }));
    const host = makeFullClientHost({
      presets: { list: presetList },
      initialConfig: {
        workspaceRoot: '/c/repo/alpha',
        sessionProvider: 'deepseek',
        sessionModel: 'deepseek-chat',
        sessionEffort: '',
        sessionPreset: '',
      },
    });

    const form = new PluginConfigForm(host.pluginFormScope.scope as never);
    const injected = form.inject();
    const models = new ModelDefaults(host.ctx, injected.hooks.configForm, injected.edit);
    const presets = new PresetDefaults(host.ctx, injected.hooks.configForm, injected.edit);
    presets.attach({ list: presetList });
    const controller = new StatusController({ autoStart: false });

    await flushMicrotasks();

    const useConfigForm = makeStoreHook(injected.hooks.configForm);
    const baseProps: ConfigPageProps = {
      t: makeT(zh),
      view: 'summary',
      useWorkspaces: makeUseWorkspaces(workspaces),
      useWorkspaceAccess: () => true,
      useConfigForm,
      edit: injected.edit,
      save: injected.save,
      discard: injected.discard,
      resetField: injected.resetField,
      controller,
      modelDefaults: models.inject(((k: string) => k) as never, (text) => String(text)),
      presetDefaults: presets.inject(),
    } as unknown as ConfigPageProps;

    // Summary view
    const view = await mount(createElement(ConfigPage, baseProps));
    expect(view.container.textContent).toBe(zh['config.summary']);

    // Detail view
    await view.rerender(createElement(ConfigPage, { ...baseProps, view: 'detail' }));
    await flushMicrotasks();

    // Verify renderModelSlot rendered provider/model label and returned null for other slots
    const modelSelectEl = view.container.querySelector('[data-dsh-lark-model-select]');
    expect(modelSelectEl?.textContent).toContain('DeepSeek / DeepSeek R1');
    expect(modelSelectEl?.getAttribute('data-ignored-slot')).toBe('null');
    expect(modelSelectEl?.getAttribute('data-routable')).toBe('true');

    // Direct check of renderModelSlot for both branches
    expect(
      renderModelSlot?.('conversation.input.model.label', {
        provider: { id: 'p', name: 'P' },
        model: { id: 'm', name: 'M' },
      } as never),
    ).not.toBeNull();
    expect(renderModelSlot?.('other.slot' as never, {} as never)).toBeNull();

    // 1) Switch workspace from Alpha to Beta via real Menu
    const wsTrigger = view.container.querySelector<HTMLButtonElement>(
      '[data-dsh-lark-config-workspace] button[aria-haspopup="menu"]',
    );
    expect(wsTrigger?.textContent).toContain('Alpha — /c/repo/alpha');
    await act(async () => {
      wsTrigger?.click();
    });
    const betaOption = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Beta'));
    await act(async () => {
      betaOption?.click();
    });
    expect(injected.hooks.configForm.getSnapshot().workspaceRoot.text).toBe('/srv/beta');

    // Close workspace menu via Escape after opening
    await act(async () => {
      wsTrigger?.click();
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(wsTrigger?.getAttribute('aria-expanded')).toBe('false');

    // 2) Select model with effort via ModelDefaults
    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-test-model-select-r1]')?.click();
      await flushMicrotasks();
    });
    expect(injected.hooks.configForm.getSnapshot().sessionProvider.text).toBe('deepseek');
    expect(injected.hooks.configForm.getSnapshot().sessionModel.text).toBe('deepseek-reasoner');
    expect(injected.hooks.configForm.getSnapshot().sessionEffort.text).toBe('high');

    // Trigger model load, remote events, and connection/reset
    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-test-model-load]')?.click();
      host.emitRemoteEvent('llm/models-updated');
      host.emitCtxEvent('connection/reset');
      await flushMicrotasks();
    });

    // 3) Select preset via real PresetSelect + Menu
    const presetTrigger = view.container.querySelector<HTMLButtonElement>(
      '[data-dsh-lark-preset-trigger]',
    );
    expect(presetTrigger?.disabled).toBe(false);
    await act(async () => {
      presetTrigger?.click();
    });
    const codingOption = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Coding Assistant'));
    expect(codingOption).not.toBeNull();
    await act(async () => {
      codingOption?.click();
    });
    expect(injected.hooks.configForm.getSnapshot().sessionPreset.text).toBe('coding');
    expect(presetTrigger?.textContent).toContain('Coding Assistant');

    // 4) Save via SettingsForm Save button
    const saveBtn = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === zh['config.save'],
    );
    expect(saveBtn).not.toBeNull();
    await act(async () => {
      saveBtn?.click();
      await flushMicrotasks();
    });
    expect(host.pluginFormScope.writes.length).toBe(1);
    expect(injected.hooks.configForm.getSnapshot().dirty).toBe(false);

    // 5) Select model without effort (clears retainedEffort) and verify
    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-test-model-select-chat]')?.click();
      await flushMicrotasks();
    });
    expect(injected.hooks.configForm.getSnapshot().sessionEffort.text).toBe('');

    // 6) Empty workspaces list disables trigger and shows empty placeholder
    await view.rerender(
      createElement(ConfigPage, {
        ...baseProps,
        view: 'detail',
        useWorkspaces: makeUseWorkspaces([]),
      }),
    );
    const emptyWsTrigger = view.container.querySelector<HTMLButtonElement>(
      '[data-dsh-lark-config-workspace] button[aria-haspopup="menu"]',
    );
    expect(emptyWsTrigger?.disabled).toBe(true);
    expect(emptyWsTrigger?.textContent).toContain(zh['config.workspaceRoot.empty']);

    controller.dispose();
    presets.dispose();
    models.dispose();
    form.dispose();
  });

  it('exercises PresetSelect error/retry, noService, loading, unnamed row, and unavailable saved preset', async () => {
    let mode: 'error' | 'noService' | 'throwError' | 'throwString' | 'ready' = 'error';
    const remote: PresetRemoteLike = {
      list: vi.fn(async () => {
        if (mode === 'error') {
          return { ok: false as const, error: { code: 'internal', message: 'Roster boom' } };
        }
        if (mode === 'noService') {
          return {
            ok: false as const,
            error: { code: 'gateway/invocation-unavailable', message: 'unavailable' },
          };
        }
        if (mode === 'throwError') throw new Error('RPC timeout');
        if (mode === 'throwString') throw 'raw failure';
        return {
          ok: true as const,
          value: {
            presets: [
              { id: 'sa-dispatch', name: 'Dispatch' },
              { id: 'raw-id', name: '   ' },
              { id: 'valid', name: 'Valid Preset' },
            ],
          },
        };
      }),
    };

    const host = makeFullClientHost({
      initialConfig: { sessionPreset: 'missing-preset' },
    });
    const form = new PluginConfigForm(host.pluginFormScope.scope as never);
    const injected = form.inject();
    const presets = new PresetDefaults(
      host.ctx,
      injected.hooks.configForm,
      injected.edit,
      'sessionPreset',
      undefined,
      TASK_PRESET_EXCLUDED_IDS,
    );

    // Initially noService before attach
    const injectedPreset = presets.inject();
    const view = await mount(
      createElement(PresetSelect, { ...injectedPreset, locked: false, t: makeT(zh) }),
    );
    await flushMicrotasks();
    expect(view.container.textContent).toContain(zh['config.sessionPreset.noService']);

    // Attach remote -> hits 'error' mode, shows alert + retry button
    await act(async () => {
      presets.attach(remote);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Roster boom');

    // Click Retry -> hits 'throwError'
    mode = 'throwError';
    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[role="alert"] button')?.click();
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('RPC timeout');

    // Click Retry -> hits 'throwString'
    mode = 'throwString';
    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[role="alert"] button')?.click();
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('raw failure');

    // Click Retry -> hits 'noService' (gateway/invocation-unavailable)
    mode = 'noService';
    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[role="alert"] button')?.click();
      await flushMicrotasks();
    });
    expect(view.container.textContent).toContain(zh['config.sessionPreset.noService']);

    // Switch to 'ready' and trigger via connection/reset
    mode = 'ready';
    await act(async () => {
      host.emitCtxEvent('connection/reset');
      await flushMicrotasks();
    });
    // sa-dispatch was excluded; saved 'missing-preset' shows unavailable marker
    expect(view.container.textContent).toContain('missing-preset · 不可用');

    // Open menu, close with Escape (exercises onClose & returnFocus), then select 'raw-id'
    const trigger = view.container.querySelector<HTMLButtonElement>(
      '[data-dsh-lark-preset-trigger]',
    );
    await act(async () => {
      trigger?.click();
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      trigger?.click();
    });
    const rawIdItem = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.trim() === 'raw-id');
    expect(rawIdItem).not.toBeNull();
    await act(async () => {
      rawIdItem?.click();
    });
    expect(injected.hooks.configForm.getSnapshot().sessionPreset.text).toBe('raw-id');
    // currentText falls back to row.id when name is whitespace
    expect(
      currentText(
        { status: 'ready', error: null, rows: [{ id: 'raw-id', name: '  ' }], current: 'raw-id' },
        makeT(zh),
      ),
    ).toBe('raw-id');
    expect(
      menuItems(
        { status: 'ready', error: null, rows: [{ id: 'raw-id', name: '  ' }], current: 'raw-id' },
        makeT(zh),
      ),
    ).toEqual([{ id: 'raw-id', label: 'raw-id' }]);

    presets.dispose();
    form.dispose();
  });

  it('mounts TaskConfigPage: toggles defaultTaskType between common & complex, edits presets/models, saves, and validates defaultTaskTypeField', async () => {
    // Unit-check defaultTaskTypeField format & parse branches
    const spec = defaultTaskTypeField();
    expect(spec.format('complex')).toBe('complex');
    expect(spec.format('common')).toBe('common');
    expect(spec.format(undefined)).toBe('common');
    expect(spec.parse('common')).toEqual({ kind: 'set', value: 'common' });
    expect(spec.parse('complex')).toEqual({ kind: 'set', value: 'complex' });
    expect(spec.parse('invalid')).toBeUndefined();

    const presetList = vi.fn(async () => ({
      ok: true as const,
      value: {
        presets: [
          { id: 'sa-dispatch', name: 'Dispatch' },
          { id: 'fast', name: 'Fast Preset' },
          { id: 'deep', name: 'Deep Preset' },
        ],
      },
    }));
    const host = makeFullClientHost({ presets: { list: presetList } });
    const taskForm = new TaskConfigForm(host.taskFormScope.scope as never);
    const taskInjected = taskForm.inject();
    const commonModels = new ModelDefaults(
      host.ctx,
      taskInjected.hooks.taskConfig,
      taskInjected.edit,
      {
        provider: 'commonTaskProvider',
        model: 'commonTaskModel',
        effort: 'commonTaskEffort',
      },
    );
    const complexModels = new ModelDefaults(
      host.ctx,
      taskInjected.hooks.taskConfig,
      taskInjected.edit,
      {
        provider: 'complexTaskProvider',
        model: 'complexTaskModel',
        effort: 'complexTaskEffort',
      },
    );
    const commonPresets = new PresetDefaults(
      host.ctx,
      taskInjected.hooks.taskConfig,
      taskInjected.edit,
      'commonTaskPreset',
      { list: presetList },
      TASK_PRESET_EXCLUDED_IDS,
    );
    const complexPresets = new PresetDefaults(
      host.ctx,
      taskInjected.hooks.taskConfig,
      taskInjected.edit,
      'complexTaskPreset',
      { list: presetList },
      TASK_PRESET_EXCLUDED_IDS,
    );

    const useTaskConfig = makeStoreHook(taskInjected.hooks.taskConfig);
    const props: TaskConfigPageProps = {
      ...taskInjected,
      t: makeT(zh),
      view: 'detail',
      useTaskConfig: useTaskConfig as <T>(selector: (state: TaskConfigState) => T) => T,
      commonModelDefaults: commonModels.inject(((k: string) => k) as never, (text) => String(text)),
      complexModelDefaults: complexModels.inject(((k: string) => k) as never, (text) =>
        String(text),
      ),
      commonPresetDefaults: commonPresets.inject(),
      complexPresetDefaults: complexPresets.inject(),
    } as unknown as TaskConfigPageProps;

    const view = await mount(createElement(TaskConfigPage, { ...props, view: 'summary' }));
    expect(view.container.textContent).toBe(zh['taskConfig.summary']);

    await view.rerender(createElement(TaskConfigPage, props));
    await flushMicrotasks();

    // Switch defaultTaskType to 'complex'
    const complexPill = view.container.querySelector<HTMLButtonElement>(
      '[data-dsh-lark-default-task-type="complex"]',
    );
    const commonPill = view.container.querySelector<HTMLButtonElement>(
      '[data-dsh-lark-default-task-type="common"]',
    );
    expect(commonPill?.textContent).toBe(zh['taskConfig.taskType.default']);
    expect(complexPill?.textContent).toBe(zh['taskConfig.taskType.setDefault']);

    await act(async () => {
      complexPill?.click();
    });
    expect(taskInjected.hooks.taskConfig.getSnapshot().defaultTaskType.text).toBe('complex');
    expect(complexPill?.textContent).toBe(zh['taskConfig.taskType.default']);

    // Switch back to 'common'
    await act(async () => {
      commonPill?.click();
    });
    expect(taskInjected.hooks.taskConfig.getSnapshot().defaultTaskType.text).toBe('common');

    // Select complex task model & preset
    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>(
          '[data-dsh-lark-config-model="complex"] [data-test-model-select-r1]',
        )
        ?.click();
      await flushMicrotasks();
    });
    expect(taskInjected.hooks.taskConfig.getSnapshot().complexTaskModel.text).toBe(
      'deepseek-reasoner',
    );

    const complexPresetTrigger = view.container.querySelector<HTMLButtonElement>(
      '[data-dsh-lark-config-preset="complex"] [data-dsh-lark-preset-trigger]',
    );
    await act(async () => {
      complexPresetTrigger?.click();
    });
    const deepOption = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Deep Preset'));
    await act(async () => {
      deepOption?.click();
    });
    expect(taskInjected.hooks.taskConfig.getSnapshot().complexTaskPreset.text).toBe('deep');

    // Save task config
    const saveBtn = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === zh['config.save'],
    );
    await act(async () => {
      saveBtn?.click();
      await flushMicrotasks();
    });
    expect(host.taskFormScope.writes.length).toBe(1);
    expect(taskInjected.hooks.taskConfig.getSnapshot().dirty).toBe(false);

    commonPresets.dispose();
    complexPresets.dispose();
    commonModels.dispose();
    complexModels.dispose();
    taskForm.dispose();
  });
});

// ============================================================================
// 4. Full Client Plugin registration (src/client/index.ts) + Node Definitions + Cards
// ============================================================================
describe('4. Client Plugin entry point (src/client/index.ts) end-to-end wiring', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/lark-bridge/tasks')) {
        return jsonResponse({
          ok: true,
          data: {
            available: true,
            tasks: [{ id: 'task-99', title: 'Live Task', sessionId: 'sess-99' }],
          },
        });
      }
      return jsonResponse({
        ok: true,
        data: makeStatus({ cli: 'connected', bot: 'connected', user: 'connected' }),
      });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('registers all slots, attaches remote.agentPresets, exercises openSettings (pluginNavigation & layout fallback), and mounts real slot components', async () => {
    const openBundle = vi.fn();
    const selectPanel = vi.fn();
    const presetList = vi.fn(async () => ({
      ok: true as const,
      value: { presets: [{ id: 'default-preset', name: 'Default Preset' }] },
    }));

    // 1) Host with pluginNavigation.openBundle
    const hostA = makeFullClientHost({
      pluginNavigation: { openBundle },
      layout: { selectPanel },
      presets: { list: presetList },
    });
    apply(hostA.ctx);
    await flushMicrotasks();

    // Verify all 5 slots registered
    expect(hostA.ctx._slotRegistrations).toHaveLength(5);

    const reportSlot = hostA.ctx._slotRegistrations.find(
      (r) => r.options['key'] === REPORT_NODE_KIND,
    );
    const notifySlot = hostA.ctx._slotRegistrations.find(
      (r) => r.options['key'] === NOTIFY_NODE_KIND,
    );
    const overlaySlot = hostA.ctx._slotRegistrations.find(
      (r) => r.options['id'] === 'lark-bridge-auth',
    );
    const configSlot = hostA.ctx._slotRegistrations.find((r) => r.options['key'] === ROW_KEY);
    const taskConfigSlot = hostA.ctx._slotRegistrations.find(
      (r) => r.options['key'] === TASK_ROW_KEY,
    );

    expect(reportSlot?.component).toBe(ReportCard);
    expect(notifySlot?.component).toBe(NotifyCard);
    expect(overlaySlot?.component).toBe(AuthOverlay);
    expect(configSlot?.component).toBe(ConfigPage);
    expect(taskConfigSlot?.component).toBe(TaskConfigPage);

    function invokeSlotInject<T>(slot: { options: Record<string, unknown> } | undefined): T {
      expect(slot).toBeDefined();
      const fn = slot?.options.inject as (() => T) | undefined;
      expect(typeof fn).toBe('function');
      return (fn as () => T)();
    }

    // Invoke overlay inject -> openSettings uses pluginNavigation.openBundle
    const overlayInjected = invokeSlotInject<{
      openSettings: () => void;
      controller: StatusController;
    }>(overlaySlot);
    overlayInjected.openSettings();
    expect(openBundle).toHaveBeenCalledWith('dsh-plugin-lark-bridge');
    expect(selectPanel).not.toHaveBeenCalled();

    // Invoke configSlot & taskConfigSlot inject -> exercise resolveText callbacks
    const configInjected = invokeSlotInject<{
      modelDefaults: ModelDefaultsInjected;
      presetDefaults: PresetDefaultsInjected;
    }>(configSlot);
    expect(configInjected.modelDefaults.resolveText('hello' as never)).toBe('hello');

    const taskInjected = invokeSlotInject<{
      commonModelDefaults: ModelDefaultsInjected;
      complexModelDefaults: ModelDefaultsInjected;
    }>(taskConfigSlot);
    expect(taskInjected.commonModelDefaults.resolveText('common-badge' as never)).toBe(
      'common-badge',
    );
    expect(taskInjected.complexModelDefaults.resolveText('complex-badge' as never)).toBe(
      'complex-badge',
    );

    // Invoke notifySlot inject -> mount real NotifyCard using node produced by registered notifyDefinition
    const notifyDef = hostA.ctx._conversationDefinitions.find(
      (d) => d['kind'] === NOTIFY_DEFINITION_KIND,
    ) as unknown as ConversationNodeDefinition;
    const reportDef = hostA.ctx._conversationDefinitions.find(
      (d) => d['kind'] === REPORT_DEFINITION_KIND,
    ) as unknown as ConversationNodeDefinition;

    expect(notifyDef.publication?.({} as never)).toBe('immediate');
    expect(reportDef.publication?.({} as never)).toBe('immediate');
    expect(notifyDef.start?.({} as never)).toBeNull();
    expect(reportDef.start?.({} as never)).toBeNull();
    expect(notifyDef.update?.({ state: null } as never)).toBeNull();
    expect(reportDef.update?.({ state: null } as never)).toBeNull();

    const notifyCallEvent = {
      type: 'tool/call',
      seq: 10,
      data: {
        callId: 'call-notify-1',
        name: 'lark_notify',
        arguments: JSON.stringify({
          text: 'All checks passed',
          summary: 'CI Green',
          status: 'done',
          worker_id: 'task-99',
          attachments: ['/tmp/out.log'],
        }),
      },
    } as unknown as SessionEvent<'tool/call'>;
    const notifyResultEvent = {
      type: 'tool/result',
      seq: 11,
      surfaceOp: 'append',
      data: {
        message: {
          isError: false,
          source: { callId: 'call-notify-1' },
          content: [{ type: 'text', text: '已发送给用户（消息 om_123）' }],
        },
        meta: { taskSessionId: 'sess-99', taskTitle: 'Live Task' },
      },
    } as unknown as SessionEvent<'tool/result'>;

    const notifyNode = notifyDef.buildViewNode({
      key: 'k-notify',
      id: 'call-notify-1',
      matches: [
        { event: notifyCallEvent, location: { turn: 1 } },
        { event: notifyResultEvent, location: { turn: 1 } },
      ],
      current: new Map(),
    } as unknown as ConversationNodeContext);
    expect(notifyNode).not.toBeNull();

    const notifyInjected = invokeSlotInject<{
      openSession: (id: string) => void;
      taskStatus: TaskStatusController;
    }>(notifySlot);
    const openFile = vi.fn();
    const notifyMount = await mount(
      createElement(NotifyCard, {
        node: notifyNode as unknown as NotifyCardProps['node'],
        t: makeT(zh),
        useWorkspaces: makeUseWorkspaces([
          { workspaceId: 'ws-1', path: '/tmp', title: 'Tmp', sessionIds: ['sess-99'] },
        ]),
        useSessions: (selector) => selector({ byId: { 'sess-99': { title: 'Worker Session' } } }),
        openSession: notifyInjected.openSession,
        openFile,
        taskStatus: notifyInjected.taskStatus,
      }),
    );
    await flushMicrotasks();
    expect(notifyMount.container.textContent).toContain('CI Green');
    expect(notifyMount.container.textContent).toContain('Live Task task-99');

    await act(async () => {
      notifyMount.container
        .querySelector<HTMLButtonElement>('[data-dsh-lark-notify-task-link]')
        ?.click();
      notifyMount.container
        .querySelector<HTMLButtonElement>('[data-dsh-lark-notify-attachment]')
        ?.click();
    });
    expect(hostA.ctx._openedSessions).toEqual(['sess-99']);
    expect(openFile).toHaveBeenCalledWith('/tmp/out.log');

    // Build and mount real ReportCard via registered reportDefinition
    const reportCallEvent = {
      type: 'tool/call',
      seq: 20,
      data: {
        callId: 'call-report-1',
        name: 'send_report',
        arguments: JSON.stringify({
          kind: 'progress',
          desc: 'Phase 1 complete',
          text: 'Implemented client tests',
          files: ['reports/summary.md'],
        }),
      },
    } as unknown as SessionEvent<'tool/call'>;
    const reportResultEvent = {
      type: 'tool/result',
      seq: 21,
      surfaceOp: 'append',
      data: {
        message: {
          isError: false,
          source: { callId: 'call-report-1' },
          content: [
            {
              type: 'text',
              text: JSON.stringify({ delivered: true, reportId: 'rep-1', taskId: 'task-99' }),
            },
          ],
        },
      },
    } as unknown as SessionEvent<'tool/result'>;

    const reportNode = reportDef.buildViewNode({
      key: 'k-report',
      id: 'call-report-1',
      matches: [
        { event: reportCallEvent, location: { turn: 2 } },
        { event: reportResultEvent, location: { turn: 2 } },
      ],
      current: new Map(),
    } as unknown as ConversationNodeContext);
    expect(reportNode).not.toBeNull();

    const reportMount = await mount(
      createElement(ReportCard, {
        node: reportNode as unknown as ReportCardProps['node'],
        openFile,
        t: makeT(zh),
      }),
    );
    expect(reportMount.container.textContent).toContain('Phase 1 complete');
    expect(reportMount.container.textContent).toContain('rep-1');

    // Toggle ReportCard collapse & expand
    const reportToggle = reportMount.container.querySelector<HTMLButtonElement>(
      '[data-dsh-lark-report-toggle]',
    );
    await act(async () => {
      reportToggle?.click();
    });
    expect(
      reportMount.container
        .querySelector('[data-dsh-lark-report-card]')
        ?.getAttribute('data-expanded'),
    ).toBe('false');

    // Dispose hostA -> cleans up all controllers, forms, definitions, and slots
    hostA.ctx._dispose();
    expect(hostA.ctx._activeSlots.size).toBe(0);
    expect(hostA.ctx._activeConversationDefinitions.size).toBe(0);

    // 2) Host without pluginNavigation -> openSettings falls back to layout.selectPanel('plugins')
    const hostB = makeFullClientHost({
      layout: { selectPanel },
    });
    apply(hostB.ctx);
    const overlaySlotB = hostB.ctx._slotRegistrations.find(
      (r) => r.options.id === 'lark-bridge-auth',
    );
    const overlayInjectedB = invokeSlotInject<{ openSettings: () => void }>(overlaySlotB);
    overlayInjectedB.openSettings();
    expect(selectPanel).toHaveBeenCalledWith('plugins');
    hostB.ctx._dispose();
  });

  it('exercises TaskStatusController edge cases (malformed payloads, concurrent refresh, dispose, useActiveTasks(undefined))', async () => {
    let payload: unknown = 'not-an-object';
    const fetchTasks = vi.fn(async () => ({
      ok: true as const,
      data: payload as ActiveTasksSnapshot,
    }));
    const controller = new TaskStatusController({
      fetchActiveTasks: fetchTasks,
      autoPoll: false,
    });

    // Malformed payloads are ignored without throwing
    await controller.refresh();
    expect(controller.getSnapshot()).toEqual(EMPTY_ACTIVE_TASKS);

    payload = { available: 'yes', tasks: [] };
    await controller.refresh();
    expect(controller.getSnapshot()).toEqual(EMPTY_ACTIVE_TASKS);

    // Mixed valid and invalid task entries -> invalid ones filtered out
    payload = {
      available: true,
      tasks: [
        null,
        { id: 123, title: 'bad', sessionId: 's' },
        { id: 't-1', title: 'Good', sessionId: 's-1' },
      ],
    };
    const p1 = controller.refresh();
    const p2 = controller.refresh();
    await Promise.all([p1, p2]);
    expect(controller.getSnapshot()).toEqual({
      available: true,
      tasks: [{ id: 't-1', title: 'Good', sessionId: 's-1' }],
    });

    // Updating a task with same length but different title triggers change notification
    const listener = vi.fn();
    const unsubBeforeDispose = controller.subscribe(listener);
    payload = {
      available: true,
      tasks: [{ id: 't-1', title: 'Good (updated)', sessionId: 's-1' }],
    };
    await controller.refresh();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubBeforeDispose();

    // Auto-polling TaskStatusController polls on interval while subscribed
    vi.useFakeTimers();
    const pollFetch = vi.fn(async () => ({
      ok: true as const,
      data: { available: true, tasks: [{ id: 't-poll', title: 'Polled', sessionId: 's-poll' }] },
    }));
    const pollController = new TaskStatusController({
      fetchActiveTasks: pollFetch,
      autoPoll: true,
      intervalMs: 500,
    });
    const unsubPoll = pollController.subscribe(vi.fn());
    await flushMicrotasks();
    expect(pollFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();
    expect(pollFetch).toHaveBeenCalledTimes(2);
    unsubPoll();
    pollController.dispose();
    vi.useRealTimers();

    // After dispose: subscribe returns noop, refresh resolves immediately
    controller.dispose();
    const unsub = controller.subscribe(vi.fn());
    expect(unsub()).toBeUndefined();
    await expect(controller.refresh()).resolves.toBeUndefined();

    // useActiveTasks(undefined) returns EMPTY_ACTIVE_TASKS inside a real component
    function Probe() {
      const snap = useActiveTasks(undefined);
      return createElement(
        'div',
        { 'data-probe': String(snap.available) },
        String(snap.tasks.length),
      );
    }
    const probeView = await mount(createElement(Probe));
    expect(probeView.container.querySelector('[data-probe]')?.getAttribute('data-probe')).toBe(
      'false',
    );
  });
});
