import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import type { AppState } from 'src/terminal/state/AppStateStore.js';
import type { BackgroundTaskState } from 'src/agent/tasks/types.js';
import { LocalAgentTask } from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js';
import { MonitorMcpTask } from 'src/agent/tasks/MonitorMcpTask/MonitorMcpTask.js';

// killBackgroundTask dispatches to each task class's static .kill — mock
// every callee at the module boundary so we can assert "right kill fired,
// for the right id" without booting the whole task framework.
const localShellKill = mock(() => Promise.resolve());
// LocalAgentTask is spied, not module-mocked: a mock.module of it leaks to
// every file of the run with only the exports the factory names, and
// LocalAgentTask.test.ts asserts on the real ones.
const localAgentKill = spyOn(LocalAgentTask, 'kill').mockImplementation(() => Promise.resolve());
const teammateKill = mock(() => Promise.resolve());
// Spied for the same reason: MonitorMcpTask.cover.test.ts asserts on the real
// killMonitorMcp / killMonitorMcpTasksForAgent.
const monitorMcpKill = spyOn(MonitorMcpTask, 'kill').mockImplementation(() => Promise.resolve());
const dreamKill = mock(() => Promise.resolve());
const remoteAgentKill = mock(() => Promise.resolve());
const debugMock = mock((_msg: string) => {});
// Plain copies taken before the mocks below, so afterAll can put the real
// modules back for the files that run after this one.
const realDebug = { ...(await import('src/shared/debug.js')) };
const realLocalShellTask = { ...(await import('src/agent/tasks/LocalShellTask/LocalShellTask.js')) };
const realInProcessTeammateTask = { ...(await import('src/agent/tasks/InProcessTeammateTask/InProcessTeammateTask.js')) };
const realDreamTask = { ...(await import('src/agent/tasks/DreamTask/DreamTask.js')) };
const realRemoteAgentTask = { ...(await import('src/agent/tasks/RemoteAgentTask/RemoteAgentTask.js')) };

mock.module('src/agent/tasks/LocalShellTask/LocalShellTask.js', () => ({
  LocalShellTask: { kill: localShellKill },
}));
mock.module('src/agent/tasks/InProcessTeammateTask/InProcessTeammateTask.js', () => ({
  InProcessTeammateTask: { kill: teammateKill },
}));
mock.module('src/agent/tasks/DreamTask/DreamTask.js', () => ({
  DreamTask: { kill: dreamKill },
}));
mock.module('src/agent/tasks/RemoteAgentTask/RemoteAgentTask.js', () => ({
  RemoteAgentTask: { kill: remoteAgentKill },
}));
mock.module('src/shared/debug.js', () => ({
  logForDebugging: debugMock,
}));

const { killBackgroundTask } = await import('src/agent/ui/tasks/taskActions.js');

afterAll(() => {
  localAgentKill.mockRestore();
  monitorMcpKill.mockRestore();
  mock.module('src/shared/debug.js', () => realDebug);
  mock.module('src/agent/tasks/LocalShellTask/LocalShellTask.js', () => realLocalShellTask);
  mock.module('src/agent/tasks/InProcessTeammateTask/InProcessTeammateTask.js', () => realInProcessTeammateTask);
  mock.module('src/agent/tasks/DreamTask/DreamTask.js', () => realDreamTask);
  mock.module('src/agent/tasks/RemoteAgentTask/RemoteAgentTask.js', () => realRemoteAgentTask);
});

const setAppState = mock((_: (prev: AppState) => AppState) => {});

function makeTask<T extends BackgroundTaskState['type']>(
  type: T,
  extra: Record<string, unknown> = {},
): BackgroundTaskState {
  return {
    id: `task-${type}`,
    type,
    status: 'running',
    ...extra,
  } as unknown as BackgroundTaskState;
}

describe('killBackgroundTask', () => {
  beforeEach(() => {
    localShellKill.mockClear();
    localAgentKill.mockClear();
    teammateKill.mockClear();
    monitorMcpKill.mockClear();
    dreamKill.mockClear();
    remoteAgentKill.mockClear();
    debugMock.mockClear();
    setAppState.mockClear();
  });

  test('no-op when task is not running', () => {
    const task = makeTask('local_bash', { status: 'completed' });
    killBackgroundTask(task, setAppState);
    expect(localShellKill).not.toHaveBeenCalled();
    expect(debugMock).not.toHaveBeenCalled();
  });

  test('local_bash routes to LocalShellTask.kill', () => {
    const task = makeTask('local_bash');
    killBackgroundTask(task, setAppState);
    expect(localShellKill).toHaveBeenCalledTimes(1);
    expect(localShellKill).toHaveBeenCalledWith(task.id, setAppState);
  });

  test('local_agent routes to LocalAgentTask.kill', () => {
    const task = makeTask('local_agent');
    killBackgroundTask(task, setAppState);
    expect(localAgentKill).toHaveBeenCalledTimes(1);
    expect(localAgentKill).toHaveBeenCalledWith(task.id, setAppState);
  });

  test('in_process_teammate routes to InProcessTeammateTask.kill', () => {
    const task = makeTask('in_process_teammate');
    killBackgroundTask(task, setAppState);
    expect(teammateKill).toHaveBeenCalledTimes(1);
  });

  test('monitor_mcp routes to MonitorMcpTask.kill', () => {
    const task = makeTask('monitor_mcp');
    killBackgroundTask(task, setAppState);
    expect(monitorMcpKill).toHaveBeenCalledTimes(1);
  });

  test('dream routes to DreamTask.kill', () => {
    const task = makeTask('dream');
    killBackgroundTask(task, setAppState);
    expect(dreamKill).toHaveBeenCalledTimes(1);
  });

  test('remote_agent routes to RemoteAgentTask.kill', () => {
    const task = makeTask('remote_agent', {});
    killBackgroundTask(task, setAppState);
    expect(remoteAgentKill).toHaveBeenCalledTimes(1);
  });

  test('unknown task type logs via logForDebugging instead of silently no-op', () => {
    // Cast through unknown — we are intentionally constructing a type that
    // would only show up if a new BackgroundTaskState variant were added
    // without wiring it here. This is the regression the default branch
    // guards against.
    const task = {
      id: 'task-mystery',
      type: 'future_invented_type',
      status: 'running',
    } as unknown as BackgroundTaskState;
    killBackgroundTask(task, setAppState);
    expect(debugMock).toHaveBeenCalledTimes(1);
    const arg = debugMock.mock.calls[0]?.[0] ?? '';
    expect(arg).toContain('future_invented_type');
  });
});
