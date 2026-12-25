import { emptyTokenUsage } from '../runners/token-usage.js';
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '../logger.js';
import { createTriggerHandler, selectIdleTimeoutMs } from './trigger-handler.js';
import { startPolling } from '../poller.js';
import type { ConventionMeta, DaemonTrigger, TriggerRuntime } from '../types.js';
import type { RunResult, Runner } from '../runners/types.js';
import { computeLocalKey } from '../utils/worktree-discovery.js';

test('selectIdleTimeoutMs prefers the trigger value over every fallback', () => {
  assert.deepEqual(
    selectIdleTimeoutMs({
      triggerIdleTimeoutMs: 120_000,
      configuredIdleTimeoutMs: 300_000,
      isConfiguredIdleTimeoutExplicit: true,
      runnerDefaultIdleTimeoutMs: 600_000,
    }),
    { idleTimeoutMs: 120_000, source: 'trigger' },
  );
});

test('selectIdleTimeoutMs prefers an explicitly configured env value over the runner default', () => {
  assert.deepEqual(
    selectIdleTimeoutMs({
      triggerIdleTimeoutMs: null,
      configuredIdleTimeoutMs: 300_000,
      isConfiguredIdleTimeoutExplicit: true,
      runnerDefaultIdleTimeoutMs: 600_000,
    }),
    { idleTimeoutMs: 300_000, source: 'env' },
  );
});

test('selectIdleTimeoutMs uses the runner default when env is not explicitly configured', () => {
  assert.deepEqual(
    selectIdleTimeoutMs({
      triggerIdleTimeoutMs: null,
      configuredIdleTimeoutMs: 1_800_000,
      isConfiguredIdleTimeoutExplicit: false,
      runnerDefaultIdleTimeoutMs: 2_700_000,
    }),
    { idleTimeoutMs: 2_700_000, source: 'runnerDefault' },
  );
});

test('selectIdleTimeoutMs falls back to the global default when no higher-priority value exists', () => {
  assert.deepEqual(
    selectIdleTimeoutMs({
      triggerIdleTimeoutMs: null,
      configuredIdleTimeoutMs: 1_800_000,
      isConfiguredIdleTimeoutExplicit: false,
    }),
    { idleTimeoutMs: 1_800_000, source: 'globalDefault' },
  );
});

const trigger: DaemonTrigger = {
  id: 'trigger-1',
  prompt: 'Implement feature',
  runnerType: 'CODEX',
  model: 'o4-mini',
  fastMode: false,
  effort: null,
  idleTimeoutMs: null,
  status: 'PENDING',
  agentConfigId: 'agent-1',
  startedAt: null,
  errorMessage: null,
  worktreeError: null,
  lastHeartbeatAt: null,
  conversationId: null,
  parentTriggerId: 'parent-1',
  createdByMemberId: 'member-1',
  planMode: false,
  targetDaemonId: null,
  claimedByDaemonId: null,
  useWorktree: false,
  baseBranch: null,
  worktreeId: null,
  worktreeStatus: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const runtime: TriggerRuntime = {
  triggerId: 'trigger-1',
  agentConfigId: 'agent-1',
  authPath: '/auth/path',
  apiKey: 'api-key',
  teamId: 'team-1',
  projectId: 'project-1',
  runnerPrompt:
    'API runner prompt\n- History path: {{AGENTRUNNER_CURRENT_HISTORY_PATH}}\n- Previous history path: {{AGENTRUNNER_PARENT_HISTORY_PATH}}',
  parentHistoryMarkdown: null,
  useWorktree: false,
  baseBranch: null,
  worktreeId: null,
};

test.afterEach(() => {
  mock.restoreAll();
});

for (const reason of ['timeout', 'cancel'] as const) {
  test(`attachment ${reason} settles an endless HTTP body before starting the runner`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'daemon-attachment-deadline-'));
    let opened!: () => void;
    const downloading = new Promise<void>((resolve) => {
      opened = resolve;
    });
    let streaming: ReturnType<typeof setInterval> | undefined;
    const server = createServer((_request, response) => {
      response.writeHead(200);
      response.write('x');
      opened();
      streaming = setInterval(() => response.write('x'), 10);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    let requested = false;
    let runnerCalls = 0;
    let settled = false;
    const statuses: string[] = [];
    const handler = createTriggerHandler(
      {
        config: {
          daemonToken: 'test',
          apiUrl: 'http://unused',
          pollingIntervalMs: 1000,
          maxPollingIntervalMs: 1000,
          timeoutMs: 1000,
          idleTimeoutMs: 1000,
          runnerCmd: 'opencode',
          preventSleepWhileBusy: false,
        },
        client: {
          fetchTriggerRuntime: async () => ({
            ...runtime,
            authPath: directory,
            attachments: [
              {
                id: 'attachment',
                originalName: 'test.txt',
                mimeType: 'text/plain',
                size: 1,
                downloadUrl: `http://127.0.0.1:${address.port}/file`,
              },
            ],
          }),
          isTriggerCancelRequested: async () => requested,
          updateTriggerHistory: async () => {},
          updateTriggerStatus: async (_id: string, status: string) => {
            statuses.push(status);
          },
        } as never,
      },
      {
        attachmentTimeoutMs: reason === 'timeout' ? 40 : 1000,
        cancelPollIntervalMs: 5,
        pathExists: () => true,
        isGitRepo: () => true,
        readHistoryFile: async () => '',
        createLogReporter: () => ({ start() {}, append() {}, stop: async () => {} }),
        createRunnerFactory: () => () => ({
          run: async () => {
            runnerCalls++;
            return { exitCode: 0 };
          },
        }),
      },
    );
    const pending = handler(trigger).then(() => {
      settled = true;
    });
    try {
      // 느린 환경에서는 요청이 서버에 닿기 전에 시간 제한이 먼저 걸린다. 요청만 기다리면 끝나지 않는다.
      await Promise.race([downloading, pending]);
      if (reason === 'cancel') requested = true;
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      assert.equal(settled, true);
      assert.equal(runnerCalls, 0);
      assert.equal(statuses.at(-1), reason === 'cancel' ? 'CANCELLED' : 'FAILED');
    } finally {
      clearInterval(streaming);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pending;
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test('daemon shutdown reaches the runner through the existing cancellation signal', async () => {
  let runnerSignal: AbortSignal | undefined;
  let started!: () => void;
  let finish!: (result: RunResult) => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const controller = new AbortController();
  const statuses: Array<{ status: string; message: string | undefined }> = [];
  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'test',
        apiUrl: 'http://unused',
        pollingIntervalMs: 1000,
        maxPollingIntervalMs: 1000,
        timeoutMs: 1000,
        idleTimeoutMs: 1000,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: {
        fetchTriggerRuntime: async () => runtime,
        isTriggerCancelRequested: async () => false,
        updateTriggerHistory: async () => {},
        updateTriggerStatus: async (_id: string, status: string, message?: string) => {
          statuses.push({ status, message });
        },
      } as never,
    },
    {
      pathExists: () => true,
      isGitRepo: () => true,
      createLogReporter: () => ({ start() {}, append() {}, stop: async () => {} }),
      readHistoryFile: async () => '### Summary\nDone',
      createRunnerFactory: () => () => ({
        run: async (opts) => {
          runnerSignal = opts.signal;
          started();
          return new Promise<RunResult>((resolve) => {
            finish = resolve;
          });
        },
      }),
    },
  );
  const pending = handler(trigger, controller.signal);
  await running;
  controller.abort();
  try {
    assert.equal(runnerSignal?.aborted, true);
  } finally {
    finish({ exitCode: 1, cancelled: true });
    await pending;
  }
  // 종료로 멈춘 실행은 사용자 취소로 보고하지 않는다.
  assert.deepEqual(statuses.at(-1), {
    status: 'CANCELLED',
    message: 'Runner stopped because AgentRunner shut down or restarted',
  });
});

// 트리거 값이 없고 엔진별 기본값도 없는 기존 시나리오는 config 값을 그대로 쓰던 동작을 유지해야 한다.
test('createTriggerHandler passes the resolved idle timeout to the runner and logs its source', async () => {
  const runnerIdleTimeouts: number[] = [];
  const idleTimeoutLogs: Array<Record<string, unknown>> = [];

  mock.method(logger, 'info', (message: string, meta?: Record<string, unknown>) => {
    if (message === 'Resolved runner idle timeout' && meta) {
      idleTimeoutLogs.push(meta);
    }
  });

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async () => {},
    updateTriggerStatus: async () => {},
  };

  const runner: Runner = {
    run: async (input) => {
      runnerIdleTimeouts.push(input.idleTimeoutMs);
      return { exitCode: 0 };
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 1_800_000,
        isConfiguredIdleTimeoutExplicit: false,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => runner,
      createLogReporter: () => ({ start: () => {}, append: () => {}, stop: async () => {} }),
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  // CODEX는 엔진별 기본값이 없으므로 전역 기본값으로 떨어진다.
  await handler({ ...trigger, idleTimeoutMs: null });
  // CLAUDE_CODE는 엔진별 기본값을 가지므로 그 축에서 값이 온다.
  await handler({ ...trigger, runnerType: 'CLAUDE_CODE', idleTimeoutMs: null });
  // 태스크 라벨이 실린 실행은 다른 어떤 축보다 앞선다.
  await handler({ ...trigger, runnerType: 'CLAUDE_CODE', idleTimeoutMs: 5_400_000 });

  assert.deepEqual(runnerIdleTimeouts, [1_800_000, 1_800_000, 5_400_000]);
  assert.deepEqual(
    idleTimeoutLogs.map((meta) => ({ source: meta.source, idleTimeoutMs: meta.idleTimeoutMs })),
    [
      { source: 'globalDefault', idleTimeoutMs: 1_800_000 },
      { source: 'runnerDefault', idleTimeoutMs: 1_800_000 },
      { source: 'trigger', idleTimeoutMs: 5_400_000 },
    ],
  );
});

test('trigger handler는 새 엔진 effort를 보존하고 fastMode와 미지원 effort만 경고한다', async () => {
  const runnerInputs: Array<{ effort?: string | null; fastMode?: boolean | null; model?: string | null }> = [];
  const warnings: string[] = [];
  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async () => {},
    updateTriggerStatus: async () => {},
  };
  const runner: Runner = {
    run: async (input) => {
      runnerInputs.push(input);
      return { exitCode: 0 };
    },
  };
  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 1_800_000,
        isConfiguredIdleTimeoutExplicit: false,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => runner,
      createLogReporter: () => ({
        start: () => {},
        append: (_level: string, message: string) => {
          warnings.push(message);
        },
        stop: async () => {},
      }),
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  for (const runnerType of ['OPENCODE', 'COPILOT_CLI', 'OMP', 'ANTIGRAVITY', 'GROK_BUILD'] as const) {
    for (const effort of ['high', 'low', null]) {
      await handler({ ...trigger, runnerType, model: 'selected-model', effort, fastMode: true });
      const input = runnerInputs.at(-1);
      assert.equal(input?.effort, effort);
      assert.equal(input?.model, 'selected-model');
      assert.equal(input?.fastMode, false);
    }
  }
  assert.equal(
    warnings.some((message) => message.includes('requested effort')),
    false,
  );
  assert.ok(warnings.some((message) => message.includes('Fast mode')));
  for (const runnerType of ['KIRO_CLI', 'KIMI_CLI', 'CURSOR_CLI', 'AMP'] as const) {
    await handler({ ...trigger, runnerType, effort: 'high' });
    assert.equal(runnerInputs.at(-1)?.effort, null);
    assert.ok(warnings.some((message) => message.includes(`Effort level is not supported by runner ${runnerType}`)));
  }
});

test('createTriggerHandler runs the runner, reports history, and marks success', async () => {
  const tokenUsage = { ...emptyTokenUsage('CLAUDE_CODE'), status: 'PARTIAL' as const, inputTokens: 123 };
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const logEntries: Array<{ level: string; message: string; category?: string; toolName?: string }> = [];
  const discoveredAuthPaths: string[] = [];
  const runnerInputs: Array<{ prompt: string; authPath: string | null }> = [];

  const client = {
    fetchTriggerRuntime: async (...args: unknown[]) => {
      clientCalls.push({ method: 'fetchTriggerRuntime', args });
      return runtime;
    },
    isTriggerCancelRequested: async (...args: unknown[]) => {
      clientCalls.push({ method: 'isTriggerCancelRequested', args });
      return false;
    },
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const runner: Runner = {
    run: async (input) => {
      runnerInputs.push({ prompt: input.prompt, authPath: input.authPath });
      input.onStdoutChunk?.('stdout', 'TEXT');
      input.onStderrChunk?.('stderr', 'STDERR');
      return { exitCode: 0, tokenUsage };
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
      onAuthPathDiscovered: (authPath) => {
        discoveredAuthPaths.push(authPath);
      },
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => runner,
      createLogReporter: () => ({
        start: () => {
          logEntries.push({ level: 'START', message: 'started' });
        },
        append: (level, message, category, toolName) => {
          logEntries.push({ level, message, category, toolName });
        },
        stop: async () => {
          logEntries.push({ level: 'STOP', message: 'stopped' });
        },
      }),
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: '/auth/path/.agentteams/runner/history/parent-1.md',
      }),
    },
  );

  await handler(trigger);

  assert.deepEqual(clientCalls.at(-1)?.args[3], tokenUsage);
  assert.deepEqual(discoveredAuthPaths, ['/auth/path']);
  assert.equal(runnerInputs.length, 1);
  assert.equal(
    runnerInputs[0]?.prompt,
    'API runner prompt\n- History path: /auth/path/.agentteams/runner/history/trigger-1.md\n- Previous history path: /auth/path/.agentteams/runner/history/parent-1.md',
  );
  assert.equal(
    logEntries.some((entry) => entry.level === 'INFO' && entry.category === 'TEXT' && entry.message.includes('stdout')),
    true,
  );
  assert.equal(
    logEntries.some(
      (entry) => entry.level === 'WARN' && entry.category === 'STDERR' && entry.message.includes('stderr'),
    ),
    true,
  );
  assert.deepEqual(
    clientCalls.map((entry) => entry.method),
    ['fetchTriggerRuntime', 'isTriggerCancelRequested', 'updateTriggerHistory', 'updateTriggerStatus'],
  );
  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), ['trigger-1', 'DONE', undefined]);
});

