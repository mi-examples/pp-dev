import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import type { MiAPI } from '../../../src/lib/pp.middleware.js';
import { saveDevServerState } from '../../../src/lib/dev-server-state.js';
import { startKeepingUsers } from '../../../src/lib/user-store.js';
import { userRegistry } from '../../../src/lib/user-registry.js';
import { originalSession } from '../../../src/lib/original-session.js';
import { authProvider } from '../../../src/lib/auth.provider.js';
import { onProxyCacheInvalidate, useMiEnvironment, getMiEnvironment } from '../../../src/lib/proxy-cache.middleware.js';

/**
 * PP-4840: a `pp-dev` restart for another MI instance sets the users, the login and the proxy cache
 * up for it before it can still fail. The server that stays gets its own back.
 */
describe('saveDevServerState', () => {
  const check = async () => undefined;

  /**
   * What the proxy of a dev server for an MI instance does first: binds the login on localhost to it.
   * The users are set up after it.
   */
  const bindLoginTo = (miUrl: string) => originalSession.bind(miUrl, check);

  /**
   * What a dev server's setup does for an MI instance: binds the login, then ties the users to it (and
   * how they are kept, here not in a file). The registry's context and how it is kept go together, as
   * in a dev server: set apart, another spec's keeping in a shared worker was put back with this one's
   * users.
   */
  const setUpFor = (miUrl: string) => {
    bindLoginTo(miUrl);
    startKeepingUsers({ persist: false, miAPI: {} as MiAPI, projectRoot: '/app', miUrl });
  };
  const contextOf = (miUrl: string) => `${path.resolve('/app')}\n${miUrl}`;

  /** Logged in on localhost to the MI instance the login is bound to. */
  const logIn = (session: string) =>
    originalSession.restoreState({ ...originalSession.saveState(), state: 'active', session });

  afterEach(() => {
    userRegistry.clear();
    originalSession.clear();
    originalSession.forgetKept();
    authProvider.reset();
  });

  it("puts back the old instance's users, default user and renamed hosts, without the new one's", () => {
    setUpFor('https://mi');
    userRegistry.add({ name: 'alice', kind: 'token', token: 'mi-token' });
    userRegistry.add({ name: 'bob', kind: 'token', token: 'mi-token-2' });
    userRegistry.setDefaultUser('alice');
    userRegistry.replace('bob', { name: 'robert', kind: 'token', token: 'mi-token-2' });

    const restore = saveDevServerState();

    setUpFor('https://stg70');
    userRegistry.add({ name: 'target', kind: 'token', token: 'stg70-token' });

    restore();

    expect(userRegistry.context).toBe(contextOf('https://mi'));
    expect(userRegistry.list().map((user) => [user.name, user.token])).toEqual([
      ['alice', 'mi-token'],
      ['robert', 'mi-token-2'],
    ]);
    expect(userRegistry.defaultUser?.name).toBe('alice');
    expect(userRegistry.renamedTo('bob')).toBe('robert');
  });

  // The users are of the instance they were set up for: a rollback that left the instance on the new
  // one turned every saved user of the server that stayed away (a 404 on its host).
  it('lets the server that stays go on as its saved users, its URL with or without a trailing slash', () => {
    setUpFor('https://mi/');
    userRegistry.add({ name: 'alice', kind: 'token', token: 'mi-token' });

    const restore = saveDevServerState();

    setUpFor('https://stg70');
    restore();

    const request = { headers: { host: 'alice.localhost:3000' } };

    expect(userRegistry.resolve(request, 'https://mi')?.user?.token).toBe('mi-token');
  });

  it('puts back the login on the main host when the setup was for another instance', () => {
    setUpFor('https://mi');
    logIn('mi-session');

    const restore = saveDevServerState();

    // The setup for another instance forgets the login.
    setUpFor('https://stg70');
    expect(originalSession.session).toBeUndefined();

    restore();

    expect(originalSession.instance).toBe('https://mi');
    expect(originalSession.state).toBe('active');
    expect(originalSession.for('https://mi').session).toBe('mi-session');
  });

  // The proxy binds the login before the users are set up: a setup that failed in between left the
  // users as they were, and the login was put back only with them, so the server that stayed was
  // logged out.
  it('puts back the login when the setup failed after binding it, before the users', () => {
    setUpFor('https://mi');
    logIn('mi-session');

    const restore = saveDevServerState();

    bindLoginTo('https://stg70');
    expect(originalSession.session).toBeUndefined();

    restore();

    expect(originalSession.for('https://mi').session).toBe('mi-session');
    expect(userRegistry.context).toBe(contextOf('https://mi'));
  });

  // Another project root on the same MI instance (a restart with another `root`) ties the users to
  // another context, which forgets the login too; the login was put back only for another instance.
  it('puts back the login when the setup tied the users to another project on the same instance', () => {
    setUpFor('https://mi');
    logIn('mi-session');

    const restore = saveDevServerState();

    bindLoginTo('https://mi');
    startKeepingUsers({ persist: false, miAPI: {} as MiAPI, projectRoot: '/other-app', miUrl: 'https://mi' });
    expect(originalSession.session).toBeUndefined();

    restore();

    expect(originalSession.for('https://mi').session).toBe('mi-session');
    expect(userRegistry.context).toBe(contextOf('https://mi'));
  });

  it('keeps the login across a setup for the same instance', () => {
    setUpFor('https://mi');
    logIn('mi-session');

    const restore = saveDevServerState();

    // Another restart for the same instance, with a trailing slash.
    setUpFor('https://mi/');
    expect(originalSession.session).toBe('mi-session');

    restore();

    expect(originalSession.for('https://mi/').session).toBe('mi-session');
  });

  // The rollback put the users and the proxy cache back, but left the page login reset: the server
  // that stayed took the next /home after a login as a page login again.
  it('puts back the page login when the setup was for another environment', () => {
    useMiEnvironment({ name: 'default', url: 'https://mi', appId: 1 });
    authProvider.updateState({ isAuthenticated: true, isRedirected: true });

    const restore = saveDevServerState();

    useMiEnvironment({ name: 'stg70', url: 'https://stg70', appId: 2 });
    expect(authProvider.isAuthenticated()).toBe(false);

    restore();

    expect(authProvider.getState()).toMatchObject({ isAuthenticated: true, isRedirected: true });
  });

  it('leaves the page login the running server set when the setup kept the environment', () => {
    useMiEnvironment({ name: 'default', url: 'https://mi', appId: 1 });

    const restore = saveDevServerState();

    // The running server's page load meanwhile.
    authProvider.updateState({ isAuthenticated: true });
    restore();

    expect(authProvider.isAuthenticated()).toBe(true);
  });

  // The setup kept the MI instance (or never ran): the running server's changes meanwhile were undone,
  // a user removed brought back with its kept token, another default user dropped.
  // U3: a switch to an environment of another MI URL dropped every saved user and the login on
  // localhost, without a word; switched back, they were gone too.
  it("brings an instance's users, default user and login back when it is switched back to", () => {
    setUpFor('https://mi');
    userRegistry.add({ name: 'alice', kind: 'token', token: 'mi-token' });
    userRegistry.setDefaultUser('alice');
    logIn('mi-session');

    setUpFor('https://stg70');

    expect(userRegistry.list()).toEqual([]);
    expect(originalSession.session).toBeUndefined();

    userRegistry.add({ name: 'target', kind: 'token', token: 'stg70-token' });
    logIn('stg70-session');
    setUpFor('https://mi');

    expect(userRegistry.list().map((user) => [user.name, user.token])).toEqual([['alice', 'mi-token']]);
    expect(userRegistry.defaultUser?.name).toBe('alice');
    expect(originalSession.for('https://mi').session).toBe('mi-session');

    setUpFor('https://stg70');

    expect(userRegistry.list().map((user) => user.name)).toEqual(['target']);
    expect(originalSession.for('https://stg70').session).toBe('stg70-session');
  });

  // The rollback puts the old instance's users back: what was kept for it must not come back later,
  // over what the server that stayed changed since, and the new instance's must not be lost.
  it('keeps nothing stale for the instance a failed switch stayed on', () => {
    setUpFor('https://mi');
    userRegistry.add({ name: 'alice', kind: 'token', token: 'mi-token' });
    logIn('mi-session');
    setUpFor('https://stg70');
    userRegistry.add({ name: 'target', kind: 'token', token: 'stg70-token' });
    setUpFor('https://mi');

    const restore = saveDevServerState();

    setUpFor('https://stg70');
    restore();

    // The server that stayed: its user removed, logged in again.
    userRegistry.remove('alice');
    logIn('mi-session-2');

    setUpFor('https://stg70');

    expect(userRegistry.list().map((user) => user.name)).toEqual(['target']);

    setUpFor('https://mi');

    expect(userRegistry.list()).toEqual([]);
    expect(originalSession.for('https://mi').session).toBe('mi-session-2');
  });

  it("keeps one project's users apart from another's on the same instance", () => {
    setUpFor('https://mi');
    userRegistry.add({ name: 'alice', kind: 'token', token: 'mi-token' });
    logIn('mi-session');
    startKeepingUsers({ persist: false, miAPI: {} as MiAPI, projectRoot: '/other-app', miUrl: 'https://mi' });

    expect(userRegistry.list()).toEqual([]);
    // Another project forgets the login, as before.
    expect(originalSession.session).toBeUndefined();

    setUpFor('https://mi');

    expect(userRegistry.list().map((user) => user.name)).toEqual(['alice']);
  });

  it("leaves the running server's changes when the setup kept the instance", () => {
    setUpFor('https://mi');
    userRegistry.add({ name: 'alice', kind: 'token', token: 'mi-token' });
    userRegistry.add({ name: 'bob', kind: 'token', token: 'mi-token-2' });

    const restore = saveDevServerState();

    userRegistry.remove('alice');
    userRegistry.setDefaultUser('bob');
    restore();

    expect(userRegistry.list().map((user) => user.name)).toEqual(['bob']);
    expect(userRegistry.defaultUser?.name).toBe('bob');
  });

  it("puts back the proxy cache's environment, dropping what was cached since", () => {
    useMiEnvironment({ name: 'default', url: 'https://mi', appId: 1 });

    const before = getMiEnvironment();
    const restore = saveDevServerState();
    let invalidated = 0;
    const stop = onProxyCacheInvalidate(() => invalidated++);

    useMiEnvironment({ name: 'stg70', url: 'https://stg70', appId: 2 });
    restore();
    stop();

    expect(getMiEnvironment()).toBe(before);
    // Once for the switch, once for coming back: a later switch to stg70 would serve mi's otherwise.
    expect(invalidated).toBe(2);
  });
});
