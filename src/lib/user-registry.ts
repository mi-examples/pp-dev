/**
 * Users the developer works with besides their own (PP-4592).
 *
 * Every saved user gets its own host, `<name>.localhost:<port>`. A browser keeps cookies and storage
 * per host and carries the host on every request of a tab (fetches, images, links, reloads, tabs
 * opened from it), so the proxy can tell the user of any request from its `Host` header alone, and
 * a user's MI session never mixes with another's.
 *
 * The main host (`localhost:<port>`) belongs to the default user: the original user (the configured
 * API token) unless another user is made the default. The dev panel always works as the original
 * user, whatever host it runs on.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isSecureRequest } from './helpers/cookie.helper.js';

export type SavedUserKind = 'token' | 'session';

/**
 * Where a session user is: `pending` until it logs in on its host, `active` while its MI session
 * lasts, `expired` once MI ends it (log in again on the same host).
 */
export type SessionState = 'pending' | 'active' | 'expired';

export interface SavedUser {
  /** The name given in the dev panel; also the first label of the user's host. */
  name: string;
  /** `token`: the proxy sends {@link SavedUser.token}; `session`: the browser's MI session on the user's host. */
  kind: SavedUserKind;
  /** API token of a `token` user. Never logged or sent back to the browser. */
  token?: string;
  /**
   * State of a `session` user. A `token` user has none, or `expired` when MI turned down its kept
   * token on a dev server restart.
   */
  state?: SessionState;
  /**
   * MI session id of an `active` session user, seen when it logged in on its host. Kept in memory
   * only, to check the session and to send the main host as this user when it is the default.
   * Never logged or sent back to the browser.
   */
  session?: string;
  /** The MI user behind it, for display. */
  miUser?: { id: number; username: string };
}

/** The identity a request goes to MI as. */
export interface RequestUser {
  /** Separates per-user state such as the proxy cache: the user's name, or `''` for the original user. */
  key: string;
  /** The saved user, or `undefined` for the original user. */
  user?: SavedUser;
}

// The name rules, shared with the dev panel (which checks them as you type).
export { MAX_USER_NAME_LENGTH, getUserNameError } from '../shared/user-names.js';
import { USER_HOST_SUFFIX, getUserNameError } from '../shared/user-names.js';
import { miInstanceKey } from '../shared/mi-environments.js';

/**
 * Whether `host` is the main host, `localhost`, the one the default user works on. An IP address
 * or a custom domain has no user hosts next to it and always goes as the original user.
 */
export function isMainHost(host: string | undefined): boolean {
  return (host ?? '').toLowerCase().replace(/:\d+$/, '') === 'localhost';
}

/**
 * The user name in a `Host` header of a user's host (`u2.localhost:3000` → `u2`), or `undefined`
 * for any other host, the main `localhost` included.
 */
export function getUserNameFromHost(host: string | undefined): string | undefined {
  if (!host) {
    return undefined;
  }

  const hostname = host.toLowerCase().replace(/:\d+$/, '');

  if (!hostname.endsWith(USER_HOST_SUFFIX)) {
    return undefined;
  }

  const name = hostname.slice(0, -USER_HOST_SUFFIX.length);

  // `a.b.localhost` is not a user host: a user name is a single label.
  return name && !name.includes('.') ? name : undefined;
}

/**
 * The origin of `name`'s host (`http://<name>.localhost:<port>`), or of the main host
 * (`http://localhost:<port>`) without a name, on the scheme and port `req` came in on.
 */
export function getUserOrigin(req: IncomingMessage, name?: string): string {
  const port = /:(\d+)$/.exec(req.headers.host ?? '')?.[1];

  return `${isSecureRequest(req) ? 'https' : 'http'}://${name ? `${name}.` : ''}localhost${port ? `:${port}` : ''}`;
}

/** What {@link UserRegistry.saveState} keeps. */
export interface UserRegistryState {
  context: string | undefined;
  instance: string | undefined;
  users: SavedUser[];
  defaultUserName: string | undefined;
  renamed: [string, string][];
}

/** What {@link UserRegistry.handOff} gives: the users of now, and those kept for other contexts. */
export interface UserRegistryHandoff {
  current: UserRegistryState;
  kept: [string, UserRegistryState][];
}

export class UserRegistry {
  readonly #users = new Map<string, SavedUser>();