test('createTriggerHandler reports the canonical checkout identity for the main checkout', async () => {
  // 서버는 러너 파일시스템을 볼 수 없어 authPath 문자열만으로는 심링크 별칭을 풀 수 없다.
  // 러너가 realpath 해시를 보고해야 서로 다른 체크아웃의 실행이 병렬로 시작될 수 있다.
  const checkoutReports: Array<{ agentConfigId: string; checkoutKey: string }> = [];
  const runner: Runner = { run: async () => ({ exitCode: 0 }) };

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async () => {},
    updateTriggerStatus: async () => {},
    reportCheckout: async (agentConfigId: string, checkoutKey: string) => {
      checkoutReports.push({ agentConfigId, checkoutKey });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      // 심링크를 따라간 실제 경로. 보고되는 해시는 원본이 아니라 이 값에서 나와야 한다.
      realpath: () => '/real/auth/path',
      createRunnerFactory: () => () => runner,
      createLogReporter: () => ({ start: () => {}, append: () => {}, stop: async () => {} }),
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler(trigger);

  assert.deepEqual(checkoutReports, [{ agentConfigId: 'agent-1', checkoutKey: computeLocalKey('/real/auth/path') }]);
});

test('createTriggerHandler keeps running when the checkout identity cannot be resolved or reported', async () => {
  // 보고 실패는 실행을 막지 않는다 — 서버는 미보고를 "모름 = 직렬화"(안전 방향)로 처리한다.
  const statuses: string[] = [];
  const runner: Runner = { run: async () => ({ exitCode: 0 }) };

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async () => {},
    updateTriggerStatus: async (_id: string, status: string) => {
      statuses.push(status);
    },
    reportCheckout: async () => {
      throw new Error('network down');
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      realpath: () => {
        throw new Error('ENOENT');
      },
      createRunnerFactory: () => () => runner,
      createLogReporter: () => ({ start: () => {}, append: () => {}, stop: async () => {} }),
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler(trigger);

  assert.deepEqual(statuses, ['DONE']);
});

test('createTriggerHandler reuses a discovered worktree without managed create/remove lifecycle', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const runnerInputs: Array<{ authPath: string | null }> = [];
  let createWorktreeCalls = 0;

  const discoveredRuntime: TriggerRuntime = {
    ...runtime,
    useWorktree: true,
    repositoryRemoteUrl: 'https://example.com/acme/repo.git',
    discoveredWorktreeLocalKey: computeLocalKey('/discovered/wt'),
  };

  const client = {
    fetchTriggerRuntime: async () => discoveredRuntime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
    reportWorktreeStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'reportWorktreeStatus', args });
    },
  };

  const runner: Runner = {
    run: async (input) => {
      runnerInputs.push({ authPath: input.authPath });
      return { exitCode: 0 };
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      createRunnerFactory: () => () => runner,
      createLogReporter: () => ({ start: () => {}, append: () => {}, stop: async () => {} }),
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/discovered/wt/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: '/discovered/wt/.agentteams/runner/history/parent-1.md',
      }),
      resolveDiscoveredWorktreePath: () => '/discovered/wt',
      pathExists: () => true,
      isGitRepo: () => true,
      realpath: (path) => path,
      resolveRepositoryOrigin: () => 'example.com/acme/repo',
      createWorktree: () => {
        createWorktreeCalls += 1;
        return '/should/not/be/called';
      },
    },
  );

  await handler(trigger);

  // discovered 실행은 managed worktree 생성/제거 lifecycle을 타지 않는다.
  assert.equal(createWorktreeCalls, 0);
  // runner cwd는 매핑된 discovered 경로.
  assert.equal(runnerInputs[0]?.authPath, '/discovered/wt');
  // managed worktree 상태(reportWorktreeStatus)는 호출되지 않는다(외부 소유권 보존).
  assert.equal(
    clientCalls.some((c) => c.method === 'reportWorktreeStatus'),
    false,
  );
  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), ['trigger-1', 'DONE', undefined]);
});

test('createTriggerHandler rejects a reused path whose repository origin no longer matches runtime identity', async () => {
  let runnerRan = false;
  const statusCalls: unknown[][] = [];
  const discoveredRuntime: TriggerRuntime = {
    ...runtime,
    useWorktree: true,
    repositoryRemoteUrl: 'https://example.com/expected/repo.git',
    discoveredWorktreeLocalKey: computeLocalKey('/discovered/reused'),
  };
  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: {
        fetchTriggerRuntime: async () => discoveredRuntime,
        isTriggerCancelRequested: async () => false,
        updateTriggerHistory: async () => undefined,
        updateTriggerStatus: async (...args: unknown[]) => {
          statusCalls.push(args);
        },
      } as never,
    },
    {
      createRunnerFactory: () => () => ({
        run: async () => {
          runnerRan = true;
          return { exitCode: 0 };
        },
      }),
      createLogReporter: () => ({ start: () => {}, append: () => {}, stop: async () => {} }),
      resolveDiscoveredWorktreePath: () => '/discovered/reused',
      realpath: (path) => path,
      pathExists: () => true,
      isGitRepo: () => true,
      resolveRepositoryOrigin: () => 'example.com/other/repo',
      readHistoryFile: async () => '',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/discovered/reused/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });
  assert.equal(runnerRan, false);
  assert.equal(statusCalls.at(-1)?.[1], 'FAILED');
});

test('createTriggerHandler fails before starting the runner when a discovered worktree is missing', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  let runnerRan = false;
  let createWorktreeCalls = 0;

  const discoveredRuntime: TriggerRuntime = {
    ...runtime,
    useWorktree: true,
    discoveredWorktreeLocalKey: 'gone-key',
  };

  const client = {
    fetchTriggerRuntime: async () => discoveredRuntime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const runner: Runner = {
    run: async () => {
      runnerRan = true;
      return { exitCode: 0 };
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      createRunnerFactory: () => () => runner,
      createLogReporter: () => ({ start: () => {}, append: () => {}, stop: async () => {} }),
      resolveDiscoveredWorktreePath: () => null, // 매핑 부재 → MISSING
      pathExists: () => false,
      isGitRepo: () => false,
      createWorktree: () => {
        createWorktreeCalls += 1;
        return '/should/not/be/called';
      },
    },
  );

  await handler(trigger);

  // Runner CLI를 시작하지 않고, managed 생성도 하지 않으며, FAILED로 보고한다.
  assert.equal(runnerRan, false);
  assert.equal(createWorktreeCalls, 0);
  const lastStatus = clientCalls.filter((c) => c.method === 'updateTriggerStatus').at(-1);
  assert.equal((lastStatus?.args as unknown[])[1], 'FAILED');
});

test('createTriggerHandler preserves the local history file and still marks success when history upload fails', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const writeHistoryCalls: Array<{ path: string; content: string }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
      // 서버가 보고를 거부하는 상황(예: 공유 러너 404, 일시적 네트워크 오류)을 모사.
      throw new Error('Failed to update trigger history (404)');
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async () => ({ exitCode: 0, outputText: '{"type":"result"}' }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      // 러너가 정상 히스토리 파일을 작성한 상태(Questions 섹션 포함 → 정규화 없음).
      readHistoryFile: async () => '### Summary\n- done\n\n### Questions for User\nNone',
      writeHistoryFile: async (path, content) => {
        writeHistoryCalls.push({ path, content });
      },
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler(trigger);

  // 업로드는 1회 시도됐고(실패), 핵심: 좋은 히스토리 파일을 stdout 폴백으로 덮어쓰지 않는다.
  assert.equal(clientCalls.filter((entry) => entry.method === 'updateTriggerHistory').length, 1);
  assert.deepEqual(writeHistoryCalls, []);
  // 업로드 실패가 러너 성공을 뒤집지 않고 DONE으로 보고된다(FAILED 아님).
  const statusCall = clientCalls.find((entry) => entry.method === 'updateTriggerStatus');
  assert.deepEqual(statusCall?.args.slice(0, 3), ['trigger-1', 'DONE', undefined]);
});

