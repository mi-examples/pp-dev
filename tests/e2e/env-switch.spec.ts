/**
 * E2E tests for switching the MI environment from the dev panel (PP-4840 phase 4), with the real
 * commands of the test fixtures against mock-mi: what the panel sends over its WebSocket restarts
 * the dev server in the chosen environment.
 *
 * - `pp-dev` restarts its Vite server in the same process; `pp-dev next` asks its supervisor, which
 *   starts a new server process.
 * - A choice the config refuses keeps the running server, which tells the tabs why, also in
 *   `GET /@api/environment` (`failedSwitch`).
 * - `pp-dev next`: a server process that doesn't start in the choice (a config only it can't load)
 *   gets a server started again in the environment it had, which says why to the tabs waiting.
 * - The choice lasts across a restart on a config change, until pp-dev stops.
 */
import { describe, it, beforeAll, afterAll, expect } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { WebSocket } from 'ws';
import { startMockMiServer, type MockMiServer } from '../mock-mi/server.js';
import { startDevServer, type DevServerProcess } from './helpers/pp-dev-process.js';
import { PP_DEV_HMR_WS_PATH, type EnvironmentResponse } from '../../src/shared/ws-messages.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const URL_IN_CONFIG = /url:\s*['"]https?:\/\/[^'"]+['"]/;
const RUNNING = /pp-dev Next\.js server running|PP-DEV v\d/;
const BACKEND_URL = /Backend URL: (\S+)/;
const REFUSED = 'the refused environment (e2e)';
const CRASHED = 'the environment its server process cannot start in (e2e)';

interface PanelMessage {
  event: string;
  data: Record<string, unknown>;
}

interface Fixture {
  name: string;
  dir: string;
  port: number;
  args: string[];
  /** Whether the server runs in a process of its own, which a switch starts anew (`pp-dev next`). */
  serverProcess: boolean;
  /** The dev panel's WebSocket: Vite's HMR one (with its token), or pp-dev's own under Next.js. */
  panelSocket(port: number): Promise<WebSocket>;
}

// Ports of their own, apart from the other suites' and the Playwright runner's (3105–3107).
const fixtures: Fixture[] = [
  {
    name: 'pp-dev (Vite)',
    dir: path.resolve(__dirname, '../test-commonjs'),
    port: 3117,
    args: ['--port', '3117', '--strictPort'],
    serverProcess: false,
    async panelSocket(port) {
      const base = `localhost:${port}/pl/test-commonjs/`;
      // Vite takes a WebSocket only with the token its client is served with.
      const client = await fetch(`http://${base}@vite/client`).then((response) => response.text());
      const token = /const wsToken = "([^"]+)"/.exec(client)?.[1];

      if (!token) {
        throw new Error('No WebSocket token in /@vite/client');
      }

      return new WebSocket(`ws://${base}?token=${token}`, 'vite-hmr');
    },
  },
  {
    name: 'pp-dev next',
    dir: path.resolve(__dirname, '../test-nextjs'),
    port: 3118,
    args: ['--port', '3118'],
    serverProcess: true,
    async panelSocket(port) {
      return new WebSocket(`ws://localhost:${port}${PP_DEV_HMR_WS_PATH}`);
    },
  },
];

/**
 * The fixture's `pp-dev.config.ts` with three named environments: `other`, the same mock-mi under
 * another host; `refused`, which the config throws on when it is chosen (as a config a restart
 * can't load); and `crashed`, which it throws on only in `pp-dev next`'s server process, past the
 * supervisor's check (as a config only `next.config` gets wrong). Restored after the suite.
 */
