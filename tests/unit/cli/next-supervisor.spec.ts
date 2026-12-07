import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  NEXT_SERVER_PROCESS_ENV,
  isNextServerProcess,
  loadPPDevConfigAfresh,
  onUnrequestedEnvSwitchFailure,
  answerUsersRequests,
  reportNextServerReady,
  requestEnvSwitchFromSupervisor,
  superviseNextServer,
  takeUsersFromSupervisor,
  type NextServerProcess,
} from '../../../src/cli/next-supervisor.js';
import {
  SUPERVISOR_ENV_SWITCH_FAILED_MESSAGE,
  SUPERVISOR_ENV_SWITCH_MESSAGE,
  SUPERVISOR_READY_MESSAGE,
  SUPERVISOR_SHUTDOWN_MESSAGE,
  SUPERVISOR_USERS_MESSAGE,
  SUPERVISOR_USERS_REQUEST_MESSAGE,
} from '../../../src/lib/process-handlers.js';
import type { ConfigWatcher } from '../../../src/cli/config-watcher.js';
import { getEnvSwitchFailure } from '../../../src/lib/env-switch.js';

/**
 * Regression tests for the `pp-dev next` supervisor.
 *
 * A restart in one process could never apply a changed config: Next.js caches `loadConfig()` for
 * the life of the process, so after an edit of `pp-dev.config.*` under `withPPDev()`, or of
 * `next.config.*`, the restarted server kept the first backend URL and base path. The server now
 * runs in a process of its own, started again on a change. And a config that can't be loaded, or
 * a server that fails to start after a change, no longer ends the command with `process.exit(1)`.
 */

type FakeServer = EventEmitter &
  NextServerProcess & {
    send: ReturnType<typeof vi.fn>;
    kill: ReturnType<typeof vi.fn>;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    exit(code: number | null, signal?: NodeJS.Signals | null): void;
    ready(): void;
    /**
     * The users it answers the supervisor's request with, as a server process does (see
     * `answerUsersRequests`); `undefined`: it does not answer (hung, or not set up yet).
     */
    users?: unknown;
    /** Asks the supervisor for the users of the process before it, as a new server process does. */
    askForUsers(): void;
    /** The environment it was started with (forkNextServer passes this process's). */
    env?: Record<string, string | undefined>;
  };