test('createTriggerHandler flags NEEDS_REVIEW when the runner exits 0 without writing a history file', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const writeHistoryCalls: Array<{ path: string; content: string }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async () => ({ exitCode: 0, outputText: 'The final summary.' }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      // 러너가 필수 히스토리 파일을 남기지 않은 상태(파일 없음 → 읽기 실패).
      readHistoryFile: async () => {
        throw new Error('ENOENT: no such file');
      },
      writeHistoryFile: async (path, content) => {
        writeHistoryCalls.push({ path, content });
      },
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler(trigger);

  // 캡처한 출력이 폴백 히스토리로 로컬 기록 + 서버 업로드되며, "completed successfully"라고 단정하지 않는다.
  assert.equal(writeHistoryCalls.length, 1);
  assert.match(writeHistoryCalls[0]?.content ?? '', /exited without writing the required history file/);
  const uploadCall = clientCalls.find((entry) => entry.method === 'updateTriggerHistory');
  assert.match(String(uploadCall?.args?.[1] ?? ''), /exited without writing the required history file/);
  // 핵심: exitCode 0이어도 산출물이 없으면 DONE이 아니라 NEEDS_REVIEW로 강등된다.
  const statusCall = clientCalls.find((entry) => entry.method === 'updateTriggerStatus');
  assert.deepEqual(statusCall?.args.slice(0, 3), ['trigger-1', 'NEEDS_REVIEW', undefined]);
});

test('createTriggerHandler strips a UTF-8 BOM before reporting history to the database', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const logEntries: Array<{ level: string; message: string }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async () => ({ exitCode: 0 }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: (level, message) => {
          logEntries.push({ level, message });
        },
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '\uFEFF### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: '/auth/path/.agentteams/runner/history/parent-1.md',
      }),
    },
  );

  await handler(trigger);

  // BOM stripped, and the missing Questions for User section is appended by normalization
  assert.deepEqual(clientCalls.at(0)?.args, ['trigger-1', '### Summary\n- done\n\n### Questions for User\nNone']);
  // observation signal: normalization is surfaced to the trigger log (web UI logs tab)
  assert.ok(logEntries.some((entry) => entry.level === 'WARN' && entry.message.includes('Questions for User')));
});

test('createTriggerHandler keeps history unchanged when the Questions for User section exists', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const logEntries: Array<{ level: string; message: string }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const historyWithQuestions = '### Summary\n- done\n\n### Questions for User\n- Should we ship this now?';

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async () => ({ exitCode: 0 }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: (level, message) => {
          logEntries.push({ level, message });
        },
        stop: async () => undefined,
      }),
      readHistoryFile: async () => historyWithQuestions,
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: '/auth/path/.agentteams/runner/history/parent-1.md',
      }),
    },
  );

  await handler(trigger);

  assert.deepEqual(clientCalls.at(0)?.args, ['trigger-1', historyWithQuestions]);
  // no normalization → no observation warning
  assert.ok(!logEntries.some((entry) => entry.message.includes('Questions for User')));
});

test('createTriggerHandler restores parent history from server-side coaction content', async () => {
  const runnerInputs: Array<{ prompt: string; authPath: string | null }> = [];
  const writtenFiles: Array<{ path: string; content: string }> = [];

  const client = {
    fetchTriggerRuntime: async () => ({
      ...runtime,
      parentHistoryMarkdown: '### Summary\n- restored from coaction\n',
    }),
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async () => undefined,
    updateTriggerStatus: async () => undefined,
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async (input) => {
          runnerInputs.push({ prompt: input.prompt, authPath: input.authPath });
          return { exitCode: 0 } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async (path) => {
        if (String(path).endsWith('parent-1.md')) {
          throw new Error('ENOENT');
        }
        return '### Summary\n- current\n';
      },
      writeHistoryFile: async (path, content) => {
        writtenFiles.push({ path, content });
      },
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: '/auth/path/.agentteams/runner/history/parent-1.md',
      }),
    },
  );

  await handler(trigger);

  assert.equal(runnerInputs.length, 1);
  assert.deepEqual(writtenFiles, [
    {
      path: '/auth/path/.agentteams/runner/history/parent-1.md',
      content: '### Summary\n- restored from coaction',
    },
  ]);
});

test('createTriggerHandler strips a UTF-8 BOM before restoring parent history from the server', async () => {
  const writtenFiles: Array<{ path: string; content: string }> = [];

  const client = {
    fetchTriggerRuntime: async () => ({
      ...runtime,
      parentHistoryMarkdown: '\uFEFF### Summary\n- restored from coaction\n',
    }),
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async () => undefined,
    updateTriggerStatus: async () => undefined,
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async () => ({ exitCode: 0 }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '### Summary\n- current\n',
      writeHistoryFile: async (path, content) => {
        writtenFiles.push({ path, content });
      },
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: '/auth/path/.agentteams/runner/history/parent-1.md',
      }),
    },
  );

  await handler(trigger);

  assert.deepEqual(writtenFiles, [
    {
      path: '/auth/path/.agentteams/runner/history/parent-1.md',
      content: '### Summary\n- restored from coaction',
    },
  ]);
});

test('createTriggerHandler overwrites existing parent history with server cumulative context', async () => {
  const writtenFiles: Array<{ path: string; content: string }> = [];

  const client = {
    fetchTriggerRuntime: async () => ({
      ...runtime,
      parentHistoryMarkdown: '### Summary\n- cumulative from server\n',
    }),
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async () => undefined,
    updateTriggerStatus: async () => undefined,
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async () => ({ exitCode: 0 }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '### Summary\n- stale local parent history\n',
      writeHistoryFile: async (path, content) => {
        writtenFiles.push({ path, content });
      },
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: '/auth/path/.agentteams/runner/history/parent-1.md',
      }),
    },
  );

  await handler(trigger);

  assert.deepEqual(writtenFiles, [
    {
      path: '/auth/path/.agentteams/runner/history/parent-1.md',
      content: '### Summary\n- cumulative from server',
    },
  ]);
});

test('createTriggerHandler reports runner failures and falls back to last output', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async () => ({ exitCode: 1, lastOutput: 'last output' }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), ['trigger-1', 'FAILED', 'last output']);
});

test('createTriggerHandler reports the explicit runner error before last output', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async () =>
          ({
            exitCode: 1,
            lastOutput: 'general output',
            errorMessage: 'specific runner error',
          }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), ['trigger-1', 'FAILED', 'specific runner error']);
});

test('createTriggerHandler: 파싱된 RESULT 실패 원문이 stderr 마지막 줄보다 우선한다', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async (opts) => {
          // 구조화 로그 파서가 만든 RESULT 청크. 마지막 원인 있는 값이 사유로 승격돼야 한다.
          opts.onStdoutChunk?.('[Result] Failed: first failure', 'RESULT');
          opts.onStdoutChunk?.('[Result] Completed in 3s', 'RESULT');
          opts.onStdoutChunk?.("[Result] Failed: The 'gpt-5' model is not supported", 'RESULT');
          return {
            exitCode: 1,
            lastOutput: 'general output',
            errorMessage: 'Reading additional input from stdin...',
          } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), [
    'trigger-1',
    'FAILED',
    "[Result] Failed: The 'gpt-5' model is not supported",
  ]);
});

test('createTriggerHandler: 원인 없는 RESULT 마커면 stderr 마지막 줄을 유지한다', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async (opts) => {
          opts.onStdoutChunk?.('[Result] Failed (12s, 3 files changed)', 'RESULT');
          return {
            exitCode: 1,
            lastOutput: 'general output',
            errorMessage: 'Reading additional input from stdin...',
          } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), [
    'trigger-1',
    'FAILED',
    'Reading additional input from stdin...',
  ]);
});

test('createTriggerHandler: fail-safe 타임아웃 문구는 그 전에 나온 RESULT 원문으로 덮이지 않는다', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async (opts) => {
          // 원인 있는 RESULT를 한 번 낸 뒤 프로세스가 걸려 fail-safe 워치독에 죽은 경우.
          // 러너는 `idleTimedOut`을 세우지 않고 `timedOut`만 true로 돌려준다.
          opts.onStdoutChunk?.("[Result] Failed: The 'gpt-5' model is not supported", 'RESULT');
          return {
            exitCode: 1,
            timedOut: true,
            lastOutput: 'general output',
            errorMessage: 'Runner fail-safe timed out after 6h',
          } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), [
    'trigger-1',
    'FAILED',
    'Runner fail-safe timed out after 6h',
  ]);
});

test('createTriggerHandler fails without running the runner when worktree creation fails', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const runnerInputs: Array<{ authPath: string | null }> = [];
  const worktreeRuntime: TriggerRuntime = {
    ...runtime,
    useWorktree: true,
    baseBranch: 'dev',
    worktreeId: 'worktree-1',
  };

  const client = {
    fetchTriggerRuntime: async () => worktreeRuntime,
    isTriggerCancelRequested: async (...args: unknown[]) => {
      clientCalls.push({ method: 'isTriggerCancelRequested', args });
      return false;
    },
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
    reportWorktreeStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'reportWorktreeStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async (input) => {
          runnerInputs.push({ authPath: input.authPath });
          return { exitCode: 0 } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      isGitRepo: () => true,
      createWorktree: () => {
        throw new Error('git worktree add failed');
      },
      readHistoryFile: async () => '',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, useWorktree: true, baseBranch: 'dev', worktreeId: 'worktree-1', parentTriggerId: null });

  assert.deepEqual(runnerInputs, []);
  assert.deepEqual(clientCalls.at(0)?.args, ['trigger-1', 'FAILED', 'git worktree add failed']);
  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), ['trigger-1', 'FAILED', 'git worktree add failed']);
  assert.equal(
    clientCalls.some((entry) => entry.method === 'isTriggerCancelRequested'),
    false,
  );
});