function configWithEnvironments(configPath: string, defaultUrl: string, otherUrl: string) {
  const original = fs.readFileSync(configPath, 'utf-8');
  const withEnvironments = () => {
    const environments = ['other', 'refused', 'crashed'].map(
      (name) => `$1  ${name}: { url: '${otherUrl}', appId: 937 },\n`,
    );
    const patched = original
      .replace(URL_IN_CONFIG, `url: '${defaultUrl}'`)
      .replace(/^( *)app: \{/m, `$1envs: {\n${environments.join('')}$1},\n$1app: {`)
      .replace(
        /^(import .*\r?\n)/m,
        `$1\nif (process.env.PP_DEV_SWITCHED_ENV === 'refused') {\n  throw new Error('${REFUSED}');\n}\n\n` +
          `if (process.env.PP_DEV_SWITCHED_ENV === 'crashed' && process.env.PP_DEV_NEXT_SERVER_PROCESS === '1') {\n` +
          `  throw new Error('${CRASHED}');\n}\n`,
      );

    if (!patched.includes('envs:') || !patched.includes(REFUSED) || !patched.includes(defaultUrl)) {
      throw new Error(`Could not add the environments to ${configPath}`);
    }

    return patched;
  };

  fs.writeFileSync(configPath, withEnvironments());

  return {
    /** The same config saved again, with a change the watcher restarts on. */
    touch() {
      fs.writeFileSync(configPath, `${withEnvironments()}\n// saved again (e2e)\n`);
    },
    restore() {
      fs.writeFileSync(configPath, original);
    },
  };
}

/** Resolves once `count` lines match `pattern`; rejects after `timeoutMs` with the output so far. */
function waitForLines(server: DevServerProcess, pattern: RegExp, count: number, timeoutMs = 60_000): Promise<void> {
  const started = Date.now();

  return new Promise((resolve, reject) => {
    const check = () => {
      if (server.lines.filter((line) => pattern.test(line)).length >= count) {
        resolve();
      } else if (server.proc.exitCode !== null) {
        reject(new Error(`Exited with ${server.proc.exitCode} before ${count} × ${pattern}`));
      } else if (Date.now() - started > timeoutMs) {
        reject(new Error(`Timeout waiting for ${count} × ${pattern}:\n${server.lines.slice(-40).join('\n')}`));
      } else {
        setTimeout(check, 100);
      }
    };

    check();
  });
}

const countLines = (server: DevServerProcess, pattern: RegExp) =>
  server.lines.filter((line) => pattern.test(line)).length;

const lastBackendUrl = (server: DevServerProcess) =>
  server.lines
    .map((line) => BACKEND_URL.exec(line)?.[1])
    .filter(Boolean)
    .at(-1);

/** Resolves once the last backend URL the server reported is `url` (it is logged as the server sets up). */
async function waitForBackendUrl(server: DevServerProcess, url: string, timeoutMs = 30_000): Promise<void> {
  const started = Date.now();

  while (lastBackendUrl(server) !== url) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`The dev server did not report ${url} within ${timeoutMs / 1000} s`);
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function environment(port: number): Promise<EnvironmentResponse> {
  const response = await fetch(`http://localhost:${port}/@api/environment`, { signal: AbortSignal.timeout(10_000) });

  expect(response.status).toBe(200);

  return (await response.json()) as EnvironmentResponse;
}

/** Polls `GET /@api/environment` until it answers with `name`, as a tab waiting for the switch does. */
async function waitForEnvironment(port: number, name: string, timeoutMs = 90_000): Promise<EnvironmentResponse> {
  const started = Date.now();

  for (;;) {
    try {
      const answer = await environment(port);

      if (answer.current === name) {
        return answer;
      }
    } catch {
      // The server is restarting.
    }

    if (Date.now() - started > timeoutMs) {
      throw new Error(`The dev server did not answer with ${name} within ${timeoutMs / 1000} s`);
    }

    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * Sends `env:switch` as the panel does, and resolves with the first of `events` the server sends
 * back. The socket closes after it. With `syncWhileSwitching`, a Sync is asked once the server says
 * the switch begins, and its answer comes as `sync`.
 */
async function askToSwitch(
  fixture: Fixture,
  name: string,
  events: string[],
  { syncWhileSwitching = false } = {},
): Promise<PanelMessage & { sync?: Record<string, unknown> }> {
  const ws = await fixture.panelSocket(fixture.port);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`None of ${events.join(', ')} within 30 s`));
    }, 30_000);
    let told: PanelMessage | undefined;
    const send = (event: string, data: unknown) => ws.send(JSON.stringify({ type: 'custom', event, data }));
    const done = (sync?: Record<string, unknown>) => {
      clearTimeout(timer);
      ws.close();
      resolve({ ...told!, ...(sync ? { sync } : {}) });
    };

    ws.on('open', () => send('env:switch', { name }));
    ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as { type?: string; event?: string; data?: Record<string, unknown> };

      if (message.type !== 'custom' || !message.event) {
        return;
      }

      if (!told && events.includes(message.event)) {
        told = { event: message.event, data: message.data ?? {} };

        if (syncWhileSwitching && message.event === 'env:switching') {
          send('template:sync', {});
        } else {
          done();
        }
      } else if (told && message.event === 'template:sync:response') {
        done(message.data ?? {});
      }
    });
    ws.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe('switching the MI environment from the dev panel', { timeout: 180_000 }, () => {
  let mockMi: MockMiServer;
  /** The same mock-mi under another host: another MI instance the server can still reach. */
  let otherMiUrl: string;

  beforeAll(async () => {
    mockMi = await startMockMiServer({ mode: 'replay', cassetteName: 'startup' });
    otherMiUrl = mockMi.url.replace('localhost', '127.0.0.1');
  });

  afterAll(async () => {
    await mockMi?.close();
  });

  for (const fixture of fixtures) {
    describe(fixture.name, () => {
      let config: ReturnType<typeof configWithEnvironments>;
      let server: DevServerProcess;

      beforeAll(async () => {
        config = configWithEnvironments(path.join(fixture.dir, 'pp-dev.config.ts'), mockMi.url, otherMiUrl);
        // `npm run dev`, so npm resolves the node binary (process.execPath may be an nvm4w shim).
        server = startDevServer('npm', ['run', 'dev', '--', ...fixture.args], {
          cwd: fixture.dir,
          shell: true,
          echo: true,
        });
        await server.waitForLine(/Config file watcher started/i, 90_000);
      }, 120_000);

      afterAll(() => {
        server?.kill();
        config?.restore();
      });

      it('offers the environments of its config, and can switch', async () => {
        const answer = await environment(fixture.port);

        expect(answer.current).toBe('default');
        expect(answer.canSwitch).toBe(true);
        expect(answer.environments.map((choice) => choice.name)).toEqual(['default', 'other', 'refused', 'crashed']);
        expect(lastBackendUrl(server)).toBe(mockMi.url);
      });

      it('restarts in the environment the panel chose', async () => {
        const startsBefore = countLines(server, RUNNING);
        const told = await askToSwitch(fixture, 'other', ['env:switching', 'env:switch:failed'], {
          syncWhileSwitching: true,
        });

        expect(told).toMatchObject({ event: 'env:switching', data: { name: 'other' } });
        // The restart would end it, the backup half-saved or the upload half-sent.
        expect(told.sync).toEqual({
          error: expect.stringContaining('switching to the MI environment other'),
        });

        await waitForEnvironment(fixture.port, 'other');
        await waitForBackendUrl(server, otherMiUrl);

        expect(countLines(server, RUNNING)).toBeGreaterThan(startsBefore);
        expect(server.lines.some((line) => line.includes('Switching to the MI environment other'))).toBe(true);
      });

      it('keeps the running server when the config refuses the choice, and says why', async () => {
        const startsBefore = countLines(server, RUNNING);
        const told = await askToSwitch(fixture, 'refused', ['env:switch:failed']);

        expect(told.event).toBe('env:switch:failed');
        expect(told.data).toMatchObject({ name: 'refused', error: expect.stringContaining(REFUSED) });

        const answer = await environment(fixture.port);

        expect(answer.current).toBe('other');
        expect(answer.failedSwitch).toEqual({ name: 'refused', error: expect.stringContaining(REFUSED) });
        expect(countLines(server, RUNNING)).toBe(startsBefore);
      });

      // The process that told the tabs of the switch is gone: they waited for it until their timeout.
      it.runIf(fixture.serverProcess)(
        'starts the server again as it was when the new one does not start, and says why',
        async () => {
          const told = await askToSwitch(fixture, 'crashed', ['env:switching', 'env:switch:failed']);

          expect(told).toEqual({ event: 'env:switching', data: { name: 'crashed' } });

          await waitForLines(
            server,
            /did not start in the MI environment crashed: starting it again as it was/,
            1,
            90_000,
          );

          // What a tab waiting for the switch reads from the server started again.
          const started = Date.now();
          let answer: EnvironmentResponse | undefined;

          while (answer?.failedSwitch?.name !== 'crashed' && Date.now() - started < 90_000) {
            await new Promise((resolve) => setTimeout(resolve, 500));
            answer = await environment(fixture.port).catch(() => undefined);
          }

          expect(answer?.current).toBe('other');
          expect(answer?.failedSwitch).toEqual({
            name: 'crashed',
            error: expect.stringContaining('did not start in crashed'),
          });
          await waitForBackendUrl(server, otherMiUrl);
        },
      );

      it('keeps the choice across a restart on a config change', async () => {
        const startsBefore = countLines(server, RUNNING);

        config.touch();

        await waitForLines(server, RUNNING, startsBefore + 1, 90_000);

        const answer = await waitForEnvironment(fixture.port, 'other');

        expect(answer.current).toBe('other');
        // Logged by the restarted server: the choice, not `--env` or the default.
        await waitForBackendUrl(server, otherMiUrl);
      });
    });
  }
});