function fakeServer(): FakeServer {
  const proc = Object.assign(new EventEmitter(), {
    pid: 4242,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    send: vi.fn(),
    kill: vi.fn(),
  });
  const server = proc as unknown as FakeServer;

  proc.send.mockImplementation((message: { type?: string }) => {
    if (message?.type === SUPERVISOR_USERS_REQUEST_MESSAGE && server.users !== undefined) {
      queueMicrotask(() => proc.emit('message', { type: SUPERVISOR_USERS_MESSAGE, users: server.users }));
    }

    return true;
  });

  return Object.assign(proc, {
    users: null as unknown,
    askForUsers() {
      proc.emit('message', { type: SUPERVISOR_USERS_REQUEST_MESSAGE });
    },
    exit(code: number | null, signal: NodeJS.Signals | null = null) {
      proc.exitCode = code;
      proc.signalCode = signal;
      proc.emit('exit', code, signal);
    },
    ready() {
      proc.emit('message', { type: SUPERVISOR_READY_MESSAGE });
    },
  }) as FakeServer;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** How many shutdown messages `server` was sent. */
const shutdownsSent = (server: FakeServer) =>
  server.send.mock.calls.filter(([message]) => message?.type === SUPERVISOR_SHUTDOWN_MESSAGE).length;

function setup(overrides: { checkConfig?: () => Promise<void>; mode?: string } = {}) {
  const servers: FakeServer[] = [];
  const processRef = Object.assign(new EventEmitter(), { exit: vi.fn() });
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const watcher: ConfigWatcher = {
    watcher: {} as never,
    ready: Promise.resolve(),
    add: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  };
  let restart: (() => Promise<void>) | null = null;
  const createWatcher = vi.fn((_root: string, callback: () => Promise<void>) => {
    restart = callback;

    return watcher;
  });
  const checkConfig = vi.fn(overrides.checkConfig ?? (() => Promise.resolve()));

  void superviseNextServer({
    projectRoot: '/app',
    ...(overrides.mode ? { mode: overrides.mode } : {}),
    logger,
    checkConfig,
    startServerProcess: () => {
      const server = fakeServer();

      server.env = { ...process.env };
      servers.push(server);

      return server;
    },
    createWatcher,
    stopTimeoutMs: 30,
    usersTimeoutMs: 30,
    processRef: processRef as never,
  });

  const output = () =>
    [...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls].map(String).join('\n');

  return {
    servers,
    processRef,
    logger,
    watcher,
    createWatcher,
    checkConfig,
    output,
    restart: () => {
      if (!restart) {
        throw new Error('no watcher yet');
      }

      return restart();
    },
  };
}

describe('superviseNextServer', () => {
  it('starts the server process, and the config watcher once it is listening', () => {
    const { servers, createWatcher } = setup();

    expect(servers).toHaveLength(1);
    expect(createWatcher).not.toHaveBeenCalled();

    servers[0].ready();

    expect(createWatcher).toHaveBeenCalledWith(
      '/app',
      expect.any(Function),
      expect.any(Function),
      expect.objectContaining({ mode: 'development' }),
    );
  });

  // Next's development phase loads `.env.development*` whatever pp-dev's `--mode`: with
  // `--mode staging` a change to them restarted nothing.
  it("watches Next's development .env files whatever the mode", () => {
    const { servers, createWatcher } = setup({ mode: 'staging' });

    servers[0].ready();

    const options = (createWatcher.mock.calls[0] as unknown[] | undefined)?.[3] as { mode?: string; files?: string[] };

    expect(options.mode).toBe('staging');
    expect(options.files).toEqual(
      ['.env', '.env.local', '.env.development', '.env.development.local'].map((name) => path.join('/app', name)),
    );
  });

  // `--pp-config <file>` names a config outside the files the watcher knows by name.
  it('watches the pp-dev config named with --pp-config', () => {
    vi.stubEnv('PP_DEV_CONFIG', path.resolve('/configs/staging.config.ts'));

    try {
      const { servers, createWatcher } = setup();

      servers[0].ready();

      const options = (createWatcher.mock.calls[0] as unknown[] | undefined)?.[3] as { files?: string[] };

      expect(options.files).toContain(path.resolve('/configs/staging.config.ts'));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("exits with the server's code when the first start fails", async () => {
    const { servers, processRef, createWatcher } = setup();

    servers[0].exit(1);
    await flush();

    expect(processRef.exit).toHaveBeenCalledWith(1);
    expect(createWatcher).not.toHaveBeenCalled();
  });

  it('restarts on a config change: checks the config, stops the server, starts a new one', async () => {
    const { servers, checkConfig, createWatcher, restart } = setup();

    servers[0].ready();

    const restarted = restart();

    await flush();

    expect(checkConfig).toHaveBeenCalledTimes(1);
    expect(servers[0].send).toHaveBeenCalledWith(
      { type: SUPERVISOR_SHUTDOWN_MESSAGE, reason: 'a config change' },
      expect.any(Function),
    );
    expect(servers).toHaveLength(1);

    servers[0].exit(0);
    await flush();

    expect(servers).toHaveLength(2);

    // The restart is over once the new server listens: a change meanwhile waits for it.
    const settledEarly = await Promise.race([restarted.then(() => true), flush().then(() => false)]);

    expect(settledEarly).toBe(false);

    servers[1].ready();
    await restarted;

    expect(createWatcher).toHaveBeenCalledTimes(1);
  });

  it('keeps the running server when the pp-dev config cannot be loaded', async () => {
    const { servers, restart, output } = setup({ checkConfig: () => Promise.reject(new Error('Unexpected "}"')) });

    servers[0].ready();
    await restart();

    expect(servers[0].send).not.toHaveBeenCalled();
    expect(servers).toHaveLength(1);
    expect(output()).toContain('could not be loaded, the dev server keeps running: Unexpected "}"');
  });

  // `send()` on a channel that closed before the process's `exit` reports ERR_IPC_CHANNEL_CLOSED
  // through an `error` event when it gets no callback, and nothing listened for it.
  it('takes a shutdown message the closed channel cannot deliver as sent', async () => {
    const { servers, restart } = setup();

    servers[0].ready();
    servers[0].send.mockImplementation((_message: unknown, callback: (error: Error) => void) => {
      callback(new Error('Channel closed'));

      return false;
    });

    const restarted = restart();

    await flush();

    // The users asked for, then the stop; neither waits for an answer the channel cannot bring.
    expect(servers[0].send).toHaveBeenCalledTimes(2);

    servers[0].exit(0);
    await flush();
    servers[1].ready();
    await restarted;

    expect(servers).toHaveLength(2);
  });

  it('kills a server that does not stop in time, and starts the new one', async () => {
    const { servers, restart, output } = setup();

    servers[0].ready();

    const restarted = restart();

    await vi.waitFor(() => expect(servers[0].kill).toHaveBeenCalledWith('SIGKILL'));
    expect(output()).toContain('did not stop within 30 ms');

    servers[0].exit(null, 'SIGKILL');
    await flush();

    expect(servers).toHaveLength(2);

    servers[1].ready();
    await restarted;
  });

  // A process the OS could not start (EAGAIN, EMFILE) emits `error` and never `exit`: the event
  // ended the supervisor, nobody listening, and the restart never settled.
  it('waits for the next change when the server process could not be started after one', async () => {
    const { servers, processRef, restart, output } = setup();

    servers[0].ready();

    const restarted = restart();

    await flush();
    servers[0].exit(0);
    await flush();
    servers[1].emit('error', new Error('spawn EAGAIN'));
    await restarted;

    expect(processRef.exit).not.toHaveBeenCalled();
    expect(output()).toContain(
      'did not start after the config change (spawn EAGAIN); fix the config and save it again',
    );

    void restart();
    await flush();

    expect(servers).toHaveLength(3);
  });

  it('exits with 1 when the first server process could not be started', async () => {
    const { servers, processRef } = setup();

    servers[0].emit('error', new Error('spawn EMFILE'));
    await flush();

    expect(processRef.exit).toHaveBeenCalledWith(1);
  });

  it('waits for the next change when the server fails to start after one', async () => {
    const { servers, processRef, restart, output } = setup();

    servers[0].ready();

    const restarted = restart();

    await flush();
    servers[0].exit(0);
    await flush();
    servers[1].exit(1);
    await restarted;

    expect(processRef.exit).not.toHaveBeenCalled();
    expect(output()).toContain('did not start after the config change (code 1); fix the config and save it again');

    void restart();
    await flush();

    expect(servers).toHaveLength(3);
  });

  it('exits with its code when the running server exits on its own', async () => {
    const { servers, processRef, watcher, output } = setup();

    servers[0].ready();
    servers[0].exit(1);
    await flush();

    expect(output()).toContain('The dev server exited (code 1)');
    expect(watcher.close).toHaveBeenCalledTimes(1);
    expect(processRef.exit).toHaveBeenCalledWith(1);
  });

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'])(
    'on %s asks the server to shut down and exits with its code',
    async (signal) => {
      const { servers, processRef, watcher } = setup();

      servers[0].ready();
      processRef.emit(signal);
      await flush();

      expect(servers[0].send).toHaveBeenCalledWith(
        { type: SUPERVISOR_SHUTDOWN_MESSAGE, reason: signal },
        expect.any(Function),
      );
      expect(processRef.exit).not.toHaveBeenCalled();

      servers[0].exit(0);
      await flush();

      expect(watcher.close).toHaveBeenCalledTimes(1);
      expect(processRef.exit).toHaveBeenCalledWith(0);
    },
  );

  // The forced kill resolved with no code, reported as 0: a shutdown that did not finish read as clean.
  it('exits with 1 when the server had to be killed on a signal', async () => {
    const { servers, processRef, output } = setup();

    servers[0].ready();
    processRef.emit('SIGTERM');

    await vi.waitFor(() => expect(servers[0].kill).toHaveBeenCalledWith('SIGKILL'));
    expect(output()).toContain('did not stop within 30 ms');

    servers[0].exit(null, 'SIGKILL');
    await flush();

    expect(processRef.exit).toHaveBeenCalledWith(1);
  });

  it('asks once on a second signal, and ignores a config change while shutting down', async () => {
    const { servers, processRef, restart } = setup();

    servers[0].ready();
    processRef.emit('SIGINT');
    processRef.emit('SIGINT');
    await restart();
    await flush();

    expect(servers[0].send).toHaveBeenCalledTimes(1);
    expect(servers).toHaveLength(1);
  });

  it('exits with 0 on a signal when no server is running', async () => {
    const { servers, processRef, restart } = setup();

    servers[0].ready();

    const restarted = restart();

    await flush();
    servers[0].exit(0);
    await flush();
    servers[1].exit(1);
    await restarted;

    processRef.emit('SIGTERM');
    await flush();

    expect(processRef.exit).toHaveBeenCalledWith(0);
  });

  it('kills the server when the supervisor process exits for any reason', () => {
    const { servers, processRef } = setup();

    processRef.emit('exit');

    expect(servers[0].kill).toHaveBeenCalledWith('SIGKILL');
  });
});

/**
 * PP-4840: every restart of `pp-dev next` starts a new server process, and the users added in the dev
 * panel and the login on localhost lived in the old one only: a config change or a switch of the MI
 * environment lost them all. The supervisor now asks the running process for them before it stops it,
 * and hands them to the next one when it asks as it starts.
 */
describe('superviseNextServer — handing the users over', () => {
  afterEach(() => {
    delete process.env.PP_DEV_SWITCHED_ENV;
    delete process.env.PP_DEV_ENV_SWITCH_FAILURE;
    delete process.env.PP_DEV_ENV_SWITCH_PENDING;
  });

  const handedTo = (server: FakeServer) =>
    server.send.mock.calls
      .filter(([message]) => message?.type === SUPERVISOR_USERS_MESSAGE)
      .map(([message]) => (message as { users: unknown }).users);

  const askedForUsers = (server: FakeServer) =>
    server.send.mock.calls.filter(([message]) => message?.type === SUPERVISOR_USERS_REQUEST_MESSAGE).length;

  it('has none for the first server process', () => {
    const { servers } = setup();

    servers[0].askForUsers();

    expect(handedTo(servers[0])).toEqual([null]);
  });

  it('asks the running server for its users before it stops it on a config change, and hands them to the next', async () => {
    const { servers, restart } = setup();

    servers[0].users = { alice: 'token' };
    servers[0].ready();

    const restarted = restart();

    await flush();

    const sent = servers[0].send.mock.calls.map(([message]) => message?.type);

    expect(sent).toEqual([SUPERVISOR_USERS_REQUEST_MESSAGE, SUPERVISOR_SHUTDOWN_MESSAGE]);

    servers[0].exit(0);
    await flush();
    servers[1].askForUsers();

    expect(handedTo(servers[1])).toEqual([{ alice: 'token' }]);

    servers[1].ready();
    await restarted;
  });

  it('hands them over on a switch of the MI environment, also to a server started again after a failed one', async () => {
    const { servers } = setup();

    servers[0].users = { alice: 'token' };
    servers[0].ready();
    servers[0].emit('message', { type: SUPERVISOR_ENV_SWITCH_MESSAGE, name: 'stg70' });
    await flush();

    expect(askedForUsers(servers[0])).toBe(1);

    servers[0].exit(0);
    await flush();
    servers[1].askForUsers();

    expect(handedTo(servers[1])).toEqual([{ alice: 'token' }]);

    // It does not start in stg70: the server started again as it was gets the users of the one before.
    servers[1].users = { changed: 'by the failed one' };
    servers[1].exit(1);
    await flush();

    expect(askedForUsers(servers[1])).toBe(0);

    servers[2].askForUsers();

    expect(handedTo(servers[2])).toEqual([{ alice: 'token' }]);
  });

  it('keeps the users it has when the config refuses a switch', async () => {
    const { servers } = setup({
      checkConfig: async () => {
        if (process.env.PP_DEV_SWITCHED_ENV === 'nourl') {
          throw new Error('MI environment "nourl" has no URL');
        }
      },
    });

    servers[0].ready();
    servers[0].emit('message', { type: SUPERVISOR_ENV_SWITCH_MESSAGE, name: 'nourl' });
    await flush();

    expect(askedForUsers(servers[0])).toBe(0);
  });

  it('stops a server that does not answer all the same, and hands the next the users it had', async () => {
    const { servers, restart } = setup();

    servers[0].users = { alice: 'token' };
    servers[0].ready();

    let restarted = restart();

    await flush();
    servers[0].exit(0);
    await flush();
    servers[1].askForUsers();
    servers[1].users = undefined;
    servers[1].ready();
    await restarted;

    restarted = restart();
    await vi.waitFor(() => expect(shutdownsSent(servers[1])).toBe(1));
    servers[1].exit(0);
    await flush();
    servers[2].askForUsers();
    servers[2].ready();
    await restarted;

    expect(handedTo(servers[2])).toEqual([{ alice: 'token' }]);
  });

  // The server process exiting while it was asked for its users ended the supervisor, as an exit while it
  // ran does, and the restart started a server that pp-dev's exit then ended.
  it('goes on with the restart when the server exits while it is asked for its users', async () => {
    const { servers, restart, processRef } = setup();

    servers[0].users = { alice: 'token' };
    servers[0].ready();

    let restarted = restart();

    await vi.waitFor(() => expect(shutdownsSent(servers[0])).toBe(1));
    servers[0].exit(0);
    await vi.waitFor(() => expect(servers).toHaveLength(2));
    servers[1].ready();
    await restarted;

    // It does not answer, and exits on its own meanwhile.
    servers[1].users = undefined;
    restarted = restart();
    await flush();
    expect(askedForUsers(servers[1])).toBe(1);
    expect(shutdownsSent(servers[1])).toBe(0);
    servers[1].exit(1);
    await vi.waitFor(() => expect(servers).toHaveLength(3));
    servers[2].askForUsers();
    servers[2].ready();
    await restarted;

    expect(processRef.exit).not.toHaveBeenCalled();
    expect(handedTo(servers[2])).toEqual([{ alice: 'token' }]);

    // The same on a switch of the MI environment.
    servers[2].users = undefined;
    servers[2].emit('message', { type: SUPERVISOR_ENV_SWITCH_MESSAGE, name: 'stg70' });
    await flush();
    expect(askedForUsers(servers[2])).toBe(1);
    expect(shutdownsSent(servers[2])).toBe(0);
    servers[2].exit(1);
    await vi.waitFor(() => expect(servers).toHaveLength(4));
    servers[3].askForUsers();
    servers[3].ready();
    await flush();

    expect(processRef.exit).not.toHaveBeenCalled();
    expect(handedTo(servers[3])).toEqual([{ alice: 'token' }]);
  });

  it('only hands them to the running server process', () => {
    const { servers } = setup();
    const stray = servers[0];

    stray.exit(1);
    stray.askForUsers();

    expect(handedTo(stray)).toEqual([]);
  });
});

describe('the server process side — users', () => {
  it('asks the supervisor for the users of the process before, and resolves with its answer', async () => {
    const proc = Object.assign(new EventEmitter(), { send: vi.fn() });
    const taken = takeUsersFromSupervisor(proc as never);

    expect(proc.send).toHaveBeenCalledWith({ type: SUPERVISOR_USERS_REQUEST_MESSAGE }, expect.any(Function));

    proc.emit('message', { type: SUPERVISOR_USERS_MESSAGE, users: { alice: 'token' } });

    await expect(taken).resolves.toEqual({ alice: 'token' });
    expect(proc.listenerCount('message')).toBe(0);
  });

  it('starts without when there is no supervisor, it has none, or it does not answer in time', async () => {
    await expect(takeUsersFromSupervisor(new EventEmitter() as never)).resolves.toBeUndefined();

    const proc = Object.assign(new EventEmitter(), { send: vi.fn() });
    const none = takeUsersFromSupervisor(proc as never);

    proc.emit('message', { type: SUPERVISOR_USERS_MESSAGE, users: null });

    await expect(none).resolves.toBeUndefined();
    await expect(takeUsersFromSupervisor(proc as never, 10)).resolves.toBeUndefined();
    expect(proc.listenerCount('message')).toBe(0);
  });

  it('starts without when the channel cannot take the request', async () => {
    const proc = Object.assign(new EventEmitter(), {
      send: vi.fn((_message: unknown, callback: (error: Error | null) => void) => callback(new Error('closed'))),
    });

    await expect(takeUsersFromSupervisor(proc as never)).resolves.toBeUndefined();
  });

  it("answers the supervisor's requests with the users of now", () => {
    const proc = Object.assign(new EventEmitter(), { send: vi.fn() });
    let users: unknown = { alice: 'token' };
    const stop = answerUsersRequests(() => users, proc as never);

    proc.emit('message', { type: SUPERVISOR_USERS_REQUEST_MESSAGE });
    users = { bob: 'token' };
    proc.emit('message', { type: SUPERVISOR_USERS_REQUEST_MESSAGE });
    proc.emit('message', { type: SUPERVISOR_READY_MESSAGE });

    expect(proc.send.mock.calls).toEqual([
      [{ type: SUPERVISOR_USERS_MESSAGE, users: { alice: 'token' } }, expect.any(Function)],
      [{ type: SUPERVISOR_USERS_MESSAGE, users: { bob: 'token' } }, expect.any(Function)],
    ]);

    stop();
    proc.emit('message', { type: SUPERVISOR_USERS_REQUEST_MESSAGE });

    expect(proc.send).toHaveBeenCalledTimes(2);
  });
});

describe('the server process side', () => {
  it('is marked by the environment', () => {
    expect(isNextServerProcess({})).toBe(false);
    expect(isNextServerProcess({ [NEXT_SERVER_PROCESS_ENV]: '1' })).toBe(true);
  });

  it('reports readiness after what was logged is written, and not at all without a supervisor', () => {
    const send = vi.fn();
    const write = vi.fn((_chunk: string, callback: () => void) => callback());

    reportNextServerReady({ send, stdout: { write } } as never);

    expect(write).toHaveBeenCalledWith('', expect.any(Function));
    // With a callback: a message the closed channel cannot take must not become an `error` event.
    expect(send).toHaveBeenCalledWith({ type: SUPERVISOR_READY_MESSAGE }, expect.any(Function));

    reportNextServerReady({ stdout: { write } } as never);

    expect(write).toHaveBeenCalledTimes(1);
  });
});

// The server process loads the `.env` files before the config, so a config that reads a value from
// them is valid there. The supervisor's check loaded the config alone: such a config failed it on
// every save, and no change to it was ever applied.
describe("the supervisor's config check", () => {
  let root: string;

  afterEach(() => {
    delete process.env.MI_SUPERVISOR_URL;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('loads the .env files of the mode first, as the server process does', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-dev-supervisor-env-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"env-app"}');
    fs.writeFileSync(path.join(root, '.env'), 'MI_SUPERVISOR_URL=https://mi.example.com\n');
    fs.writeFileSync(
      path.join(root, 'pp-dev.config.mjs'),
      [
        'const url = process.env.MI_SUPERVISOR_URL;',
        "if (!url) throw new Error('MI_SUPERVISOR_URL is not set');",
        "export default { mi: { url }, app: { id: 1, type: 'template' } };",
        '',
      ].join('\n'),
    );

    await expect(loadPPDevConfigAfresh(root, 'development')).resolves.toBeUndefined();
  });

  // A project whose pp-dev config lives in next.config alone (`withPPDev()`) has no standalone
  // config: the check validated an empty one in its place and refused every change.
  it('passes a project whose pp-dev config lives in next.config alone', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-dev-supervisor-next-only-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"next-only-app"}');
    fs.writeFileSync(path.join(root, 'next.config.mjs'), 'export default {};\n');

    await expect(loadPPDevConfigAfresh(root, 'development')).resolves.toBeUndefined();
  });

  // Review of #402: with `envs.staging` from `withPPDev()`, `pp-dev next --env staging` started, but
  // the check of the standalone file refused every change to it ("Unknown MI environment").
  it('passes a standalone config without the environment that withPPDev() adds', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-dev-supervisor-env-elsewhere-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"split-app"}');
    fs.writeFileSync(
      path.join(root, 'pp-dev.config.mjs'),
      "export default { mi: { url: 'https://mi.example.com' }, app: { id: 1, type: 'template' } };\n",
    );
    vi.stubEnv('MI_ENV', 'staging');

    try {
      await expect(loadPPDevConfigAfresh(root, 'development')).resolves.toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // A config file that exports nothing counted as no config: the check passed, the working server
  // was stopped, and the new one refused the empty config.
  it('refuses a config file that exports nothing', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-dev-supervisor-null-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"null-app"}');
    fs.writeFileSync(path.join(root, 'pp-dev.config.mjs'), 'export default null;\n');

    await expect(loadPPDevConfigAfresh(root, 'development')).rejects.toThrow(/mi\.url/);
  });

  it('refuses a broken package.json config', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-dev-supervisor-pkg-'));
    fs.writeFileSync(
      path.join(root, 'package.json'),
      '{"name":"pkg-app","pp-dev":{"mi":{"url":"https://mi.example.com"},"app":{"id":1,"type":"template"},"sync":{"buildTimeoutMs":0}}}',
    );

    await expect(loadPPDevConfigAfresh(root, 'development')).rejects.toThrow(/sync\.buildTimeoutMs/);
  });

  // A config that loads but the server process refuses passed the check: the running server was
  // stopped, and the new one refused the config, leaving none.
  it('refuses a config the server process would refuse, before the running server is stopped', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-dev-supervisor-invalid-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"invalid-app"}');
    fs.writeFileSync(
      path.join(root, 'pp-dev.config.mjs'),
      "export default { mi: { url: 'https://mi.example.com' }, app: { id: 1, type: 'template' }, sync: { buildTimeoutMs: 0 } };\n",
    );

    await expect(loadPPDevConfigAfresh(root, 'development')).rejects.toThrow(/sync\.buildTimeoutMs/);
  });
});