test('createTriggerHandler fails without running the runner when worktree authPath is not a git repo', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const runnerInputs: Array<{ authPath: string | null }> = [];
  const worktreeRuntime: TriggerRuntime = {
    ...runtime,
    useWorktree: true,
    baseBranch: 'dev',
    worktreeId: 'worktree-1',
  };

  const client = {
    fetchTriggerRuntime: async () => worktreeRuntime,
    isTriggerCancelRequested: async (...args: unknown[]) => {
      clientCalls.push({ method: 'isTriggerCancelRequested', args });
      return false;
    },
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
    reportWorktreeStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'reportWorktreeStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async (input) => {
          runnerInputs.push({ authPath: input.authPath });
          return { exitCode: 0 } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      isGitRepo: () => false,
      readHistoryFile: async () => '',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, useWorktree: true, baseBranch: 'dev', worktreeId: 'worktree-1', parentTriggerId: null });

  assert.deepEqual(runnerInputs, []);
  assert.deepEqual(clientCalls.at(0)?.args, ['trigger-1', 'FAILED', 'Not a git repository: /auth/path']);
  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), ['trigger-1', 'FAILED', 'Not a git repository: /auth/path']);
  assert.equal(
    clientCalls.some((entry) => entry.method === 'isTriggerCancelRequested'),
    false,
  );
});

test('createTriggerHandler resolves a member repo via remoteUrl when worktree authPath is not a git repo', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const runnerInputs: Array<{ authPath: string | null }> = [];
  const createWorktreeCalls: string[] = [];
  const resolveCalls: Array<{ authPath: string; remoteUrl: string | null }> = [];
  const discoveredAuthPaths: string[] = [];
  const worktreeRuntime: TriggerRuntime = {
    ...runtime,
    useWorktree: true,
    repositoryId: 'repo-1',
    repositoryRemoteUrl: 'https://github.com/rlarua/kma-ui.git',
    baseBranch: 'dev',
    worktreeId: 'worktree-1',
  };

  const client = {
    fetchTriggerRuntime: async () => worktreeRuntime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
    reportWorktreeStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'reportWorktreeStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
      onAuthPathDiscovered: (authPath) => {
        discoveredAuthPaths.push(authPath);
      },
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async (input) => {
          runnerInputs.push({ authPath: input.authPath });
          return { exitCode: 0 } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      isGitRepo: () => false,
      resolveWorktreeAuthPath: (authPath, remoteUrl) => {
        resolveCalls.push({ authPath, remoteUrl });
        return { path: '/auth/path/kma-ui' };
      },
      createWorktree: (authPath) => {
        createWorktreeCalls.push(authPath);
        return '/auth/path/.kma-ui-worktrees/wt-worktree-1';
      },
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.kma-ui-worktrees/wt-worktree-1/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, useWorktree: true, baseBranch: 'dev', worktreeId: 'worktree-1', parentTriggerId: null });

  assert.deepEqual(resolveCalls, [{ authPath: '/auth/path', remoteUrl: 'https://github.com/rlarua/kma-ui.git' }]);
  // 제거 lifecycle 계약: poller가 worktree 제거 경로를 찾을 수 있도록
  // 해석된 멤버 repo 경로도 authPath로 등록되어야 한다.
  assert.deepEqual(discoveredAuthPaths, ['/auth/path', '/auth/path/kma-ui']);
  assert.deepEqual(createWorktreeCalls, ['/auth/path/kma-ui']);
  assert.deepEqual(runnerInputs, [{ authPath: '/auth/path/.kma-ui-worktrees/wt-worktree-1' }]);
  assert.deepEqual(clientCalls.find((entry) => entry.method === 'reportWorktreeStatus')?.args, ['trigger-1', 'ACTIVE']);
  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), ['trigger-1', 'DONE', undefined]);
});

test('createTriggerHandler fails without running the runner when member repo resolution fails', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const runnerInputs: Array<{ authPath: string | null }> = [];
  const resolutionError =
    'Worktree requested but no member repository under /auth/path has an origin remote matching ' +
    'https://github.com/rlarua/kma-ui.git. Turn off the runner box (worktree) option and request the run again.';
  const worktreeRuntime: TriggerRuntime = {
    ...runtime,
    useWorktree: true,
    repositoryId: 'repo-1',
    repositoryRemoteUrl: 'https://github.com/rlarua/kma-ui.git',
    baseBranch: 'dev',
    worktreeId: 'worktree-1',
  };

  const client = {
    fetchTriggerRuntime: async () => worktreeRuntime,
    isTriggerCancelRequested: async (...args: unknown[]) => {
      clientCalls.push({ method: 'isTriggerCancelRequested', args });
      return false;
    },
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
    reportWorktreeStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'reportWorktreeStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async (input) => {
          runnerInputs.push({ authPath: input.authPath });
          return { exitCode: 0 } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      isGitRepo: () => false,
      resolveWorktreeAuthPath: () => ({ error: resolutionError }),
      readHistoryFile: async () => '',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, useWorktree: true, baseBranch: 'dev', worktreeId: 'worktree-1', parentTriggerId: null });

  assert.deepEqual(runnerInputs, []);
  assert.deepEqual(clientCalls.at(0)?.args, ['trigger-1', 'FAILED', resolutionError]);
  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), ['trigger-1', 'FAILED', resolutionError]);
  assert.equal(
    clientCalls.some((entry) => entry.method === 'isTriggerCancelRequested'),
    false,
  );
});

// handler↔poller lifecycle 계약 테스트(실제 git): 비-git 루트에서 멤버 repo 해석으로
// 생성한 워크트리는 이후 REMOVE_REQUESTED 처리 시 실제 디렉터리와 worktree/* 브랜치가
// 삭제되어야 한다. 해석 경로가 authPath로 등록되지 않으면 poller가 경로를 못 찾은 채
// REMOVED로 보고하는 회귀를 막는다.
test('worktrees created via member repo resolution are removed by the poller lifecycle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'trigger-handler-lifecycle-'));
  try {
    // .invalid TLD는 DNS가 즉시 실패해 removeWorktree의 원격 브랜치 정리(ls-remote)가
    // 네트워크 대기 없이 스킵된다.
    const memberRepo = join(root, 'kma-ui');
    execFileSync('git', ['init', memberRepo], { stdio: 'pipe' });
    execFileSync('git', ['-C', memberRepo, 'config', 'user.email', 'test@test.com'], { stdio: 'pipe' });
    execFileSync('git', ['-C', memberRepo, 'config', 'user.name', 'Test'], { stdio: 'pipe' });
    execFileSync('git', ['-C', memberRepo, 'commit', '--allow-empty', '-m', 'initial'], { stdio: 'pipe' });
    execFileSync('git', ['-C', memberRepo, 'remote', 'add', 'origin', 'git@git.invalid:team/kma-ui.git'], {
      stdio: 'pipe',
    });

    const discoveredAuthPaths: string[] = [];
    const handlerWorktreeReports: Array<{ triggerId: string; status: string }> = [];

    const client = {
      fetchTriggerRuntime: async () => ({
        ...runtime,
        authPath: root,
        useWorktree: true,
        repositoryId: 'repo-1',
        repositoryRemoteUrl: 'https://git.invalid/team/kma-ui.git',
        baseBranch: null,
        worktreeId: 'lifecycle-1',
      }),
      isTriggerCancelRequested: async () => false,
      updateTriggerHistory: async () => undefined,
      updateTriggerStatus: async () => undefined,
      reportWorktreeStatus: async (triggerId: string, status: string) => {
        handlerWorktreeReports.push({ triggerId, status });
      },
    };

    // isGitRepo/resolveWorktreeAuthPath/createWorktree는 주입하지 않는다 — 실제 구현이
    // 멤버 repo를 해석하고 진짜 git worktree를 만들어야 lifecycle이 검증된다.
    const handler = createTriggerHandler(
      {
        config: {
          daemonToken: 'daemon-token',
          apiUrl: 'https://api.example',
          pollingIntervalMs: 5000,
          maxPollingIntervalMs: 120_000,
          timeoutMs: 1500,
          idleTimeoutMs: 500,
          runnerCmd: 'opencode',
          preventSleepWhileBusy: false,
        },
        client: client as never,
        onAuthPathDiscovered: (authPath) => {
          discoveredAuthPaths.push(authPath);
        },
      },
      {
        pathExists: () => true,
        createRunnerFactory: () => () => ({
          run: async () => ({ exitCode: 0 }) satisfies RunResult,
        }),
        createLogReporter: () => ({
          start: () => undefined,
          append: () => undefined,
          stop: async () => undefined,
        }),
        readHistoryFile: async () => '### Summary\n- done\n',
        resolveRunnerHistoryPaths: () => ({
          currentHistoryPath: join(root, 'history.md'),
          parentHistoryPath: null,
        }),
      },
    );

    await handler({
      ...trigger,
      useWorktree: true,
      baseBranch: null,
      worktreeId: 'lifecycle-1',
      parentTriggerId: null,
    });

    const worktreePath = join(root, '.kma-ui-worktrees', 'wt-lifecycle-1');
    assert.equal(existsSync(worktreePath), true);
    assert.equal(discoveredAuthPaths.includes(memberRepo), true);
    assert.deepEqual(handlerWorktreeReports, [{ triggerId: 'trigger-1', status: 'ACTIVE' }]);

    // 데몬 재시작 후 poller가 persist된 auth path들로 제거 요청을 처리하는 상황.
    const pollerReports: Array<{ triggerId: string; status: string; worktreeError?: string }> = [];
    const removalTrigger: DaemonTrigger = {
      ...trigger,
      id: 'trigger-1',
      useWorktree: true,
      worktreeId: 'lifecycle-1',
      worktreeStatus: 'REMOVE_REQUESTED',
      parentTriggerId: null,
    };

    let keepAliveResolve: (() => void) | null = null;
    const pollingPromise = startPolling(
      {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      () => async () => undefined,
      {
        createClient: () =>
          ({
            fetchPollState: async () => ({
              data: {
                orphanedCancelRequestedTriggerIds: [],
                pendingWorktreeRemovals: [removalTrigger],
                pendingTrigger: null,
              },
            }),
            claimTrigger: async () => ({ ok: true, conflict: false }),
            updateTriggerStatus: async () => undefined,
            reportWorktreeStatus: async (triggerId: string, status: string, worktreeError?: string) => {
              pollerReports.push({ triggerId, status, worktreeError });
            },
            notifyUpdate: async () => undefined,
            ackRestartRequest: async () => undefined,
          }) as never,
        runCleanup: async () => undefined,
        runConventionSync: async () => undefined,
        setTimeout: (() => ({ ref() {}, unref() {} }) as unknown as NodeJS.Timeout) as unknown as typeof setTimeout,
        clearTimeout: (() => undefined) as typeof clearTimeout,
        processOn: (() => undefined) as (event: NodeJS.Signals, listener: () => void) => void,
        processExit: (() => {
          throw new Error('should not exit');
        }) as (code: number) => never,
        now: () => 0,
        loadAuthPaths: () => [...discoveredAuthPaths],
        saveAuthPath: () => '/tmp/auth-paths.json',
        keepAlive: () =>
          new Promise<void>((resolve) => {
            keepAliveResolve = resolve;
          }),
      },
    );

    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(pollerReports, [{ triggerId: 'trigger-1', status: 'REMOVED', worktreeError: undefined }]);
    assert.equal(existsSync(worktreePath), false);
    const branches = execFileSync('git', ['-C', memberRepo, 'branch', '--list', 'worktree/lifecycle-1'], {
      encoding: 'utf8',
    });
    assert.equal(branches.trim(), '');

    const resolveKeepAlive =
      keepAliveResolve ??
      (() => {
        throw new Error('keepAlive resolver was not registered');
      });
    resolveKeepAlive();
    await pollingPromise;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('createTriggerHandler downgrades an idle-timeout to NEEDS_REVIEW when a history file was uploaded', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async () =>
          ({
            exitCode: 1,
            idleTimedOut: true,
            lastOutput: 'idle',
            errorMessage: 'Runner idle timed out after 10m of no output',
          }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '### Summary\n- done\n\n### Questions for User\nNone',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  // 히스토리 파일이 업로드됐으므로 hard-FAIL이 아니라 NEEDS_REVIEW로 강등되고, 빨간 Error 배너가
  // 뜨지 않도록 errorMessage는 비운다.
  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), ['trigger-1', 'NEEDS_REVIEW', undefined]);
});

test('createTriggerHandler keeps an idle-timeout as FAILED when no history file was produced', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        // idle 타임아웃이지만 히스토리 파일도, stdout 폴백도 없으면 작업 완료를 보장할 수 없어 FAILED 유지.
        run: async () =>
          ({
            exitCode: 1,
            idleTimedOut: true,
            lastOutput: 'idle',
            errorMessage: 'Runner idle timed out after 10m of no output',
          }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), [
    'trigger-1',
    'FAILED',
    'Runner idle timed out after 10m of no output',
  ]);
});