  readonly #removeListeners = new Set<(user: SavedUser) => void>();

  readonly #changeListeners = new Set<() => void>();

  /** While set, `replace` is under way: its remove and add make one change, notified once at its end. */
  #inReplace = false;

  readonly #sessionChangeListeners = new Set<(user: SavedUser) => void>();

  #defaultUserName: string | undefined;

  /** Old names of renamed users, to their current name, so their old hosts send tabs on. */
  readonly #renamed = new Map<string, string>();

  /**
   * The users of the other contexts this process worked in, by context: switched back to one (a
   * `pp-dev` switch of the MI environment, in the same process), its users are back.
   */
  readonly #kept = new Map<string, UserRegistryState>();

  /** Who each request goes as, decided once, when it is first asked (see {@link resolve}). */
  readonly #resolved = new WeakMap<object, RequestUser | undefined>();

  #context: string | undefined;

  /** The MI instance the users are of (see {@link isOf}), with the context. */
  #instance: string | undefined;

  /**
   * Ties the users to a project and MI instance (`instance`, its URL). Switching to another one (a
   * dev server restart with another `mi.url`, in the same process) takes every user away: their
   * tokens and sessions belong to the old instance and must not be sent to the new one. They are kept
   * for the old one, and back once it is switched back to.
   */
  useContext(context: string, instance?: string): void {
    if (this.#context !== undefined && this.#context !== context) {
      const kept = this.#kept.get(context);

      this.#keepFor(context);

      if (kept) {
        this.#putBack(kept);
      } else {
        this.#removeAll();
      }
    }

    this.#context = context;
    this.#instance = instance === undefined ? undefined : miInstanceKey(instance);
  }

  /**
   * Whether the users are of the MI instance at `instance` (or of none yet). A dev server switching
   * to another instance (PP-4840) still answers requests of the old one for a while: its proxy and
   * routes must not act for the new instance's users.
   */
  isOf(instance: string): boolean {
    return this.#instance === undefined || this.#instance === miInstanceKey(instance);
  }