/**
 * PP-4840: `pp-dev next` starts a new server process on every restart, and the users added in the dev
 * panel lived in the old one: a config change or a switch of the MI environment lost them all, the
 * default user and renamed hosts with them. The supervisor now hands them from one server process to
 * the next, and they stay with their MI instance as under `pp-dev`.
 */
describe('pp-dev next: the users across a restart of its server process', { timeout: 300_000 }, () => {
  const fixture: Fixture = { ...fixtures.find((each) => each.serverProcess)!, port: 3119, args: ['--port', '3119'] };
  const api = `http://localhost:${fixture.port}/@api/users`;
  let mockMi: MockMiServer;
  let otherMiUrl: string;
  let config: ReturnType<typeof configWithEnvironments>;
  let server: DevServerProcess;

  const users = async () => {
    const response = await fetch(api, { signal: AbortSignal.timeout(10_000) });

    expect(response.status).toBe(200);

    const body = (await response.json()) as { users: { name: string }[]; defaultUser: string | null };

    return { names: body.users.map((user) => user.name).sort(), defaultUser: body.defaultUser };
  };

  const call = async (method: string, url: string, data: unknown, status: number) => {
    const response = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(30_000),
    });

    expect(response.status, `${method} ${url}: ${await response.clone().text()}`).toBe(status);
  };

  /** A page load on a user's host, as a tab on `<name>.localhost` makes it: the status and where it goes. */
  const openUserHost = (name: string) =>
    new Promise<{ status: number; location?: string }>((resolve, reject) => {
      const request = http.get(
        {
          host: 'localhost',
          port: fixture.port,
          path: '/',
          agent: false,
          headers: { host: `${name}.localhost:${fixture.port}`, accept: 'text/html', 'sec-fetch-mode': 'navigate' },
        },
        (res) => {
          res.resume();
          resolve({ status: res.statusCode ?? 0, location: res.headers.location });
        },
      );

      request.setTimeout(30_000, () => request.destroy(new Error(`GET / on ${name}.localhost timed out`)));
      request.on('error', reject);
    });

  /** Switches as the panel does, and waits for the new server process to answer in `name`. */
  const switchTo = async (name: string) => {
    const told = await askToSwitch(fixture, name, ['env:switching', 'env:switch:failed']);

    expect(told).toMatchObject({ event: 'env:switching', data: { name } });

    return waitForEnvironment(fixture.port, name);
  };

  beforeAll(async () => {
    mockMi = await startMockMiServer({ mode: 'replay', cassetteName: 'startup' });
    otherMiUrl = mockMi.url.replace('localhost', '127.0.0.1');
    config = configWithEnvironments(path.join(fixture.dir, 'pp-dev.config.ts'), mockMi.url, otherMiUrl);
    server = startDevServer('npm', ['run', 'dev', '--', ...fixture.args], {
      cwd: fixture.dir,
      shell: true,
      echo: true,
      // The original user's API token, in each MI environment: users are added through it.
      env: { MI_ACCESS_TOKEN: 'e2e-own-token', MI_ACCESS_TOKEN_OTHER: 'e2e-own-other-token' },
    });
    await server.waitForLine(/Config file watcher started/i, 90_000);
  }, 120_000);

  afterAll(async () => {
    server?.kill();
    config?.restore();
    await mockMi?.close();
  });

  it('says in the switch confirm that the users stay with their MI instance', async () => {
    expect((await environment(fixture.port)).switchKeepsUsers).toBe(true);
  });

  it('keeps the users, the default user and renamed hosts across a restart on a config change', async () => {
    await call('POST', api, { name: 'alice', token: 'e2e-alice-token' }, 201);
    await call('POST', api, { name: 'bob', token: 'e2e-bob-token' }, 201);
    await call('PUT', `${api}/default`, { name: 'alice' }, 200);
    await call('PATCH', `${api}/bob`, { name: 'robert' }, 200);

    const startsBefore = countLines(server, RUNNING);

    config.touch();
    await waitForLines(server, RUNNING, startsBefore + 1, 90_000);
    await waitForEnvironment(fixture.port, 'default');

    expect(await users()).toEqual({ names: ['alice', 'robert'], defaultUser: 'alice' });
    expect(await openUserHost('bob')).toMatchObject({
      status: 302,
      location: expect.stringContaining(`//robert.localhost:${fixture.port}/`),
    });
  });

  it('keeps them with their MI instance across a switch to another one and back', async () => {
    await switchTo('other');
    await waitForBackendUrl(server, otherMiUrl);

    expect(await users()).toEqual({ names: [], defaultUser: null });
    expect((await openUserHost('alice')).status).toBe(404);

    await call('POST', api, { name: 'target', token: 'e2e-target-token' }, 201);
    await switchTo('default');
    await waitForBackendUrl(server, mockMi.url);

    expect(await users()).toEqual({ names: ['alice', 'robert'], defaultUser: 'alice' });
    expect((await openUserHost('target')).status).toBe(404);
    expect((await openUserHost('bob')).status).toBe(302);

    await switchTo('other');
    await waitForBackendUrl(server, otherMiUrl);

    expect(await users()).toEqual({ names: ['target'], defaultUser: null });
  });
});