test('createTriggerHandler stores stdout as fallback history when the runner omits the history file', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const writtenFiles: Array<{ path: string; content: string }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async () =>
          ({
            exitCode: 0,
            outputText: 'agentrunner version 0.0.11',
          }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      writeHistoryFile: async (path, content) => {
        writtenFiles.push({ path, content });
      },
      readHistoryFile: async () => {
        throw new Error('ENOENT');
      },
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.deepEqual(
    clientCalls.map((entry) => entry.method),
    ['updateTriggerHistory', 'updateTriggerStatus'],
  );
  assert.equal(writtenFiles.length, 1);
  assert.equal(writtenFiles[0]?.path, '/auth/path/.agentteams/runner/history/trigger-1.md');
  assert.match(String(clientCalls[0]?.args[1]), /Agent output \(history file not written\)/);
  assert.match(String(clientCalls[0]?.args[1]), /agentrunner version 0\.0\.11/);
  // exitCode 0이라도 히스토리 파일이 없으면 DONE으로 단정하지 않고 NEEDS_REVIEW로 강등한다.
  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), ['trigger-1', 'NEEDS_REVIEW', undefined]);
});

test('createTriggerHandler truncates long agent output in fallback history', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const writtenFiles: Array<{ path: string; content: string }> = [];

  const longOutput = 'x'.repeat(9000);

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async () =>
          ({
            exitCode: 0,
            outputText: longOutput,
          }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      writeHistoryFile: async (path, content) => {
        writtenFiles.push({ path, content });
      },
      readHistoryFile: async () => {
        throw new Error('ENOENT');
      },
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  const fallbackContent = String(clientCalls[0]?.args[1]);
  assert.match(fallbackContent, /\*\(truncated\)\*/);
  assert.ok(fallbackContent.length < 9000, 'Fallback history should be truncated');
  assert.ok(
    fallbackContent.includes('x'.repeat(8000)),
    'Fallback history should retain output up to the 8,000 character limit',
  );
});

test('createTriggerHandler preserves fallback agent output within history limit', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const writtenFiles: Array<{ path: string; content: string }> = [];

  const output = 'x'.repeat(8000);

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async () =>
          ({
            exitCode: 0,
            outputText: output,
          }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      writeHistoryFile: async (path, content) => {
        writtenFiles.push({ path, content });
      },
      readHistoryFile: async () => {
        throw new Error('ENOENT');
      },
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  const fallbackContent = String(clientCalls[0]?.args[1]);
  assert.doesNotMatch(fallbackContent, /\*\(truncated\)\*/);
  assert.match(fallbackContent, new RegExp(`x{${output.length}}`));
});

test('createTriggerHandler cancels the runner when the server reports a cancel request', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async (...args: unknown[]) => {
      clientCalls.push({ method: 'isTriggerCancelRequested', args });
      return true;
    },
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async ({ signal }) => {
          await new Promise<void>((resolve) => {
            signal?.addEventListener('abort', () => resolve(), { once: true });
            if (signal?.aborted) {
              resolve();
            }
          });

          return {
            exitCode: 1,
            cancelled: true,
            errorMessage: 'Runner cancelled by user',
          } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '',
      cancelPollIntervalMs: 1,
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), ['trigger-1', 'CANCELLED', 'Runner cancelled by user']);
});

test('createTriggerHandler marks the trigger as failed when runtime loading throws', async () => {
  const errors: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  mock.method(logger, 'error', (message: string, meta?: Record<string, unknown>) => {
    errors.push({ message, meta });
  });

  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const client = {
    fetchTriggerRuntime: async () => {
      throw new Error('runtime boom');
    },
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.deepEqual(clientCalls.at(-1)?.args.slice(0, 3), ['trigger-1', 'FAILED', 'runtime boom']);
  assert.equal(
    errors.some((entry) => entry.message === 'Trigger handling failed'),
    true,
  );
});

// ---------------------------------------------------------------------------
// Pre-execution hook tests
// ---------------------------------------------------------------------------

const withTempDir = async (run: (dir: string) => Promise<void>): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), 'trigger-handler-hook-test-'));
  // 실행 전 작업 디렉터리 검증(checkRunnerWorkingDirectory)이 프로젝트 마커를 요구하므로,
  // 임시 워크스페이스도 실제 러너 워크스페이스와 같은 마커(트리거와 같은 projectId)를 갖춘다.
  await mkdir(join(dir, '.agentteams'), { recursive: true });
  await writeFile(
    join(dir, '.agentteams', 'config.json'),
    `${JSON.stringify({ projectId: runtime.projectId })}\n`,
    'utf8',
  );
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

test('createTriggerHandler passes the API-provided runner prompt unchanged', async () => {
  await withTempDir(async (dir) => {
    const runnerInputs: Array<{ prompt: string; authPath: string | null }> = [];

    const client = {
      fetchTriggerRuntime: async () => ({
        ...runtime,
        authPath: dir,
        runnerPrompt: 'Prompt generated by API\n\nDo exactly this.',
      }),
      isTriggerCancelRequested: async () => false,
      updateTriggerHistory: async () => undefined,
      updateTriggerStatus: async () => undefined,
    };

    const handler = createTriggerHandler(
      {
        config: {
          daemonToken: 'daemon-token',
          apiUrl: 'https://api.example',
          pollingIntervalMs: 5000,
          maxPollingIntervalMs: 120_000,
          timeoutMs: 1500,
          idleTimeoutMs: 500,
          runnerCmd: 'opencode',
          preventSleepWhileBusy: false,
        },
        client: client as never,
      },
      {
        createRunnerFactory: () => () => ({
          run: async (input) => {
            runnerInputs.push({ prompt: input.prompt, authPath: input.authPath });
            return { exitCode: 0 } satisfies RunResult;
          },
        }),
        createLogReporter: () => ({
          start: () => undefined,
          append: () => undefined,
          stop: async () => undefined,
        }),
        readHistoryFile: async () => '### Summary\n- done\n',
        resolveRunnerHistoryPaths: () => ({
          currentHistoryPath: join(dir, '.agentteams/runner/history/trigger-1.md'),
          parentHistoryPath: null,
        }),
      },
    );

    await handler({ ...trigger, parentTriggerId: null });

    assert.equal(runnerInputs.length, 1);
    assert.equal(runnerInputs[0]?.prompt, 'Prompt generated by API\n\nDo exactly this.');
  });
});

