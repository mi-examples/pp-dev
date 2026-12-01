import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInternalServer } from '../../../src/lib/internal.middleware.js';
import { registerUserRoutes, USERS_API_PATH } from '../../../src/lib/user-routes.js';
import { UserRegistry } from '../../../src/lib/user-registry.js';
import type { MiAPI } from '../../../src/lib/pp.middleware.js';
import { OriginalSession } from '../../../src/lib/original-session.js';

/** PP-4595: adding a saved user by API token through the internal API. */

function call(port: number, method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          host: 'localhost:3000',
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];

        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();

          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
        });
      },
    );

    req.on('error', reject);
    req.end(payload);
  });
}

describe('user routes', () => {
  let server: http.Server;
  let port: number;
  const users = new UserRegistry();
  const original = new OriginalSession();
  const authInfo = vi.fn();
  const miAPI = {
    personalAccessToken: 'original-token' as string | undefined,
    get: (path: string, headers: Record<string, string>) => authInfo(path, headers),
  };

  beforeAll(async () => {
    const app = createInternalServer();

    registerUserRoutes(app, { miAPI: miAPI as unknown as MiAPI, users, originalSession: original });

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    users.clear();
    original.clear();
    authInfo.mockReset();
    authInfo.mockResolvedValue({ data: { user: { user_id: 42, username: 'viewer@example.com' } } });
    miAPI.personalAccessToken = 'original-token';
  });

  it('adds a user after MI accepts its token, and never sends the token back', async () => {
    const added = await call(port, 'POST', USERS_API_PATH, { name: 'viewer', token: ' viewer-token ' });

    expect(added.status).toBe(201);
    expect(added.body.user).toEqual({
      name: 'viewer',
      kind: 'token',
      miUser: { id: 42, username: 'viewer@example.com' },
      origin: 'http://viewer.localhost:3000',
    });
    expect(JSON.stringify(added.body)).not.toContain('viewer-token');

    expect(authInfo).toHaveBeenCalledWith(
      '/data/page/index/auth/info',
      expect.objectContaining({ Authorization: 'Bearer viewer-token' }),
    );
    expect(users.get('viewer')?.token).toBe('viewer-token');

    const listed = await call(port, 'GET', USERS_API_PATH);

    expect(listed.body).toEqual({
      available: true,
      original: { kind: 'token' },
      users: [added.body.user],
      defaultUser: null,
    });
    expect(JSON.stringify(listed.body)).not.toContain('viewer-token');
  });

  it('needs the original user: a token, or a login on localhost', async () => {
    miAPI.personalAccessToken = undefined;

    const res = await call(port, 'POST', USERS_API_PATH, { name: 'viewer', token: 'viewer-token' });

    expect(res).toMatchObject({ status: 409, body: { code: 'ORIGINAL_USER_REQUIRED' } });
    expect(authInfo).not.toHaveBeenCalled();
  });

  it.each([
    [{ token: 'viewer-token' }, 'INVALID_NAME'],
    [{ name: 'Viewer One', token: 'viewer-token' }, 'INVALID_NAME'],
    [{ name: 'viewer' }, 'TOKEN_REQUIRED'],
    [{ name: 'viewer', token: '   ' }, 'TOKEN_REQUIRED'],
  ])('rejects %j with %s', async (body, code) => {
    const res = await call(port, 'POST', USERS_API_PATH, body);

    expect(res).toMatchObject({ status: 400, body: { code } });
    expect(authInfo).not.toHaveBeenCalled();
    expect(users.list()).toEqual([]);
  });

  it('rejects a taken name before asking MI', async () => {
    users.add({ name: 'viewer', kind: 'token', token: 'old-token' });

    const res = await call(port, 'POST', USERS_API_PATH, { name: 'viewer', token: 'viewer-token' });

    expect(res).toMatchObject({ status: 409, body: { code: 'NAME_TAKEN' } });
    expect(authInfo).not.toHaveBeenCalled();
    expect(users.get('viewer')?.token).toBe('old-token');
  });

  it('does not add a user when the project or MI instance changed while its token was checked', async () => {
    users.useContext('/work/app\nhttps://mi-a.example.com');

    let release!: () => void;

    authInfo.mockImplementationOnce(
      () =>
        new Promise((resolve) => (release = () => resolve({ data: { user: { user_id: 42, username: 'viewer' } } }))),
    );

    const adding = call(port, 'POST', USERS_API_PATH, { name: 'viewer', token: 'viewer-token' });

    await vi.waitFor(() => expect(release).toBeDefined());
    users.useContext('/work/app\nhttps://mi-b.example.com');
    release();

    expect(await adding).toMatchObject({ status: 409, body: { code: 'CONTEXT_CHANGED' } });
    expect(users.list()).toEqual([]);
  });

  it('rejects a token MI turns down', async () => {
    authInfo.mockRejectedValue(Object.assign(new Error('Unauthorized'), { response: { status: 401, data: {} } }));

    const res = await call(port, 'POST', USERS_API_PATH, { name: 'viewer', token: 'bad-token' });

    expect(res).toMatchObject({ status: 400, body: { code: 'INVALID_TOKEN' } });
    expect(users.list()).toEqual([]);
  });

  it('rejects a token MI answers without a user', async () => {
    authInfo.mockResolvedValue({ data: {} });

    const res = await call(port, 'POST', USERS_API_PATH, { name: 'viewer', token: 'viewer-token' });

    expect(res).toMatchObject({ status: 400, body: { code: 'INVALID_TOKEN' } });
  });

  it('reports MI in maintenance (a page instead of JSON) as unreachable, not as a bad token', async () => {
    authInfo.mockResolvedValue({ data: '<html><body>Maintenance</body></html>' });

    const res = await call(port, 'POST', USERS_API_PATH, { name: 'viewer', token: 'viewer-token' });

    expect(res).toMatchObject({ status: 502, body: { code: 'MI_UNAVAILABLE' } });
    expect(users.list()).toEqual([]);
  });

  it('reports MI being unreachable apart from a bad token', async () => {
    authInfo.mockRejectedValue(new Error('connect ECONNREFUSED'));

    const res = await call(port, 'POST', USERS_API_PATH, { name: 'viewer', token: 'viewer-token' });

    expect(res).toMatchObject({ status: 502, body: { code: 'MI_UNAVAILABLE' } });
  });

  it('adds a session user that logs in on its own host, without asking MI', async () => {
    const added = await call(port, 'POST', USERS_API_PATH, { name: 'qa', kind: 'session' });

    expect(added.status).toBe(201);
    expect(added.body.user).toEqual({
      name: 'qa',
      kind: 'session',
      state: 'pending',
      origin: 'http://qa.localhost:3000',
      loginUrl: 'http://qa.localhost:3000/login',
    });
    expect(authInfo).not.toHaveBeenCalled();
    expect(users.get('qa')?.state).toBe('pending');
  });

  it('never sends a session user its MI session back', async () => {
    Object.assign(users.add({ name: 'qa', kind: 'session' }), { state: 'active', session: 'SECRET-SESSION' });

    const listed = await call(port, 'GET', USERS_API_PATH);

    expect(listed.body.users[0]).toMatchObject({ name: 'qa', state: 'active' });
    expect(JSON.stringify(listed.body)).not.toContain('SECRET-SESSION');
  });

  it('rejects an unknown kind', async () => {
    const res = await call(port, 'POST', USERS_API_PATH, { name: 'qa', kind: 'password' });

    expect(res).toMatchObject({ status: 400, body: { code: 'INVALID_KIND' } });
  });

  it('needs the original user for a session user too', async () => {
    miAPI.personalAccessToken = undefined;

    const res = await call(port, 'POST', USERS_API_PATH, { name: 'qa', kind: 'session' });

    expect(res).toMatchObject({ status: 409, body: { code: 'ORIGINAL_USER_REQUIRED' } });
  });

  it('says users are unavailable without the original token', async () => {
    miAPI.personalAccessToken = undefined;

    const listed = (await call(port, 'GET', USERS_API_PATH)).body;

    expect(listed).toMatchObject({ available: false, original: { kind: 'session', state: 'none' } });
    expect(listed).not.toHaveProperty('environment');

    const res = await call(port, 'POST', USERS_API_PATH, { name: 'qa', kind: 'session' });

    expect(res.body.error).toContain('your own API token (mi.token or MI_ACCESS_TOKEN)');
  });

  // PP-4840: a dev server switching to another MI instance still answers its panel for a while. A
  // user added there had its token checked with the old instance and was kept in the new one's file.
  it("changes no users once they are another MI instance's", async () => {
    const app = createInternalServer();
    const others = new UserRegistry();

    others.useContext('/app\nhttps://new.mi.example.com', 'https://new.mi.example.com');
    others.add({ name: 'bob', kind: 'token', token: 'new-token' });
    registerUserRoutes(app, {
      miAPI: miAPI as unknown as MiAPI,
      users: others,
      originalSession: original,
      miUrl: 'https://old.mi.example.com/',
    });

    const oldServer = http.createServer(app);

    await new Promise<void>((resolve) => oldServer.listen(0, '127.0.0.1', resolve));

    try {
      const oldPort = (oldServer.address() as AddressInfo).port;
      const answers = [
        await call(oldPort, 'POST', USERS_API_PATH, { name: 'qa', kind: 'token', token: 'qa-token' }),
        await call(oldPort, 'PUT', `${USERS_API_PATH}/default`, { name: 'bob' }),
        await call(oldPort, 'PATCH', `${USERS_API_PATH}/bob`, { name: 'robert' }),
        await call(oldPort, 'DELETE', `${USERS_API_PATH}/bob`),
      ];

      for (const answer of answers) {
        expect(answer).toMatchObject({ status: 409, body: { code: 'MI_INSTANCE_CHANGED' } });
      }

      expect(authInfo).not.toHaveBeenCalled();
      expect(others.list().map((user) => user.name)).toEqual(['bob']);
      expect(others.defaultUser).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => oldServer.close(() => resolve()));
    }
  });

  // PP-4840: the environment is shown next to the original user, and its token never falls back to
  // mi.token / MI_ACCESS_TOKEN, so those are not the settings to name.
  it('names a named MI environment and its own token settings', async () => {
    const app = createInternalServer();
    const envMiAPI = { personalAccessToken: undefined, get: authInfo };

    registerUserRoutes(app, {
      miAPI: envMiAPI as unknown as MiAPI,
      envName: 'staging-eu',
      users: new UserRegistry(),
      originalSession: new OriginalSession(),
    });

    const envServer = http.createServer(app);

    await new Promise<void>((resolve) => envServer.listen(0, '127.0.0.1', resolve));

    try {
      const envPort = (envServer.address() as AddressInfo).port;

      expect((await call(envPort, 'GET', USERS_API_PATH)).body).toMatchObject({
        available: false,
        environment: 'staging-eu',
      });

      const res = await call(envPort, 'POST', USERS_API_PATH, { name: 'qa', kind: 'session' });

      expect(res).toMatchObject({ status: 409, body: { code: 'ORIGINAL_USER_REQUIRED' } });
      expect(res.body.error).toContain('your own API token (envs.staging-eu.token or MI_ACCESS_TOKEN_STAGING_EU)');
    } finally {
      await new Promise<void>((resolve) => envServer.close(() => resolve()));
    }
  });

  describe('original user from a login on localhost (PP-4602)', () => {
    /** A request of the main host that carries the MI session of a login. */
    const mainHostRequest = (session: string) => ({
      headers: { cookie: `metric_insights_session=${session}` },
      method: 'GET',
      url: '/home',
    });

    beforeEach(async () => {
      miAPI.personalAccessToken = undefined;
      original.useCheck(async (session) => (session === 'MAIN-SESSION' ? { id: 7, username: 'dev' } : undefined));
      await original.observe(mainHostRequest('MAIN-SESSION'), { statusCode: 200, headers: {} });
    });

    it('adds users without a token while you are logged in on localhost', async () => {
      const listed = await call(port, 'GET', USERS_API_PATH);

      expect(listed.body).toMatchObject({
        available: true,
        original: { kind: 'session', state: 'active', miUser: { id: 7, username: 'dev' } },
      });
      expect(JSON.stringify(listed.body)).not.toContain('MAIN-SESSION');

      expect((await call(port, 'POST', USERS_API_PATH, { name: 'qa', kind: 'session' })).status).toBe(201);
      expect((await call(port, 'POST', USERS_API_PATH, { name: 'viewer', token: 'viewer-token' })).status).toBe(201);
    });

    it('stops adding users once your MI session on localhost ends, and says to log in again', async () => {
      await original.observe(mainHostRequest('MAIN-SESSION'), { statusCode: 401, headers: {} });

      expect((await call(port, 'GET', USERS_API_PATH)).body).toMatchObject({
        available: false,
        original: { kind: 'session', state: 'expired', miUser: { id: 7, username: 'dev' } },
      });

      const res = await call(port, 'POST', USERS_API_PATH, { name: 'qa', kind: 'session' });

      expect(res).toMatchObject({ status: 409, body: { code: 'ORIGINAL_USER_REQUIRED' } });
      expect(res.body.error).toContain('log in again on localhost');
    });

    it('goes by the token when there is one', async () => {
      miAPI.personalAccessToken = 'original-token';

      expect((await call(port, 'GET', USERS_API_PATH)).body.original).toEqual({ kind: 'token' });
    });
  });

  describe('default user (PP-4597)', () => {
    it('makes a user the default, and the original user again', async () => {
      users.add({ name: 'viewer', kind: 'token', token: 'viewer-token' });

      expect(await call(port, 'PUT', `${USERS_API_PATH}/default`, { name: 'viewer' })).toMatchObject({
        status: 200,
        body: { defaultUser: 'viewer' },
      });
      expect(users.defaultUser?.name).toBe('viewer');
      expect((await call(port, 'GET', USERS_API_PATH)).body.defaultUser).toBe('viewer');

      await call(port, 'PUT', `${USERS_API_PATH}/default`, { name: null });

      expect(users.defaultUser).toBeUndefined();
    });

    it('refuses an unknown user, a session user that has not logged in, and a bad name', async () => {
      users.add({ name: 'qa', kind: 'session' });

      expect(await call(port, 'PUT', `${USERS_API_PATH}/default`, { name: 'ghost' })).toMatchObject({
        status: 404,
        body: { code: 'NOT_FOUND' },
      });
      expect(await call(port, 'PUT', `${USERS_API_PATH}/default`, { name: 'qa' })).toMatchObject({
        status: 409,
        body: { code: 'NOT_LOGGED_IN' },
      });
      expect(await call(port, 'PUT', `${USERS_API_PATH}/default`, { name: 42 })).toMatchObject({
        status: 400,
        body: { code: 'INVALID_NAME' },
      });
      expect(users.defaultUser).toBeUndefined();
    });
  });

  describe('editing a token user', () => {
    beforeEach(() => {
      users.add({
        name: 'viewer',
        kind: 'token',
        token: 'viewer-token',
        miUser: { id: 42, username: 'viewer@example.com' },
      });
    });

    it('renames it, keeping its token, without asking MI', async () => {
      const edited = await call(port, 'PATCH', `${USERS_API_PATH}/viewer`, { name: 'reader' });

      expect(edited.status).toBe(200);
      expect(edited.body.user).toMatchObject({ name: 'reader', origin: 'http://reader.localhost:3000' });
      expect(JSON.stringify(edited.body)).not.toContain('viewer-token');
      expect(authInfo).not.toHaveBeenCalled();
      expect(users.get('reader')).toMatchObject({ token: 'viewer-token' });
      expect(users.renamedTo('viewer')).toBe('reader');
    });

    it('replaces its token once MI accepts the new one', async () => {
      authInfo.mockResolvedValue({ data: { user: { user_id: 7, username: 'qa@example.com' } } });

      const edited = await call(port, 'PATCH', `${USERS_API_PATH}/viewer`, { name: 'viewer', token: ' new-token ' });

      expect(edited.status).toBe(200);
      expect(authInfo).toHaveBeenCalledWith(
        '/data/page/index/auth/info',
        expect.objectContaining({ Authorization: 'Bearer new-token' }),
      );
      expect(users.get('viewer')).toMatchObject({ token: 'new-token', miUser: { id: 7 } });
    });

    it('keeps the old token and user when MI turns the new one down', async () => {
      const viewer = users.get('viewer');

      authInfo.mockRejectedValue(Object.assign(new Error('Unauthorized'), { response: { status: 401, data: {} } }));

      const edited = await call(port, 'PATCH', `${USERS_API_PATH}/viewer`, { name: 'reader', token: 'bad-token' });

      expect(edited).toMatchObject({ status: 400, body: { code: 'INVALID_TOKEN' } });
      expect(users.get('viewer')).toBe(viewer);
      expect(users.get('reader')).toBeUndefined();
    });

    // A user MI turned down (restored while MI was in maintenance, say) could only be removed and
    // added again: the same token was taken as "nothing to check".
    it('asks MI again about the same token of a user MI had turned down', async () => {
      users.clear();
      users.add({ name: 'viewer', kind: 'token', token: 'viewer-token', state: 'expired' });

      const edited = await call(port, 'PATCH', `${USERS_API_PATH}/viewer`, { token: 'viewer-token' });

      expect(edited.status).toBe(200);
      expect(authInfo).toHaveBeenCalledWith(
        '/data/page/index/auth/info',
        expect.objectContaining({ Authorization: 'Bearer viewer-token' }),
      );
      expect(users.get('viewer')).toMatchObject({ token: 'viewer-token', miUser: { id: 42 } });
      expect(users.get('viewer')?.state).toBeUndefined();
    });

    it('leaves such a user as it was when MI turns the same token down again', async () => {
      users.clear();
      users.add({ name: 'viewer', kind: 'token', token: 'viewer-token', state: 'expired' });
      authInfo.mockRejectedValue(Object.assign(new Error('Unauthorized'), { response: { status: 401, data: {} } }));

      const edited = await call(port, 'PATCH', `${USERS_API_PATH}/viewer`, { token: 'viewer-token' });

      expect(edited).toMatchObject({ status: 400, body: { code: 'INVALID_TOKEN' } });
      expect(users.get('viewer')?.state).toBe('expired');
    });

    it('refuses a bad or taken name', async () => {
      users.add({ name: 'qa', kind: 'session' });

      expect(await call(port, 'PATCH', `${USERS_API_PATH}/viewer`, { name: 'qa' })).toMatchObject({
        status: 409,
        body: { code: 'NAME_TAKEN' },
      });
      expect(await call(port, 'PATCH', `${USERS_API_PATH}/viewer`, { name: 'qa_power' })).toMatchObject({
        status: 400,
        body: { code: 'INVALID_NAME' },
      });
    });

    it('does not edit a session user or an unknown one', async () => {
      users.add({ name: 'qa', kind: 'session' });

      expect(await call(port, 'PATCH', `${USERS_API_PATH}/qa`, { name: 'qa2' })).toMatchObject({
        status: 400,
        body: { code: 'NOT_EDITABLE' },
      });
      expect(await call(port, 'PATCH', `${USERS_API_PATH}/ghost`, { name: 'ghost2' })).toMatchObject({
        status: 404,
        body: { code: 'NOT_FOUND' },
      });
    });
  });

  it('removes a user', async () => {
    users.add({ name: 'viewer', kind: 'token', token: 'viewer-token' });

    expect((await call(port, 'DELETE', `${USERS_API_PATH}/viewer`)).status).toBe(204);
    expect(users.list()).toEqual([]);
    expect(await call(port, 'DELETE', `${USERS_API_PATH}/viewer`)).toMatchObject({
      status: 404,
      body: { code: 'NOT_FOUND' },
    });
  });
});
