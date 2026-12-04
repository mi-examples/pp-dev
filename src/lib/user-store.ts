/**
 * Keeps token users between dev server runs (PP-4600), when `users.persist` is on.
 *
 * The file lives in the home directory, `~/.pp-dev/users/<hash>.json`, one per project and MI
 * instance. Outside the project it can't end up in git or in a build. Only token users are kept (name
 * and API token, as plain text); passwords and MI sessions are never written. On macOS and Linux it is
 * readable by its owner only (mode 0600); Windows ignores file modes, so there it is as private as the
 * user profile folder it is in (by default: the user, administrators and the system).
 *
 * Two dev servers on one project and MI instance share the file: each write merges in the users the
 * other one wrote, instead of replacing them.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  UserRegistry,
  getUserNameError,
  userRegistry,
  type UserRegistryHandoff,
  type UserRegistryState,
} from './user-registry.js';
import { checkUserToken, type TokenCheck } from './mi-identity.js';
import type { MiAPI } from './pp.middleware.js';
import { createLogger } from './logger.js';
import { colors } from './helpers/color.helper.js';
import { writeFileAtomicSync } from './helpers/atomic-file.helper.js';
import { originalSession, type OriginalSessionHandoff, type SavedOriginalSession } from './original-session.js';
import { describeTokenSettings, miInstanceKey } from '../shared/mi-environments.js';

const STORE_VERSION = 1;

export interface StoredUser {
  name: string;
  token: string;
}

interface StoreFile {
  version: number;
  /** For whoever opens the file: which project and MI instance it belongs to. */
  project: string;
  miUrl: string;
  users: StoredUser[];
}

/** Where the users of `projectRoot` on `miUrl` are kept. */
export function getUserStorePath(projectRoot: string, miUrl: string, homeDir = os.homedir()): string {
  const hash = createHash('sha256')
    .update(`${path.resolve(projectRoot)}\n${miUrl.replace(/\/+$/, '')}`)
    .digest('hex')
    .slice(0, 16);

  return path.join(homeDir, '.pp-dev', 'users', `${hash}.json`);
}

/** The users kept in `file`; none when it is missing or unreadable. */
export function readStoredUsers(file: string): StoredUser[] {
  let parsed: Partial<StoreFile> | null;

  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      createLogger().warn(colors.yellow(`Could not read the saved users from ${file}: ${String(error)}`));
    }

    return [];
  }

  // Anything but an object (`null`, a number, an array) is an empty store, like any other bad content.
  const users = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.users : undefined;

  return (Array.isArray(users) ? users : []).filter(
    (user): user is StoredUser =>
      typeof user?.name === 'string' && typeof user.token === 'string' && Boolean(user.token),
  );
}