// PP-4840 phase 4: the dev panel's switch to another MI environment, under `pp-dev next`.
describe('superviseNextServer — switching the MI environment', () => {
  afterEach(() => {
    delete process.env.PP_DEV_SWITCHED_ENV;
    delete process.env.PP_DEV_ENV_SWITCH_FAILURE;
    delete process.env.PP_DEV_ENV_SWITCH_PENDING;
  });

  const ask = (server: FakeServer, name: string) =>
    server.emit('message', { type: SUPERVISOR_ENV_SWITCH_MESSAGE, name });

  it('starts a server process with the choice, after checking the config with it', async () => {
    let checkedWith: string | undefined;
    const { servers, output } = setup({
      checkConfig: async () => {
        checkedWith = process.env.PP_DEV_SWITCHED_ENV;
      },
    });

    servers[0].ready();
    ask(servers[0], 'stg70');
    await flush();

    expect(checkedWith).toBe('stg70');
    expect(servers[0].send).toHaveBeenCalledWith(
      { type: SUPERVISOR_SHUTDOWN_MESSAGE, reason: 'a switch to the MI environment stg70' },
      expect.any(Function),
    );

    servers[0].exit(0);
    await flush();

    // forkNextServer passes this process's environment: the new server works with the choice.
    expect(servers).toHaveLength(2);
    expect(process.env.PP_DEV_SWITCHED_ENV).toBe('stg70');
    expect(output()).toContain('Switching to the MI environment stg70');
  });

  it('keeps the running server and tells it why when the config refuses the choice', async () => {
    const { servers } = setup({
      checkConfig: async () => {
        if (process.env.PP_DEV_SWITCHED_ENV === 'nourl') {
          throw new Error('MI environment "nourl" has no URL');
        }
      },
    });

    servers[0].ready();
    ask(servers[0], 'nourl');
    await flush();

    expect(servers[0].send).toHaveBeenCalledWith(
      {
        type: SUPERVISOR_ENV_SWITCH_FAILED_MESSAGE,
        name: 'nourl',
        error: expect.stringContaining('has no URL'),
      },
      expect.any(Function),
    );
    expect(servers[0].send).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: SUPERVISOR_SHUTDOWN_MESSAGE }),
      expect.any(Function),
    );
    expect(servers).toHaveLength(1);
    expect(process.env.PP_DEV_SWITCHED_ENV).toBeUndefined();
  });

  // The running server is stopped before the new one starts: without a second start, a failed one
  // left no server at all.
  it('takes the choice back and starts the server again as it was when the new one does not start', async () => {
    process.env.PP_DEV_SWITCHED_ENV = 'before';

    const { servers, output } = setup();
    let startedWith: string | undefined;

    servers[0].ready();
    ask(servers[0], 'stg70');
    await flush();
    servers[0].exit(0);
    await flush();
    servers[1].exit(1);
    await flush();

    startedWith = process.env.PP_DEV_SWITCHED_ENV;

    expect(startedWith).toBe('before');
    expect(servers).toHaveLength(3);
    expect(output()).toContain('did not start in the MI environment stg70: starting it again as it was');
  });

  // The process that told the tabs of the switch is gone, and the one started again had no word of
  // it: the tabs waited for stg70 until their timeout.
  it('starts the server again with why the switch failed, for the tabs that wait for it', async () => {
    const { servers } = setup();

    servers[0].ready();
    ask(servers[0], 'stg70');
    await flush();
    servers[0].exit(0);
    await flush();
    servers[1].exit(1);
    await flush();
    servers[2].ready();
    await flush();

    expect(getEnvSwitchFailure(servers[1].env)).toBeUndefined();
    expect(getEnvSwitchFailure(servers[2].env)).toEqual({
      name: 'stg70',
      error: expect.stringContaining('did not start in stg70'),
    });
    // Not the processes started after it.
    expect(getEnvSwitchFailure()).toBeUndefined();
  });

  it('switches after a restart that runs, not alongside it', async () => {
    const { servers, restart } = setup();

    servers[0].ready();

    const restarting = restart();

    await flush();
    ask(servers[0], 'stg70');
    await flush();

    // Only the restart's stop so far.
    expect(shutdownsSent(servers[0])).toBe(1);

    servers[0].exit(0);
    await flush();
    servers[1].ready();
    await restarting;
    await flush();

    // The switch was asked by a server process that has gone since: the one the restart started is
    // what it stops now.
    expect(servers).toHaveLength(2);
    expect(servers[1].send).toHaveBeenCalledWith(
      { type: SUPERVISOR_SHUTDOWN_MESSAGE, reason: 'a switch to the MI environment stg70' },
      expect.any(Function),
    );
    // The restart's server process came while the switch waited: it took no sync the switch ends.
    expect(servers[1].env?.PP_DEV_ENV_SWITCH_PENDING).toBe('stg70');

    servers[1].exit(0);
    await flush();

    // The switch's own takes them.
    expect(servers[2].env?.PP_DEV_ENV_SWITCH_PENDING).toBeUndefined();
    expect(process.env.PP_DEV_ENV_SWITCH_PENDING).toBeUndefined();
  });

  // The server that asked was stopped by the restart the switch waited for: the refusal went to its
  // closed channel, and the tabs, the new server's now, waited until their timeout.
  it('tells the running server of a switch refused after a restart stopped the one that asked', async () => {
    const { servers, restart } = setup({
      checkConfig: async () => {
        if (process.env.PP_DEV_SWITCHED_ENV === 'nourl') {
          throw new Error('MI environment "nourl" has no URL');
        }
      },
    });

    servers[0].ready();

    const restarting = restart();

    await flush();
    ask(servers[0], 'nourl');
    await flush();
    servers[0].exit(0);
    await flush();
    servers[1].ready();
    await restarting;
    await flush();

    const refusal = {
      type: SUPERVISOR_ENV_SWITCH_FAILED_MESSAGE,
      name: 'nourl',
      error: expect.stringContaining('has no URL'),
    };

    expect(servers[0].send).toHaveBeenCalledWith(refusal, expect.any(Function));
    expect(servers[1].send).toHaveBeenCalledWith({ ...refusal, unrequested: true }, expect.any(Function));
    expect(servers).toHaveLength(2);
  });

  it('hands a server process the refusals of switches it did not ask for, and only those', async () => {
    const proc = Object.assign(new EventEmitter(), { send: vi.fn() });
    const unrequested = vi.fn();
    const stop = onUnrequestedEnvSwitchFailure(unrequested, proc as never);
    const result = requestEnvSwitchFromSupervisor('nourl', proc as never);
    let settled = false;

    void result.then(() => (settled = true));

    proc.emit('message', {
      type: SUPERVISOR_ENV_SWITCH_FAILED_MESSAGE,
      name: 'nourl',
      error: 'no URL',
      unrequested: true,
    });
    await flush();

    expect(unrequested).toHaveBeenCalledWith({ name: 'nourl', error: 'no URL' });
    expect(settled).toBe(false);

    proc.emit('message', { type: SUPERVISOR_ENV_SWITCH_FAILED_MESSAGE, name: 'nourl', error: 'no URL' });

    await expect(result).resolves.toEqual({ ok: false, error: 'no URL' });
    expect(unrequested).toHaveBeenCalledTimes(1);
    stop();
  });

  it('asks the supervisor from the server process, and resolves with its refusal', async () => {
    const proc = Object.assign(new EventEmitter(), { send: vi.fn() });
    const result = requestEnvSwitchFromSupervisor('stg70', proc as never);

    expect(proc.send).toHaveBeenCalledWith(
      { type: SUPERVISOR_ENV_SWITCH_MESSAGE, name: 'stg70' },
      expect.any(Function),
    );

    proc.emit('message', { type: SUPERVISOR_ENV_SWITCH_FAILED_MESSAGE, name: 'stg70', error: 'no URL' });

    await expect(result).resolves.toEqual({ ok: false, error: 'no URL' });
  });

  it('has nobody to ask without a supervisor', async () => {
    await expect(requestEnvSwitchFromSupervisor('stg70', new EventEmitter() as never)).resolves.toMatchObject({
      ok: false,
    });
  });
});