test('createTriggerHandler downloads attachments into the runner workspace and injects local paths', async () => {
  await withTempDir(async (dir) => {
    const runnerInputs: Array<{ prompt: string; authPath: string | null }> = [];
    const downloadedUrls: string[] = [];

    const client = {
      fetchTriggerRuntime: async () => ({
        ...runtime,
        authPath: dir,
        runnerPrompt: 'Use the attached file.',
        attachments: [
          {
            id: 'attachment-1',
            originalName: '../notes file.md',
            mimeType: 'text/markdown',
            size: 12,
            downloadUrl: 'https://storage.example/attachment-1',
            expiresInSeconds: 300,
          },
        ],
      }),
      isTriggerCancelRequested: async () => false,
      updateTriggerHistory: async () => undefined,
      updateTriggerStatus: async () => undefined,
    };

    const handler = createTriggerHandler(
      {
        config: {
          daemonToken: 'daemon-token',
          apiUrl: 'https://api.example',
          pollingIntervalMs: 5000,
          maxPollingIntervalMs: 120_000,
          timeoutMs: 1500,
          idleTimeoutMs: 500,
          runnerCmd: 'opencode',
          preventSleepWhileBusy: false,
        },
        client: client as never,
      },
      {
        createRunnerFactory: () => () => ({
          run: async (input) => {
            runnerInputs.push({ prompt: input.prompt, authPath: input.authPath });
            return { exitCode: 0 } satisfies RunResult;
          },
        }),
        createLogReporter: () => ({
          start: () => undefined,
          append: () => undefined,
          stop: async () => undefined,
        }),
        fetchAttachmentFile: async (downloadUrl) => {
          downloadedUrls.push(downloadUrl);
          return new TextEncoder().encode('hello world\n');
        },
        readHistoryFile: async () => '### Summary\n- done\n',
        resolveRunnerHistoryPaths: () => ({
          currentHistoryPath: join(dir, '.agentteams/runner/history/trigger-1.md'),
          parentHistoryPath: null,
        }),
      },
    );

    await handler({ ...trigger, parentTriggerId: null });

    assert.deepEqual(downloadedUrls, ['https://storage.example/attachment-1']);
    assert.equal(runnerInputs.length, 1);
    const prompt = runnerInputs[0]?.prompt ?? '';
    assert.match(prompt, /## Attached Files/);
    assert.match(prompt, /MIME type: text\/markdown/);
    assert.match(prompt, /Size: 12 bytes/);
    assert.match(prompt, /01-attachme-notes-file\.md/);
    assert.doesNotMatch(prompt, /https:\/\/storage\.example/);

    const localPathMatch = prompt.match(/Local path: (.+01-attachme-notes-file\.md)$/m);
    assert.ok(localPathMatch?.[1]);
    assert.equal(localPathMatch[1].startsWith(join(dir, '.agentteams', 'runner', 'attachments', 'trigger-1')), true);

    const attachmentDir = join(dir, '.agentteams', 'runner', 'attachments', 'trigger-1');
    await assert.rejects(stat(attachmentDir), /ENOENT/);
  });
});

test('createTriggerHandler removes the attachment directory after runner failure', async () => {
  await withTempDir(async (dir) => {
    const client = {
      fetchTriggerRuntime: async () => ({
        ...runtime,
        authPath: dir,
        runnerPrompt: 'Use the attached file.',
        attachments: [
          {
            id: 'attachment-1',
            originalName: 'notes.md',
            mimeType: 'text/markdown',
            size: 12,
            downloadUrl: 'https://storage.example/attachment-1',
            expiresInSeconds: 300,
          },
        ],
      }),
      isTriggerCancelRequested: async () => false,
      updateTriggerHistory: async () => undefined,
      updateTriggerStatus: async () => undefined,
    };

    const handler = createTriggerHandler(
      {
        config: {
          daemonToken: 'daemon-token',
          apiUrl: 'https://api.example',
          pollingIntervalMs: 5000,
          maxPollingIntervalMs: 120_000,
          timeoutMs: 1500,
          idleTimeoutMs: 500,
          runnerCmd: 'opencode',
          preventSleepWhileBusy: false,
        },
        client: client as never,
      },
      {
        createRunnerFactory: () => () => ({
          run: async () => {
            throw new Error('runner crashed');
          },
        }),
        createLogReporter: () => ({
          start: () => undefined,
          append: () => undefined,
          stop: async () => undefined,
        }),
        fetchAttachmentFile: async () => new TextEncoder().encode('hello world\n'),
        readHistoryFile: async () => '',
        resolveRunnerHistoryPaths: () => ({
          currentHistoryPath: join(dir, '.agentteams/runner/history/trigger-1.md'),
          parentHistoryPath: null,
        }),
      },
    );

    await handler({ ...trigger, parentTriggerId: null });

    const attachmentDir = join(dir, '.agentteams', 'runner', 'attachments', 'trigger-1');
    await assert.rejects(stat(attachmentDir), /ENOENT/);
  });
});

test('createTriggerHandler logs but does not throw when attachment cleanup fails', async () => {
  await withTempDir(async (dir) => {
    const cleanupCalls: string[] = [];

    const client = {
      fetchTriggerRuntime: async () => ({
        ...runtime,
        authPath: dir,
        runnerPrompt: 'Use the attached file.',
        attachments: [
          {
            id: 'attachment-1',
            originalName: 'notes.md',
            mimeType: 'text/markdown',
            size: 12,
            downloadUrl: 'https://storage.example/attachment-1',
            expiresInSeconds: 300,
          },
        ],
      }),
      isTriggerCancelRequested: async () => false,
      updateTriggerHistory: async () => undefined,
      updateTriggerStatus: async () => undefined,
    };

    const handler = createTriggerHandler(
      {
        config: {
          daemonToken: 'daemon-token',
          apiUrl: 'https://api.example',
          pollingIntervalMs: 5000,
          maxPollingIntervalMs: 120_000,
          timeoutMs: 1500,
          idleTimeoutMs: 500,
          runnerCmd: 'opencode',
          preventSleepWhileBusy: false,
        },
        client: client as never,
      },
      {
        createRunnerFactory: () => () => ({
          run: async () => ({ exitCode: 0 }) satisfies RunResult,
        }),
        createLogReporter: () => ({
          start: () => undefined,
          append: () => undefined,
          stop: async () => undefined,
        }),
        fetchAttachmentFile: async () => new TextEncoder().encode('hello world\n'),
        removeAttachmentDirectory: async (path) => {
          cleanupCalls.push(path);
          throw new Error('cleanup boom');
        },
        readHistoryFile: async () => '### Summary\n- done\n',
        resolveRunnerHistoryPaths: () => ({
          currentHistoryPath: join(dir, '.agentteams/runner/history/trigger-1.md'),
          parentHistoryPath: null,
        }),
      },
    );

    await handler({ ...trigger, parentTriggerId: null });

    assert.deepEqual(cleanupCalls, [join(dir, '.agentteams', 'runner', 'attachments', 'trigger-1')]);
  });
});

test('createTriggerHandler fails before runner execution when the runner workspace is not configured', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  let runnerCalled = false;
  const client = {
    fetchTriggerRuntime: async () => ({
      ...runtime,
      authPath: null,
      attachments: [
        {
          id: 'attachment-1',
          originalName: 'notes.md',
          mimeType: 'text/markdown',
          size: 12,
          downloadUrl: 'https://storage.example/attachment-1',
          expiresInSeconds: 300,
        },
      ],
    }),
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      createRunnerFactory: () => () => ({
        run: async () => {
          runnerCalled = true;
          return { exitCode: 0 } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      fetchAttachmentFile: async () => new Uint8Array(),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.equal(runnerCalled, false);
  const [triggerId, status, message] = (clientCalls.at(-1)?.args ?? []) as [string, string, string];
  assert.equal(triggerId, 'trigger-1');
  assert.equal(status, 'FAILED');
  // 워크스페이스 경로가 없는 실행은 첨부 전달 단계보다 앞선 작업 디렉터리 검증에서 끝난다.
  assert.match(message, /Runner workspace path is not configured/);
});

test('createTriggerHandler does not append history or convention text to the API prompt', async () => {
  await withTempDir(async (dir) => {
    const runnerInputs: Array<{ prompt: string; authPath: string | null }> = [];
    const conventions: ConventionMeta[] = [
      {
        id: 'conv-feature',
        filePath: '.agentteams/rules/feature.md',
        trigger: 'task:FEATURE',
        title: 'Feature Convention',
        description: 'Rules for feature tasks',
      },
    ];

    const client = {
      fetchTriggerRuntime: async () => ({
        ...runtime,
        authPath: dir,
        conventions,
        planType: 'BUG_FIX',
        runnerPrompt: 'Only the API prompt',
      }),
      isTriggerCancelRequested: async () => false,
      updateTriggerHistory: async () => undefined,
      updateTriggerStatus: async () => undefined,
    };

    const handler = createTriggerHandler(
      {
        config: {
          daemonToken: 'daemon-token',
          apiUrl: 'https://api.example',
          pollingIntervalMs: 5000,
          maxPollingIntervalMs: 120_000,
          timeoutMs: 1500,
          idleTimeoutMs: 500,
          runnerCmd: 'opencode',
          preventSleepWhileBusy: false,
        },
        client: client as never,
      },
      {
        createRunnerFactory: () => () => ({
          run: async (input) => {
            runnerInputs.push({ prompt: input.prompt, authPath: input.authPath });
            return { exitCode: 0 } satisfies RunResult;
          },
        }),
        createLogReporter: () => ({
          start: () => undefined,
          append: () => undefined,
          stop: async () => undefined,
        }),
        readHistoryFile: async () => '### Summary\n- done\n',
        resolveRunnerHistoryPaths: () => ({
          currentHistoryPath: join(dir, '.agentteams/runner/history/trigger-1.md'),
          parentHistoryPath: null,
        }),
      },
    );

    await handler({ ...trigger, parentTriggerId: null });

    assert.equal(runnerInputs.length, 1);
    assert.equal(runnerInputs[0]?.prompt, 'Only the API prompt');
    assert.doesNotMatch(runnerInputs[0]?.prompt ?? '', /Context-Matched Conventions \(AUTO-LOADED\)/);
  });
});

test('createTriggerHandler surfaces a user-visible warning when the runner ignores model/fastMode', async () => {
  const logEntries: Array<{ level: string; message: string }> = [];
  const runnerInputs: Array<{ model: string | null | undefined; fastMode: boolean | undefined }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async () => undefined,
    updateTriggerStatus: async () => undefined,
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async (input) => {
          runnerInputs.push({ model: input.model, fastMode: input.fastMode });
          return { exitCode: 0 } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: (level, message) => {
          logEntries.push({ level, message });
        },
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  // ANTIGRAVITY는 model을 --model로 소비하지만 fastMode는 지원하지 않는다.
  await handler({ ...trigger, runnerType: 'ANTIGRAVITY', model: 'gemini-3', fastMode: true });

  const warnings = logEntries.filter((entry) => entry.level === 'WARN');
  assert.equal(
    warnings.some((w) => /Model selection is not supported by runner ANTIGRAVITY/.test(w.message)),
    false,
  );
  assert.equal(
    warnings.some((w) => /Fast mode is not supported by runner ANTIGRAVITY/.test(w.message)),
    true,
  );
  assert.equal(runnerInputs[0]?.model, 'gemini-3');
  // 미지원 fastMode는 러너로 전달되지 않는다(현행 gating 유지).
  assert.equal(runnerInputs[0]?.fastMode, false);
});

test('createTriggerHandler does not warn when the runner supports the requested options', async () => {
  const logEntries: Array<{ level: string; message: string }> = [];

  const client = {
    fetchTriggerRuntime: async () => runtime,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async () => undefined,
    updateTriggerStatus: async () => undefined,
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => ({
        run: async () => ({ exitCode: 0 }) satisfies RunResult,
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: (level, message) => {
          logEntries.push({ level, message });
        },
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, runnerType: 'CODEX', model: 'o4-mini', fastMode: true });

  const unsupportedWarnings = logEntries.filter(
    (entry) => entry.level === 'WARN' && /is not supported by runner/.test(entry.message),
  );
  assert.deepEqual(unsupportedWarnings, []);
});

// ---------------------------------------------------------------------------
// Working directory pre-flight tests
// ---------------------------------------------------------------------------

test('createTriggerHandler fails without creating the workspace when authPath is missing on this runner', async () => {
  await withTempDir(async (dir) => {
    const missingAuthPath = join(dir, 'not-on-this-machine');
    const clientCalls: Array<{ method: string; args: unknown[] }> = [];
    const logEntries: Array<{ level: string; message: string }> = [];
    let runnerCalled = false;

    const client = {
      fetchTriggerRuntime: async () => ({ ...runtime, authPath: missingAuthPath }),
      isTriggerCancelRequested: async () => false,
      updateTriggerHistory: async (...args: unknown[]) => {
        clientCalls.push({ method: 'updateTriggerHistory', args });
      },
      updateTriggerStatus: async (...args: unknown[]) => {
        clientCalls.push({ method: 'updateTriggerStatus', args });
      },
    };

    const handler = createTriggerHandler(
      {
        config: {
          daemonToken: 'daemon-token',
          apiUrl: 'https://api.example',
          pollingIntervalMs: 5000,
          maxPollingIntervalMs: 120_000,
          timeoutMs: 1500,
          idleTimeoutMs: 500,
          runnerCmd: 'opencode',
          preventSleepWhileBusy: false,
        },
        client: client as never,
      },
      {
        createRunnerFactory: () => () => ({
          run: async () => {
            runnerCalled = true;
            return { exitCode: 0 } satisfies RunResult;
          },
        }),
        createLogReporter: () => ({
          start: () => undefined,
          append: (level, message) => {
            logEntries.push({ level, message });
          },
          stop: async () => undefined,
        }),
        readHistoryFile: async () => '',
      },
    );

    await handler({ ...trigger, parentTriggerId: null });

    assert.equal(runnerCalled, false);
    assert.equal(existsSync(missingAuthPath), false);

    const statusCall = clientCalls.filter((call) => call.method === 'updateTriggerStatus').at(-1);
    assert.equal(statusCall?.args[1], 'FAILED');
    assert.match(String(statusCall?.args[2]), /does not exist on this runner/);
    assert.match(String(statusCall?.args[2]), /machine where this agent was registered/);
    assert.equal(
      logEntries.some((entry) => entry.level === 'ERROR' && /does not exist on this runner/.test(entry.message)),
      true,
    );
  });
});

test('createTriggerHandler fails when the workspace exists but is neither a project nor a git repository', async () => {
  await withTempDir(async (dir) => {
    const plainDir = join(dir, 'plain');
    await mkdir(plainDir);
    const clientCalls: Array<{ method: string; args: unknown[] }> = [];
    let runnerCalled = false;

    const client = {
      fetchTriggerRuntime: async () => ({ ...runtime, authPath: plainDir }),
      isTriggerCancelRequested: async () => false,
      updateTriggerHistory: async () => undefined,
      updateTriggerStatus: async (...args: unknown[]) => {
        clientCalls.push({ method: 'updateTriggerStatus', args });
      },
    };

    const handler = createTriggerHandler(
      {
        config: {
          daemonToken: 'daemon-token',
          apiUrl: 'https://api.example',
          pollingIntervalMs: 5000,
          maxPollingIntervalMs: 120_000,
          timeoutMs: 1500,
          idleTimeoutMs: 500,
          runnerCmd: 'opencode',
          preventSleepWhileBusy: false,
        },
        client: client as never,
      },
      {
        createRunnerFactory: () => () => ({
          run: async () => {
            runnerCalled = true;
            return { exitCode: 0 } satisfies RunResult;
          },
        }),
        createLogReporter: () => ({
          start: () => undefined,
          append: () => undefined,
          stop: async () => undefined,
        }),
        readHistoryFile: async () => '',
      },
    );

    await handler({ ...trigger, parentTriggerId: null });

    assert.equal(runnerCalled, false);
    assert.equal(existsSync(join(plainDir, '.agentteams')), false);
    assert.equal(clientCalls.at(-1)?.args[1], 'FAILED');
    assert.match(String(clientCalls.at(-1)?.args[2]), /is neither a git repository nor an AgentTeams project/);
  });
});

test('createTriggerHandler fails before starting the runner when expected commits are missing', async () => {
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const logEntries: Array<{ level: string; message: string }> = [];
  let runnerCalled = false;
  let createWorktreeCalled = false;

  const client = {
    fetchTriggerRuntime: async () => ({
      ...runtime,
      planType: 'FEATURE',
      expectedCommits: [{ commit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', branch: 'feat/missing' }],
    }),
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
    reportWorktreeStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'reportWorktreeStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      isGitRepo: () => true,
      preflightGitState: async () => ({
        missing: [{ kind: 'commit', ref: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }],
        baseCommit: null,
      }),
      createWorktree: () => {
        createWorktreeCalled = true;
        return '/tmp/worktree';
      },
      createRunnerFactory: () => () => ({
        run: async () => {
          runnerCalled = true;
          return { exitCode: 0 } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: (level, message) => {
          logEntries.push({ level, message });
        },
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.equal(runnerCalled, false);
  assert.equal(createWorktreeCalled, false);
  assert.equal(clientCalls.filter((call) => call.method === 'reportWorktreeStatus').length, 0);
  const statusCall = clientCalls.filter((call) => call.method === 'updateTriggerStatus').at(-1);
  assert.equal(statusCall?.args[1], 'FAILED');
  assert.match(String(statusCall?.args[2]), /^GIT_STATE_UNAVAILABLE:/);
  assert.match(String(statusCall?.args[2]), /deadbeefdeadbeefdeadbeefdeadbeefdeadbeef/);
  assert.equal(
    logEntries.some((entry) => entry.level === 'ERROR' && entry.message.startsWith('GIT_STATE_UNAVAILABLE:')),
    true,
  );
});

test('createTriggerHandler는 RunnerBox 끈 멀티 저장소 루트에서 멤버 저장소 커밋으로 이어쓰기를 시작한다', async () => {
  await withTempDir(async (root) => {
    const commits: Record<string, string> = {};
    for (const name of ['member-ui', 'member-api']) {
      const memberPath = join(root, name);
      await mkdir(memberPath);
      execFileSync('git', ['init', memberPath], { stdio: 'pipe' });
      execFileSync('git', ['-C', memberPath, 'config', 'user.email', 'test@test.com'], { stdio: 'pipe' });
      execFileSync('git', ['-C', memberPath, 'config', 'user.name', 'Test'], { stdio: 'pipe' });
      execFileSync('git', ['-C', memberPath, 'commit', '--allow-empty', '-m', name], { stdio: 'pipe' });
      execFileSync('git', ['-C', memberPath, 'remote', 'add', 'origin', `https://127.0.0.1:1/team/${name}.git`], {
        stdio: 'pipe',
      });
      commits[name] = execFileSync('git', ['-C', memberPath, 'rev-parse', 'HEAD'], {
        stdio: 'pipe',
        encoding: 'utf8',
      }).trim();
    }

    const clientCalls: Array<{ method: string; args: unknown[] }> = [];
    let runnerCalled = false;
    const client = {
      fetchTriggerRuntime: async () => ({
        ...runtime,
        authPath: root,
        planType: 'BUG_FIX',
        expectedCommits: [
          { commit: commits['member-ui'], branch: 'feat/ui', repository: '127.0.0.1:1/team/member-ui' },
          // 구버전 API·레거시 레코드: repository 없음
          { commit: commits['member-api'], branch: null },
        ],
      }),
      isTriggerCancelRequested: async () => false,
      updateTriggerHistory: async () => undefined,
      updateTriggerStatus: async (...args: unknown[]) => {
        clientCalls.push({ method: 'updateTriggerStatus', args });
      },
    };

    const handler = createTriggerHandler(
      {
        config: {
          daemonToken: 'daemon-token',
          apiUrl: 'https://api.example',
          pollingIntervalMs: 5000,
          maxPollingIntervalMs: 120_000,
          timeoutMs: 1500,
          idleTimeoutMs: 500,
          runnerCmd: 'opencode',
          preventSleepWhileBusy: false,
        },
        client: client as never,
      },
      {
        createRunnerFactory: () => () => ({
          run: async () => {
            runnerCalled = true;
            return { exitCode: 0 } satisfies RunResult;
          },
        }),
        createLogReporter: () => ({
          start: () => undefined,
          append: () => undefined,
          stop: async () => undefined,
        }),
        readHistoryFile: async () => '### Summary\n- done\n',
      },
    );

    await handler({ ...trigger, parentTriggerId: null });

    const statusCall = clientCalls.filter((call) => call.method === 'updateTriggerStatus').at(-1);
    assert.doesNotMatch(String(statusCall?.args[2] ?? ''), /GIT_STATE_UNAVAILABLE/);
    assert.equal(runnerCalled, true);
    assert.equal(statusCall?.args[1], 'DONE');
  });
});

test('createTriggerHandler does not run Git preflight when expectedCommits is absent', async () => {
  let preflightCalled = false;
  let runnerCalled = false;
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];

  const client = {
    fetchTriggerRuntime: async () => ({ ...runtime, planType: 'FEATURE' }),
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async () => undefined,
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      isGitRepo: () => true,
      preflightGitState: async () => {
        preflightCalled = true;
        return { missing: [{ kind: 'commit', ref: 'should-not-run' }], baseCommit: null };
      },
      createRunnerFactory: () => () => ({
        run: async () => {
          runnerCalled = true;
          return { exitCode: 0 } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.equal(preflightCalled, false);
  assert.equal(runnerCalled, true);
  assert.equal(clientCalls.at(-1)?.args[1], 'DONE');
});

test('createTriggerHandler runs the runner when Git preflight finds every expected ref', async () => {
  let runnerCalled = false;
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];

  const client = {
    fetchTriggerRuntime: async () => ({
      ...runtime,
      planType: 'FEATURE',
      baseBranch: 'dev',
      expectedCommits: [{ commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', branch: 'feat/ready' }],
    }),
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async () => undefined,
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      isGitRepo: () => true,
      preflightGitState: async () => ({ missing: [], baseCommit: null }),
      createRunnerFactory: () => () => ({
        run: async () => {
          runnerCalled = true;
          return { exitCode: 0 } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.equal(runnerCalled, true);
  assert.equal(clientCalls.at(-1)?.args[1], 'DONE');
});

test('createTriggerHandler는 preflight에서 확인한 커밋을 worktree에 전달한다', async () => {
  let runnerCalled = false;
  let actualBase: string | null | undefined;
  const baseCommit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];

  const client = {
    fetchTriggerRuntime: async () => ({
      ...runtime,
      planType: 'FEATURE',
      baseBranch: 'dev',
      useWorktree: true,
      worktreeId: 'remote-base',
      expectedCommits: [{ commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', branch: 'feat/ready' }],
    }),
    reportWorktreeStatus: async () => undefined,
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async () => undefined,
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      isGitRepo: () => true,
      preflightGitState: async () => ({ missing: [], baseCommit }),
      createWorktree: (_repo, options) => {
        actualBase = options.baseBranch;
        return '/auth/worktree';
      },
      createRunnerFactory: () => () => ({
        run: async () => {
          runnerCalled = true;
          return { exitCode: 0 } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.equal(actualBase, baseCommit);
  assert.equal(runnerCalled, true);
  assert.equal(clientCalls.at(-1)?.args[1], 'DONE');
});

test('createTriggerHandler는 preflight 도중 취소를 전달하고 러너 생성을 막는다', async () => {
  let runnerCalled = false;
  let preflightStarted = false;
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];

  const client = {
    fetchTriggerRuntime: async () => ({
      ...runtime,
      planType: 'FEATURE',
      baseBranch: 'dev',
      expectedCommits: [{ commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', branch: 'feat/ready' }],
    }),
    isTriggerCancelRequested: async () => preflightStarted,
    updateTriggerHistory: async () => undefined,
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      isGitRepo: () => true,
      cancelPollIntervalMs: 1,
      preflightGitState: async ({ signal }) => {
        assert.ok(signal);
        preflightStarted = true;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('취소 신호가 전달되지 않음')), 1000);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        return { missing: [], baseCommit: null };
      },
      createRunnerFactory: () => () => {
        runnerCalled = true;
        return {
          run: async () => {
            return { exitCode: 0 } satisfies RunResult;
          },
        };
      },
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: null,
      }),
    },
  );

  await handler({ ...trigger, parentTriggerId: null });

  assert.equal(preflightStarted, true);
  assert.equal(runnerCalled, false);
  assert.equal(clientCalls.at(-1)?.args[1], 'CANCELLED');
});

test('createTriggerHandler does not create a managed worktree when Git preflight fails', async () => {
  let createWorktreeCalled = false;
  let runnerCalled = false;
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];

  const client = {
    fetchTriggerRuntime: async () => ({
      ...runtime,
      useWorktree: true,
      worktreeId: 'wt-1',
      planType: 'FEATURE',
      expectedCommits: [{ commit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', branch: null }],
    }),
    isTriggerCancelRequested: async () => false,
    updateTriggerHistory: async () => undefined,
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
    },
    reportWorktreeStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'reportWorktreeStatus', args });
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
    },
    {
      pathExists: () => true,
      isGitRepo: () => true,
      preflightGitState: async () => ({
        missing: [{ kind: 'commit', ref: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }],
        baseCommit: null,
      }),
      createWorktree: () => {
        createWorktreeCalled = true;
        return '/tmp/worktree';
      },
      createRunnerFactory: () => () => ({
        run: async () => {
          runnerCalled = true;
          return { exitCode: 0 } satisfies RunResult;
        },
      }),
      createLogReporter: () => ({
        start: () => undefined,
        append: () => undefined,
        stop: async () => undefined,
      }),
      readHistoryFile: async () => '',
    },
  );

  await handler({ ...trigger, useWorktree: true, worktreeId: 'wt-1', parentTriggerId: null });

  assert.equal(createWorktreeCalled, false);
  assert.equal(runnerCalled, false);
  assert.equal(clientCalls.filter((call) => call.method === 'reportWorktreeStatus').length, 0);
  assert.equal(clientCalls.at(-1)?.args[1], 'FAILED');
  assert.match(String(clientCalls.at(-1)?.args[2]), /^GIT_STATE_UNAVAILABLE:/);
});

test('createTriggerHandler runs normally when the workspace carries the project marker', async () => {
  await withTempDir(async (dir) => {
    const runnerInputs: Array<{ authPath: string | null }> = [];
    const clientCalls: Array<{ method: string; args: unknown[] }> = [];

    const client = {
      fetchTriggerRuntime: async () => ({ ...runtime, authPath: dir }),
      isTriggerCancelRequested: async () => false,
      updateTriggerHistory: async () => undefined,
      updateTriggerStatus: async (...args: unknown[]) => {
        clientCalls.push({ method: 'updateTriggerStatus', args });
      },
    };

    const handler = createTriggerHandler(
      {
        config: {
          daemonToken: 'daemon-token',
          apiUrl: 'https://api.example',
          pollingIntervalMs: 5000,
          maxPollingIntervalMs: 120_000,
          timeoutMs: 1500,
          idleTimeoutMs: 500,
          runnerCmd: 'opencode',
          preventSleepWhileBusy: false,
        },
        client: client as never,
      },
      {
        createRunnerFactory: () => () => ({
          run: async (input) => {
            runnerInputs.push({ authPath: input.authPath });
            return { exitCode: 0 } satisfies RunResult;
          },
        }),
        createLogReporter: () => ({
          start: () => undefined,
          append: () => undefined,
          stop: async () => undefined,
        }),
        readHistoryFile: async () => '### Summary\n- done\n',
        resolveRunnerHistoryPaths: () => ({
          currentHistoryPath: join(dir, '.agentteams/runner/history/trigger-1.md'),
          parentHistoryPath: null,
        }),
      },
    );

    await handler({ ...trigger, parentTriggerId: null });

    assert.deepEqual(runnerInputs, [{ authPath: dir }]);
    assert.equal(clientCalls.at(-1)?.args[1], 'DONE');
  });
});

test('createTriggerHandler fails when the workspace marker belongs to another project', async () => {
  await withTempDir(async (dir) => {
    // 같은 사용자명·같은 디렉터리 배치를 쓰는 머신에서는 다른 머신의 authPath가 "존재하는 어떤
    // 프로젝트"에 그대로 맞아떨어진다. 마커의 projectId까지 대조해야 조용한 오실행이 사라진다.
    const otherProjectDir = join(dir, 'other-project');
    await mkdir(join(otherProjectDir, '.agentteams'), { recursive: true });
    await writeFile(
      join(otherProjectDir, '.agentteams', 'config.json'),
      `${JSON.stringify({ projectId: 'project-other' })}\n`,
      'utf8',
    );

    const clientCalls: Array<{ method: string; args: unknown[] }> = [];
    let runnerCalled = false;

    const client = {
      fetchTriggerRuntime: async () => ({ ...runtime, authPath: otherProjectDir }),
      isTriggerCancelRequested: async () => false,
      updateTriggerHistory: async () => undefined,
      updateTriggerStatus: async (...args: unknown[]) => {
        clientCalls.push({ method: 'updateTriggerStatus', args });
      },
    };

    const handler = createTriggerHandler(
      {
        config: {
          daemonToken: 'daemon-token',
          apiUrl: 'https://api.example',
          pollingIntervalMs: 5000,
          maxPollingIntervalMs: 120_000,
          timeoutMs: 1500,
          idleTimeoutMs: 500,
          runnerCmd: 'opencode',
          preventSleepWhileBusy: false,
        },
        client: client as never,
      },
      {
        isGitRepo: () => true,
        createRunnerFactory: () => () => ({
          run: async () => {
            runnerCalled = true;
            return { exitCode: 0 } satisfies RunResult;
          },
        }),
        createLogReporter: () => ({
          start: () => undefined,
          append: () => undefined,
          stop: async () => undefined,
        }),
        readHistoryFile: async () => '',
      },
    );

    await handler({ ...trigger, parentTriggerId: null });

    assert.equal(runnerCalled, false);
    assert.equal(clientCalls.at(-1)?.args[1], 'FAILED');
    assert.match(String(clientCalls.at(-1)?.args[2]), /belongs to a different AgentTeams project/);
  });
});

test('createTriggerHandler skips the pre-flight for worktree runs that already validate their path', async () => {
  await withTempDir(async (dir) => {
    // RunnerBox 경로는 authPath가 아니라 생성된 워크트리에서 실행되므로, 마커가 없는 git 저장소
    // 루트여도 기존 동작(worktree 생성 후 실행)이 유지되어야 한다.
    const repoDir = join(dir, 'repo');
    await mkdir(repoDir);
    const worktreePath = join(dir, 'worktrees', 'wt-1');
    const runnerInputs: Array<{ authPath: string | null }> = [];
    const clientCalls: Array<{ method: string; args: unknown[] }> = [];

    const client = {
      fetchTriggerRuntime: async () => ({ ...runtime, authPath: repoDir, useWorktree: true, worktreeId: 'wt-1' }),
      isTriggerCancelRequested: async () => false,
      updateTriggerHistory: async () => undefined,
      reportWorktreeStatus: async () => undefined,
      updateTriggerStatus: async (...args: unknown[]) => {
        clientCalls.push({ method: 'updateTriggerStatus', args });
      },
    };

    const handler = createTriggerHandler(
      {
        config: {
          daemonToken: 'daemon-token',
          apiUrl: 'https://api.example',
          pollingIntervalMs: 5000,
          maxPollingIntervalMs: 120_000,
          timeoutMs: 1500,
          idleTimeoutMs: 500,
          runnerCmd: 'opencode',
          preventSleepWhileBusy: false,
        },
        client: client as never,
      },
      {
        isGitRepo: () => true,
        createWorktree: () => worktreePath,
        createRunnerFactory: () => () => ({
          run: async (input) => {
            runnerInputs.push({ authPath: input.authPath });
            return { exitCode: 0 } satisfies RunResult;
          },
        }),
        createLogReporter: () => ({
          start: () => undefined,
          append: () => undefined,
          stop: async () => undefined,
        }),
        readHistoryFile: async () => '### Summary\n- done\n',
        resolveRunnerHistoryPaths: () => ({
          currentHistoryPath: join(worktreePath, '.agentteams/runner/history/trigger-1.md'),
          parentHistoryPath: null,
        }),
      },
    );

    await handler({ ...trigger, useWorktree: true, worktreeId: 'wt-1', parentTriggerId: null });

    assert.deepEqual(runnerInputs, [{ authPath: worktreePath }]);
    assert.equal(clientCalls.at(-1)?.args[1], 'DONE');
  });
});

test('createTriggerHandler 완료 보고 예외 후에도 수집한 사용량을 FAILED 보고에 보존한다', async () => {
  const tokenUsage = { ...emptyTokenUsage('CLAUDE_CODE'), status: 'PARTIAL' as const, inputTokens: 123 };
  const clientCalls: Array<{ method: string; args: unknown[] }> = [];
  const logEntries: Array<{ level: string; message: string; category?: string; toolName?: string }> = [];
  const discoveredAuthPaths: string[] = [];
  const runnerInputs: Array<{ prompt: string; authPath: string | null }> = [];

  const client = {
    fetchTriggerRuntime: async (...args: unknown[]) => {
      clientCalls.push({ method: 'fetchTriggerRuntime', args });
      return runtime;
    },
    isTriggerCancelRequested: async (...args: unknown[]) => {
      clientCalls.push({ method: 'isTriggerCancelRequested', args });
      return false;
    },
    updateTriggerHistory: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerHistory', args });
    },
    updateTriggerStatus: async (...args: unknown[]) => {
      clientCalls.push({ method: 'updateTriggerStatus', args });
      if (args[1] === 'DONE') throw new Error('report failed');
    },
  };

  const runner: Runner = {
    run: async (input) => {
      runnerInputs.push({ prompt: input.prompt, authPath: input.authPath });
      input.onStdoutChunk?.('stdout', 'TEXT');
      input.onStderrChunk?.('stderr', 'STDERR');
      return { exitCode: 0, tokenUsage };
    },
  };

  const handler = createTriggerHandler(
    {
      config: {
        daemonToken: 'daemon-token',
        apiUrl: 'https://api.example',
        pollingIntervalMs: 5000,
        maxPollingIntervalMs: 120_000,
        timeoutMs: 1500,
        idleTimeoutMs: 500,
        runnerCmd: 'opencode',
        preventSleepWhileBusy: false,
      },
      client: client as never,
      onAuthPathDiscovered: (authPath) => {
        discoveredAuthPaths.push(authPath);
      },
    },
    {
      pathExists: () => true,
      createRunnerFactory: () => () => runner,
      createLogReporter: () => ({
        start: () => {
          logEntries.push({ level: 'START', message: 'started' });
        },
        append: (level, message, category, toolName) => {
          logEntries.push({ level, message, category, toolName });
        },
        stop: async () => {
          logEntries.push({ level: 'STOP', message: 'stopped' });
        },
      }),
      readHistoryFile: async () => '### Summary\n- done\n',
      resolveRunnerHistoryPaths: () => ({
        currentHistoryPath: '/auth/path/.agentteams/runner/history/trigger-1.md',
        parentHistoryPath: '/auth/path/.agentteams/runner/history/parent-1.md',
      }),
    },
  );

  await handler(trigger);

  assert.deepEqual(clientCalls.at(-1)?.args[3], tokenUsage);
  assert.equal(clientCalls.at(-1)?.args[1], 'FAILED');
});