/** Writes `users` to `file`, readable by its owner only (where file modes apply: not on Windows). */
export function writeStoredUsers(file: string, users: StoredUser[], meta: { project: string; miUrl: string }): void {
  const content: StoreFile = { version: STORE_VERSION, ...meta, users };

  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Written aside and renamed over the old file, so a crash never leaves half a file.
  writeFileAtomicSync(file, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  // `mode` only applies to new files; an older file keeps whatever it had.
  fs.chmodSync(file, 0o600);
}

/** Registries already kept in a file, so a dev server restart in the same process doesn't do it twice. */
const keptRegistries = new WeakMap<UserRegistry, string>();

/**
 * Removes the registry listeners a keeping set up. They used to stay: each start for another file
 * (another project or MI instance, `users.persist` turned off and on again) added a pair more.
 */
const keepingListeners = new WeakMap<UserRegistry, () => void>();

/**
 * The keeping of a registry running now: a run started before it (and stopped) drops what its token
 * checks bring back. By run, not by file: a failed switch to another MI instance (PP-4840) keeps the
 * first file again, and the first run, still checking its tokens, would have passed for the new one,
 * bringing back a user removed meanwhile.
 */
const keepingRuns = new WeakMap<UserRegistry, object>();

/** Stops keeping `users` in a file. */
function stopKeeping(users: UserRegistry): void {
  keptRegistries.delete(users);
  keepingRuns.delete(users);
  keepingListeners.get(users)?.();
  keepingListeners.delete(users);
}

/**
 * Restores the token users kept for this project and MI instance, then keeps the file in step with
 * every user added or removed. Every restored token is checked with MI again: one MI turns down
 * comes back `expired`; when MI can't be asked, the user comes back unchecked.
 */
export async function keepTokenUsers(
  users: UserRegistry,
  opts: { projectRoot: string; miUrl: string; checkToken: (token: string) => Promise<TokenCheck>; homeDir?: string },
): Promise<void> {
  const file = getUserStorePath(opts.projectRoot, opts.miUrl, opts.homeDir);
  const meta = { project: path.resolve(opts.projectRoot), miUrl: opts.miUrl };
  const logger = createLogger();

  if (keptRegistries.get(users) === file) {
    return;
  }

  stopKeeping(users);
  keptRegistries.set(users, file);

  const run = {};
  const current = () => keepingRuns.get(users) === run;

  keepingRuns.set(users, run);

  const stored = readStoredUsers(file);
  // Writing starts once the stored users are back, or the first write would drop them. Users added
  // or removed meanwhile (the API stays open) are written right after.
  let restoring = true;
  let addingStored = false;
  // Token users added before keeping started (`users.persist` turned on in a running dev server)
  // are written once the stored ones are back, like users added while restoring.
  let changedWhileRestoring = users.list().some((user) => user.kind === 'token' && user.token);
  // Users removed while the stored tokens are checked stay removed: a DELETE wins over the file.
  const removedWhileRestoring = new Set<string>();
  // Users removed here (or renamed away from), so the file's copy of them isn't merged back in.
  const removedHere = new Set<string>();

  // Another dev server on this project and MI instance writes the same file: its users are kept,
  // merged in by name (this one's version of a user wins). Writing just this registry's users made
  // the last server to write drop the users the other one had added. A session user here takes its
  // name too: the file's token user of that name isn't restored, so it isn't merged back either.
  const save = () => {
    const registered = users.list();
    const tokenUsers = registered
      .filter((user) => user.kind === 'token' && user.token)
      .map((user) => ({ name: user.name, token: user.token! }));
    const names = new Set(registered.map((user) => user.name));
    const othersUsers = readStoredUsers(file).filter((user) => !names.has(user.name) && !removedHere.has(user.name));

    try {
      writeStoredUsers(file, [...tokenUsers, ...othersUsers], meta);
    } catch (error) {
      logger.warn(colors.yellow(`Could not save the users to ${file}: ${String(error)}`));
    }
  };

  const stopOnRemove = users.onRemove((user) => {
    if (!current()) {
      return;
    }

    removedHere.add(user.name);

    if (restoring) {
      removedWhileRestoring.add(user.name);
    }
  });

  const stopOnChange = users.onChange(() => {
    if (!current()) {
      return;
    }

    if (restoring) {
      changedWhileRestoring ||= !addingStored;

      return;
    }

    save();
  });

  keepingListeners.set(users, () => {
    stopOnRemove();
    stopOnChange();
  });

  try {
    const checks = await Promise.all(stored.map((user) => opts.checkToken(user.token)));

    // The project or MI instance changed while the tokens were being checked, or this keeping was
    // stopped and another one started, for this file too.
    if (!current()) {
      return;
    }

    stored.forEach((user, index) => {
      if (getUserNameError(user.name) || users.get(user.name) || removedWhileRestoring.has(user.name)) {
        return;
      }

      const check = checks[index];

      addingStored = true;

      try {
        users.add({
          name: user.name,
          kind: 'token',
          token: user.token,
          ...(check.ok ? { miUser: check.miUser } : {}),
          ...(!check.ok && check.rejected ? { state: 'expired' } : {}),
        });
      } finally {
        addingStored = false;
      }

      if (!check.ok) {
        logger.warn(colors.yellow(`Restored user ${user.name}: ${check.message}`));
      }
    });
  } finally {
    restoring = false;
  }

  if (changedWhileRestoring && current()) {
    save();
  }

  if (stored.length) {
    logger.info(`${colors.blue('Restored')} ${stored.length} ${colors.blue('saved user(s) from')} ${file}`);
  }
}

type KeepingOptions = Parameters<typeof startKeepingUsers>[0];

/** How the running dev server set the registry up: for {@link restoreUsersState}. */
let keepingWith: KeepingOptions | undefined;

/** The users, the login on the main host, and how they are kept: see {@link saveUsersState}. */
export interface UsersState {
  registry: UserRegistryState;
  session: SavedOriginalSession;
  keeping: KeepingOptions | undefined;
}

/**
 * What a dev server restart in the same process (`pp-dev`) changes as it sets up, before it can
 * still fail: another MI instance drops the users and the login of this one. Put back with
 * {@link restoreUsersState} when the server that stays is the old one: the new instance's users would
 * send their tokens to the old instance, and the old one's would be gone.
 */
export function saveUsersState(): UsersState {
  return { registry: userRegistry.saveState(), session: originalSession.saveState(), keeping: keepingWith };
}

/**
 * Puts back what a failed setup changed since {@link saveUsersState}, and only that: the users when it
 * tied the registry to another project or MI instance, the login when it bound another instance or
 * tied the users to another context, which forgets it too (the proxy binds it before the users are
 * set up, so the login goes by either), else how the users are kept
 * (`users.persist`, the token) and how the login is checked. Changes the running server took meanwhile
 * (a user removed, another default user) stay.
 */
export function restoreUsersState(state: UsersState): void {
  const contextChanged = userRegistry.context !== state.registry.context;

  if (contextChanged) {
    // First: the users of now must not be written to, or removed from, the other instance's file.
    stopKeeping(userRegistry);
    keepingWith = undefined;
    userRegistry.restoreState(state.registry);
  }

  // A context of another project on the same instance forgets the login as well (startKeepingUsers).
  if (contextChanged || originalSession.instance !== state.session.instance) {
    originalSession.restoreState(state.session);
  } else if (state.session.check) {
    // The new server's own MiAPI checked the login.
    originalSession.useCheck(state.session.check);
  }

  if (keepingWith === state.keeping) {
    return;
  }

  if (state.keeping) {
    startKeepingUsers(state.keeping);
  } else {
    stopKeeping(userRegistry);
    keepingWith = undefined;
  }
}

/**
 * The users added in the dev panel and the login on localhost, with those kept for other MI instances,
 * as plain data (see {@link handOffUsers}). It holds API tokens and MI sessions: it only ever goes over
 * the IPC channel between `pp-dev next`'s server processes and their supervisor, never into an
 * environment variable, a command line, a file or a log.
 */
export interface UsersHandoff {
  registry: UserRegistryHandoff;
  session: OriginalSessionHandoff;
}

/**
 * What a `pp-dev next` server process hands to the next one (PP-4840): each restart (a config change,
 * a switch of the MI environment) starts a new process, whose users would otherwise start empty.
 */
export function handOffUsers(): UsersHandoff {
  return { registry: userRegistry.handOff(), session: originalSession.handOff() };
}

/**
 * Takes over what {@link handOffUsers} gave in the process before, before this one sets up: its setup
 * then keeps them with their MI instance as a restart in one process does (`pp-dev`), and brings back
 * what was kept for its own. `users.persist` restores no user twice: names present are skipped.
 */
export function takeOverUsers(handoff: UsersHandoff): void {
  userRegistry.takeOver(handoff.registry);
  originalSession.takeOver(handoff.session);
}

/**
 * Sets the shared registry up for a dev server start (Vite and Next.js): ties it to this project and
 * MI instance, which drops the users of another one (a restart with another `mi.url`), and keeps its
 * token users when `users.persist` is on.
 */
export function startKeepingUsers(opts: {
  persist: boolean;
  miAPI: MiAPI;
  projectRoot: string;
  miUrl: string;
  /** The named MI environment, for where its token is set; `undefined` for the top-level settings. */
  envName?: string;
  /** Where the store lives; tests point it elsewhere. @default the user's home directory */
  homeDir?: string;
}): void {
  const context = `${path.resolve(opts.projectRoot)}\n${opts.miUrl.replace(/\/+$/, '')}`;

  keepingWith = opts;

  const contextChanged = userRegistry.context !== context;
  // Another MI instance: the proxy's bind() already kept the login of the old one and put back this
  // one's. Another project on the same instance forgets the login (below).
  const sameInstance = userRegistry.isOf(opts.miUrl);

  if (contextChanged) {
    // Detach the old file first: dropping the old instance's users must not empty its store.
    stopKeeping(userRegistry);
  }

  // The instance with the context, also for a context set before without one.
  userRegistry.useContext(context, opts.miUrl);

  // Not bound to this instance yet (no proxy bound it first): the login is the old one's.
  if (contextChanged && (sameInstance || originalSession.instance !== miInstanceKey(opts.miUrl))) {
    // Your MI session on localhost goes with the old project, or the old instance.
    originalSession.clear();
  }

  if (!opts.persist) {
    stopKeeping(userRegistry);

    return;
  }

  // Keeping users needs your own token. Without one (a restart without it, or a regular token login)
  // users added through your login on localhost stay in memory: a keeping started earlier stops.
  if (!opts.miAPI.personalAccessToken) {
    stopKeeping(userRegistry);
    createLogger().warn(
      colors.yellow(
        `users.persist is on, but keeping users needs your own API token (${describeTokenSettings(opts.envName)}). ` +
          'Without it, users last as long as the dev server.',
      ),
    );

    return;
  }

  keepTokenUsers(userRegistry, {
    projectRoot: opts.projectRoot,
    miUrl: opts.miUrl,
    checkToken: (token) => checkUserToken(opts.miAPI, token),
    homeDir: opts.homeDir,
  }).catch((error) => {
    createLogger().warn(colors.yellow(`Could not restore the saved users: ${String(error)}`));
  });
}
