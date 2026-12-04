import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MiAPI } from '../../../src/lib/pp.middleware.js';
import {
  getUserStorePath,
  handOffUsers,
  keepTokenUsers,
  readStoredUsers,
  startKeepingUsers,
  takeOverUsers,
  writeStoredUsers,
  type UsersHandoff,
} from '../../../src/lib/user-store.js';
import { UserRegistry, userRegistry, type UserRegistryHandoff } from '../../../src/lib/user-registry.js';
import { originalSession } from '../../../src/lib/original-session.js';

/**
 * PP-4840: `pp-dev next` runs its server in a process of its own, started anew on a config change and
 * on a switch of the MI environment. The users added in the dev panel and the login on localhost
 * lived in that process only: every restart lost them. The old process hands them over (through its
 * supervisor, over IPC) and the new one takes them over before it sets up, so they stay with their MI
 * instance as they do in one process under `pp-dev`.
 */
describe('handing the users over to a new server process', () => {
  const check = async () => undefined;

  /** What a dev server's setup does for an MI instance: binds the login, then ties the users to it. */
  const setUpFor = (miUrl: string) => {
    originalSession.bind(miUrl, check);
    startKeepingUsers({ persist: false, miAPI: {} as MiAPI, projectRoot: '/app', miUrl });
  };
  const contextOf = (miUrl: string) => `${path.resolve('/app')}\n${miUrl}`;

  const logIn = (session: string) =>
    originalSession.restoreState({
      ...originalSession.saveState(),
      state: 'active',
      session,
      miUser: { id: 7, username: 'me' },
    });

  /** What a server process starts with: nobody, nothing kept. */
  const newProcess = () => {
    userRegistry.clear();
    originalSession.clear();
    originalSession.forgetKept();
  };

  /** The old process ends; the handoff crosses the IPC channel (JSON) to a new one, which takes it over. */
  const restart = (handOff = true) => {
    const handoff = JSON.parse(JSON.stringify(handOffUsers())) as UsersHandoff;

    newProcess();

    if (handOff) {
      takeOverUsers(handoff);
    }
  };

  afterEach(newProcess);

  it('keeps the users, the default user, renamed hosts and the login across a restart (a config change)', () => {
    setUpFor('https://mi');
    userRegistry.add({ name: 'alice', kind: 'token', token: 'mi-token' });
    userRegistry.add({ name: 'bob', kind: 'token', token: 'mi-token-2' });
    userRegistry.add({ name: 'carol', kind: 'session', state: 'active', session: 'carol-session' });
    userRegistry.setDefaultUser('alice');
    userRegistry.replace('bob', { name: 'robert', kind: 'token', token: 'mi-token-2' });
    logIn('my-session');

    restart();
    setUpFor('https://mi');

    expect(userRegistry.context).toBe(contextOf('https://mi'));
    expect(userRegistry.list().map((user) => [user.name, user.token ?? user.session])).toEqual([
      ['alice', 'mi-token'],
      ['carol', 'carol-session'],
      ['robert', 'mi-token-2'],
    ]);
    expect(userRegistry.defaultUser?.name).toBe('alice');
    expect(userRegistry.renamedTo('bob')).toBe('robert');
    expect(originalSession.session).toBe('my-session');
    expect(originalSession.miUser).toEqual({ id: 7, username: 'me' });
  });

  it('starts without them when nothing is handed over (as before)', () => {
    setUpFor('https://mi');
    userRegistry.add({ name: 'alice', kind: 'token', token: 'mi-token' });
    logIn('my-session');

    restart(false);
    setUpFor('https://mi');

    expect(userRegistry.list()).toEqual([]);
    expect(originalSession.session).toBeUndefined();
  });

  it('checks the login with the new server process, not a function the handoff cannot carry', async () => {
    setUpFor('https://mi');
    logIn('my-session');

    const handoff = handOffUsers();

    expect(JSON.parse(JSON.stringify(handoff))).toEqual(handoff);

    let checked: string | undefined;

    restart();
    originalSession.bind('https://mi', async (session) => {
      checked = session;

      return undefined;
    });

    await originalSession.recheck('my-session');

    expect(checked).toBe('my-session');
  });

  it('keeps the users with their MI instance across switches to another one and back, each a new process', () => {
    setUpFor('https://mi');
    userRegistry.add({ name: 'alice', kind: 'token', token: 'mi-token' });
    userRegistry.setDefaultUser('alice');
    logIn('my-session');

    // A switch: the new process sets up for the other instance.
    restart();
    setUpFor('https://stg70');

    expect(userRegistry.context).toBe(contextOf('https://stg70'));
    expect(userRegistry.list()).toEqual([]);
    expect(userRegistry.defaultUser).toBeUndefined();
    expect(originalSession.session).toBeUndefined();

    userRegistry.add({ name: 'target', kind: 'token', token: 'stg70-token' });

    // A config change in the other instance: its users stay, the first one's are still kept.
    restart();
    setUpFor('https://stg70');

    expect(userRegistry.list().map((user) => user.name)).toEqual(['target']);

    // And back.
    restart();
    setUpFor('https://mi');

    expect(userRegistry.list().map((user) => [user.name, user.token])).toEqual([['alice', 'mi-token']]);
    expect(userRegistry.defaultUser?.name).toBe('alice');
    expect(originalSession.session).toBe('my-session');

    // And to the other one again: its users are back too.
    restart();
    setUpFor('https://stg70');

    expect(userRegistry.list().map((user) => [user.name, user.token])).toEqual([['target', 'stg70-token']]);
    expect(originalSession.session).toBeUndefined();
  });

  it('takes over into a process that has not set up yet, whatever it held', () => {
    setUpFor('https://mi');
    userRegistry.add({ name: 'alice', kind: 'token', token: 'mi-token' });

    const handoff = JSON.parse(JSON.stringify(handOffUsers())) as UsersHandoff;

    newProcess();
    userRegistry.add({ name: 'stray', kind: 'token', token: 'stray-token' });
    takeOverUsers(handoff);

    expect(userRegistry.list().map((user) => user.name)).toEqual(['alice']);
  });

  // users.persist restores the token users of the file in the new process too: the ones handed over
  // are there already, and must not come twice (or in their file's older version).
  it('restores from users.persist only the users not handed over', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-dev-handoff-'));
    const miUrl = 'https://mi.example.com';
    const file = getUserStorePath('/app', miUrl, home);
    const old = new UserRegistry();

    try {
      old.useContext(contextOf(miUrl), miUrl);
      old.add({ name: 'alice', kind: 'token', token: 'new-token' });
      writeStoredUsers(
        file,
        [
          { name: 'alice', token: 'old-token' },
          { name: 'dave', token: 'dave-token' },
        ],
        { project: '/app', miUrl },
      );

      const fresh = new UserRegistry();

      fresh.takeOver(JSON.parse(JSON.stringify(old.handOff())) as UserRegistryHandoff);
      fresh.useContext(contextOf(miUrl), miUrl);
      await keepTokenUsers(fresh, {
        projectRoot: '/app',
        miUrl,
        homeDir: home,
        checkToken: async () => ({ ok: true, miUser: { id: 1, username: 'u' } }),
      });

      expect(fresh.list().map((user) => [user.name, user.token])).toEqual([
        ['alice', 'new-token'],
        ['dave', 'dave-token'],
      ]);
      expect(readStoredUsers(file)).toEqual([
        { name: 'alice', token: 'new-token' },
        { name: 'dave', token: 'dave-token' },
      ]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