  /**
   * The users and their context, for {@link restoreState}: a dev server restart sets the users up
   * for its MI instance before it can still fail, and the server that stays must not keep them.
   */
  saveState(): UserRegistryState {
    return {
      context: this.#context,
      instance: this.#instance,
      users: [...this.#users.values()],
      defaultUserName: this.#defaultUserName,
      renamed: [...this.#renamed],
    };
  }

  /**
   * Puts back what {@link saveState} took; the users of now are removed, as on a context change, and
   * kept for their context when it is another one.
   */
  restoreState(state: UserRegistryState): void {
    if (state.context !== undefined) {
      this.#keepFor(state.context);
    }

    this.#putBack(state);
  }

  /**
   * The users and those kept for other contexts, as plain data, for {@link takeOver} in another
   * process: `pp-dev next` starts a new server process on a restart (PP-4840).
   */
  handOff(): UserRegistryHandoff {
    return { current: this.saveState(), kept: [...this.#kept] };
  }

  /**
   * Takes over what {@link handOff} gave, in place of whatever this registry held: in a server process
   * that has not set up yet, before the setup ties the users to its project and MI instance.
   */
  takeOver(handoff: UserRegistryHandoff): void {
    this.#kept.clear();
    this.#putBack(handoff.current);

    for (const [context, state] of handoff.kept) {
      this.#kept.set(context, state);
    }
  }

  /**
   * Before working in `context`: the users of now are kept for theirs when it is another one, and
   * what was kept for `context` is no longer (it is put back, or replaced).
   */
  #keepFor(context: string): void {
    if (this.#context !== undefined && this.#context !== context) {
      this.#kept.set(this.#context, this.saveState());
    }

    this.#kept.delete(context);
  }

  #putBack(state: UserRegistryState): void {
    this.#removeAll();

    for (const user of state.users) {
      this.#users.set(user.name, user);
    }

    this.#defaultUserName = state.defaultUserName;
    this.#renamed.clear();

    for (const [from, to] of state.renamed) {
      this.#renamed.set(from, to);
    }

    this.#context = state.context;
    this.#instance = state.instance;
    this.#notifyChange();
  }

  /** The context set by {@link useContext}. */
  get context(): string | undefined {
    return this.#context;
  }

  list(): SavedUser[] {
    return [...this.#users.values()];
  }

  get(name: string): SavedUser | undefined {
    return this.#users.get(name);
  }

  add(user: SavedUser): SavedUser {
    const error = getUserNameError(user.name);

    if (error) {
      throw new Error(error);
    }

    if (this.#users.has(user.name)) {
      throw new Error(`A user named "${user.name}" already exists`);
    }

    if (user.kind === 'token' && !user.token) {
      throw new Error('A token user needs an API token');
    }

    const saved: SavedUser = user.kind === 'session' ? { state: 'pending', ...user } : { ...user };

    // A user of its own now, no longer an old name of another.
    this.#renamed.delete(saved.name);
    this.#users.set(saved.name, saved);
    this.#notifyChange();

    return saved;
  }

  /**
   * Puts `user` in the place of the user named `name` (another name, another API token), keeping it
   * the default user if it was. It is a new registration: the old one is removed, with its cache,
   * and requests still in flight for it are not taken for the new one. A new name keeps the old
   * one's host working: {@link renamedTo} sends it on.
   */
  replace(name: string, user: SavedUser): SavedUser {
    if (!this.#users.has(name)) {
      throw new Error(`There is no user named "${name}"`);
    }

    const error = getUserNameError(user.name);

    if (error) {
      throw new Error(error);
    }

    if (user.name !== name && this.#users.has(user.name)) {
      throw new Error(`A user named "${user.name}" already exists`);
    }

    const wasDefault = this.#defaultUserName === name;
    // Older names of this user, which `remove` forgets.
    const olderNames = [...this.#renamed].filter(([, to]) => to === name).map(([from]) => from);

    // One change for whoever follows the list (the token store writes its file on each).
    this.#inReplace = true;

    let saved: SavedUser;

    try {
      this.remove(name);
      saved = this.add(user);
    } catch (error) {
      // The old user is gone even so: that is a change too.
      this.#inReplace = false;
      this.#notifyChange();

      throw error;
    } finally {
      this.#inReplace = false;
    }

    for (const from of user.name === name ? olderNames : [...olderNames, name]) {
      this.#renamed.set(from, saved.name);
    }

    if (wasDefault) {
      this.#defaultUserName = saved.name;
    }

    this.#notifyChange();

    return saved;
  }

  #notifyChange(): void {
    if (!this.#inReplace) {
      this.#changeListeners.forEach((listener) => listener());
    }
  }

  /** The name the user once named `name` has now, if it was renamed and is still there. */
  renamedTo(name: string): string | undefined {
    return this.#renamed.get(name);
  }

  remove(name: string): boolean {
    const user = this.#users.get(name);

    if (!user) {
      return false;
    }

    if (this.#defaultUserName === name) {
      this.#defaultUserName = undefined;
    }

    for (const [from, to] of this.#renamed) {
      if (to === name) {
        this.#renamed.delete(from);
      }
    }

    this.#users.delete(name);
    this.#removeListeners.forEach((listener) => listener(user));
    this.#notifyChange();

    return true;
  }

  /** Removes every user, also those kept for other contexts. */
  clear(): void {
    this.#kept.clear();
    this.#removeAll();
  }

  #removeAll(): void {
    for (const name of [...this.#users.keys()]) {
      this.remove(name);
    }
  }

  /** Runs `listener` for every user removed, e.g. to drop what is cached for it. Returns an unsubscribe function. */
  onRemove(listener: (user: SavedUser) => void): () => void {
    this.#removeListeners.add(listener);

    return () => {
      this.#removeListeners.delete(listener);
    };
  }

  /**
   * Runs `listener` when a saved user's MI session changes or ends, so what is cached for it can be
   * dropped. Returns an unsubscribe function.
   */
  onSessionChange(listener: (user: SavedUser) => void): () => void {
    this.#sessionChangeListeners.add(listener);

    return () => {
      this.#sessionChangeListeners.delete(listener);
    };
  }

  /** Tells the {@link onSessionChange} listeners that `user`'s MI session changed or ended. */
  sessionChanged(user: SavedUser): void {
    if (this.#users.get(user.name) === user) {
      this.#sessionChangeListeners.forEach((listener) => listener(user));
    }
  }

  /** Runs `listener` whenever a user is added or removed. Returns an unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.#changeListeners.add(listener);

    return () => {
      this.#changeListeners.delete(listener);
    };
  }

  /** The user of the main host, or `undefined` while it is the original user. */
  get defaultUser(): SavedUser | undefined {
    return this.#defaultUserName === undefined ? undefined : this.#users.get(this.#defaultUserName);
  }

  /**
   * Makes `name` the user of the main host, or the original user again with `undefined`. A session
   * user needs to be logged in: the main host is sent with the MI session it logged in with.
   */
  setDefaultUser(name: string | undefined): void {
    if (name === undefined) {
      this.#defaultUserName = undefined;

      return;
    }

    const user = this.#users.get(name);

    if (!user) {
      throw new Error(`There is no user named "${name}"`);
    }

    if (user.kind === 'session' && (user.state !== 'active' || !user.session)) {
      throw new Error(`"${name}" has to log in on its own host before it can be the default user`);
    }

    if (user.kind === 'token' && user.state === 'expired') {
      throw new Error(`MI turned down the API token of "${name}"`);
    }

    this.#defaultUserName = name;
  }

  /**
   * Who `req` goes to MI as. `undefined` for a user host with no saved user behind it (a stale or
   * mistyped link), which must not fall back to anyone's identity.
   *
   * Decided once per request, when it is first asked, and the same answer after that: the cache,
   * the proxy and the Request Inspector look at a request at different moments (a page-data load
   * can come in between), and a default user changed meanwhile must not make one of them file
   * the request under another user than the one it went to MI as.
   *
   * `instance`, given by the code of one MI instance (its user host guard, its proxy): while the
   * users are another instance's, the request goes as no saved user (a user host, `undefined`; the
   * main host, the original user), and stays so for the rest of it.
   */
  resolve(req: Pick<IncomingMessage, 'headers'>, instance?: string): RequestUser | undefined {
    if (this.#resolved.has(req)) {
      return this.#resolved.get(req);
    }

    const name = getUserNameFromHost(req.headers.host);
    let requestUser: RequestUser | undefined;

    if (instance !== undefined && !this.isOf(instance)) {
      requestUser = name === undefined ? { key: '', user: undefined } : undefined;
    } else if (name === undefined) {
      const user = isMainHost(req.headers.host) ? this.defaultUser : undefined;

      requestUser = { key: user?.name ?? '', user };
    } else {
      // A renamed user's old host goes on as that user: tabs still open there keep working.
      const user = this.#users.get(name) ?? this.#users.get(this.#renamed.get(name) ?? '');

      requestUser = user ? { key: user.name, user } : undefined;
    }

    this.#resolved.set(req, requestUser);

    return requestUser;
  }
}

export const userRegistry = new UserRegistry();

/** Whether `req` loads a page in a tab (a navigation), rather than a fetch, an asset or a form post. */
function isPageNavigation(req: IncomingMessage): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return false;
  }

  const mode = req.headers['sec-fetch-mode'];

  if (typeof mode === 'string') {
    return mode === 'navigate';
  }

  // Clients that don't send Sec-Fetch-* headers.
  return String(req.headers.accept ?? '').includes('text/html');
}

/**
 * Answers every request to a user host that has no saved user behind it, instead of serving the
 * page as nobody in particular: a page load on the old host of a renamed user moves to the new one, any other
 * gets a 404. Works for both the Vite and the Next.js dev servers.
 */
export function createUserHostGuard(registry: UserRegistry = userRegistry, instance?: string) {
  return (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => {
    // As the code of this MI instance sees the users: none of another instance's (see resolve).
    const requestUser = registry.resolve(req, instance);
    const name = getUserNameFromHost(req.headers.host) ?? '';

    // A renamed user's old host: a page load moves the tab to the new host; anything else (a
    // fetch, a POST, a WebSocket) is served as the user right there, since a cross-origin redirect
    // would break it.
    if (requestUser?.user && name && requestUser.key !== name && isPageNavigation(req)) {
      const url = (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? '/';

      res.statusCode = 302;
      res.setHeader('Location', `${getUserOrigin(req, requestUser.key)}${url}`);
      res.setHeader('Cache-Control', 'no-store');
      res.end();

      return;
    }

    if (requestUser) {
      next();

      return;
    }

    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(`pp-dev has no user named "${name}". Open users from the pp-dev dev panel on the main host.`);
  };
}
