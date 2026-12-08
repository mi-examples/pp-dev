/**
 * `pp-dev next` answering WebSocket upgrades before any page was requested: an open tab's Next.js HMR
 * client reconnects to a restarted server (a config change) before the tab loads a page from it.
 * Next added its upgrade listener only on its first request, and the handler pp-dev handed the upgrade
 * to meanwhile never answered: the socket hung. The browser keeps one connection per host in the
 * CONNECTING state (RFC 6455 §4.1), so the dev panel's own socket queued behind it, and the panel
 * said "No connection" until the tab was reloaded.
 */
import { describe, it, beforeAll, afterAll, expect } from 'vitest';
import * as path from 'path';
import { fileURLToPath } from 'url';
import WebSocket from 'ws';
import { startMockMiServer, type MockMiServer } from '../mock-mi/server.js';
import { pointConfigAt, startDevServer, type DevServerProcess } from './helpers/pp-dev-process.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_APP_DIR = path.resolve(__dirname, '../test-nextjs');
const PORT = 3117;

/** Whether an upgrade to `url` is answered: `open`, or `closed` without one, or `hung` after `timeoutMs`. */
function upgrade(url: string, timeoutMs = 5_000): Promise<'open' | 'closed' | 'hung'> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.terminate();
      resolve('hung');
    }, timeoutMs);
    const settle = (result: 'open' | 'closed') => {
      clearTimeout(timer);
      ws.terminate();
      resolve(result);
    };

    ws.once('open', () => settle('open'));
    ws.once('error', () => settle('closed'));
    ws.once('close', () => settle('closed'));
  });
}

describe('pp-dev next: WebSocket upgrades before the first page request', { timeout: 120_000 }, () => {
  let mockMi: MockMiServer;
  let config: { restore(): void } | undefined;
  let server: DevServerProcess | undefined;
  let base: string;

  beforeAll(async () => {
    mockMi = await startMockMiServer({ mode: 'replay', cassetteName: 'startup' });
    config = pointConfigAt(path.join(TEST_APP_DIR, 'pp-dev.config.ts'), mockMi.url);
    server = startDevServer('npm', ['run', 'dev', '--', '--port', String(PORT)], {
      cwd: TEST_APP_DIR,
      shell: true,
      echo: true,
    });

    // The log line, not a page request: a request that reaches Next would set its listener up.
    const accessible = await server.waitForLine(/Next\.js app accessible at (\S+)/, 90_000);

    base = new URL(/accessible at (\S+)/.exec(accessible)![1]).pathname;
  }, 120_000);

  afterAll(async () => {
    server?.kill();
    config?.restore();
    await mockMi?.close();
  });

  it("answers Next.js's HMR upgrade", async () => {
    expect(await upgrade(`ws://localhost:${PORT}${base}_next/hmr`)).toBe('open');
  });

  it("answers the dev panel's upgrade", async () => {
    expect(await upgrade(`ws://localhost:${PORT}/@pp-dev-hmr`)).toBe('open');
  });
});
