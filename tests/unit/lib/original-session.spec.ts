import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OriginalSession } from '../../../src/lib/original-session.js';
import type { MiUser } from '../../../src/lib/mi-identity.js';

/**
 * PP-4602: without an API token, the original user (the one the dev panel works as) is whoever is
 * logged in to MI on the main host. The proxy follows that host's MI session through MI's answers.
 */

const DEV: MiUser = { id: 7, username: 'dev' };
const ADMIN: MiUser = { id: 1, username: 'admin' };

/** A main-host request that carries `session` in its cookies. */
function request(session?: string, url = '/home') {
  return {
    method: 'GET',
    url,
    headers: session ? { cookie: `theme=dark; metric_insights_session=${session}` } : {},
  };
}

function response(statusCode = 200, setSession?: string, location?: string) {
  return {
    statusCode,
    headers: {
      ...(setSession ? { 'set-cookie': [`metric_insights_session=${setSession}; path=/; httponly`] } : {}),
      ...(location ? { location } : {}),
    },
  };
}

describe('OriginalSession', () => {
  let original: OriginalSession;
  /** MI sessions that belong to an MI user; any other is a guest one. */
  let owners: Map<string, MiUser>;
  let check: ReturnType<typeof vi.fn<(session: string) => Promise<MiUser | undefined>>>;

  beforeEach(() => {
    owners = new Map([
      ['S1', DEV],
      ['S2', DEV],
      ['A1', ADMIN],
    ]);
    check = vi.fn(async (session: string) => owners.get(session));
    original = new OriginalSession();
    original.useCheck(check);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('knows nobody before a login', () => {
    expect(original.state).toBe('none');
    expect(original.session).toBeUndefined();
  });

  it('takes the session MI hands the main host on a login, once MI says whose it is', async () => {
    await original.observe(request('G1', '/login'), response(302, 'S1', '/home'));

    expect(check).toHaveBeenCalledWith('S1');
    expect(original.state).toBe('active');
    expect(original.session).toBe('S1');
    expect(original.miUser).toEqual(DEV);
  });

  it('takes a session the main host already carries (a login from before a dev server restart)', async () => {
    await original.observe(request('S1'), response());

    expect(original.session).toBe('S1');
  });

  it('never takes a guest session, and asks MI about it only once', async () => {
    await original.observe(request('G1'), response());
    expect(original.observe(request('G1'), response())).toBeUndefined();

    expect(original.state).toBe('none');
    expect(original.session).toBeUndefined();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('does not ask MI again about the session it keeps', async () => {
    await original.observe(request('S1'), response());

    expect(original.observe(request('S1'), response())).toBeUndefined();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('follows MI rotating the session', async () => {
    await original.observe(request('S1'), response());
    await original.observe(request('S1'), response(200, 'S2'));

    expect(original.session).toBe('S2');
  });

  it('follows a login on localhost as another MI user', async () => {
    await original.observe(request('S1'), response());
    await original.observe(request('G1', '/login'), response(302, 'A1'));

    expect(original.miUser).toEqual(ADMIN);
    expect(original.session).toBe('A1');
  });

  it('ends when MI turns away a request sent with the session it keeps', async () => {
    await original.observe(request('S1'), response());

    original.observe(request('S1', '/api/page'), response(302, undefined, 'https://mi.example.com/login'));

    expect(original.state).toBe('expired');
    expect(original.session).toBeUndefined();
    // Who to log in as again.
    expect(original.miUser).toEqual(DEV);
  });

  it.each([401, 412])('ends on a %i to a request with the session it keeps', async (status) => {
    await original.observe(request('S1'), response());

    original.observe(request('S1', '/api/page'), response(status));

    expect(original.state).toBe('expired');
  });

  it('does not end on a refused request sent with another session', async () => {
    await original.observe(request('S1'), response());

    original.observe(request('OLD', '/api/page'), response(401));

    expect(original.session).toBe('S1');
  });

  it('ends when MI hands out a guest session in place of the one it keeps', async () => {
    await original.observe(request('S1'), response());
    await original.observe(request('S1'), response(200, 'G2'));

    expect(original.state).toBe('expired');
  });

  it('does not end on a guest session that replaced another one', async () => {
    await original.observe(request('S1'), response());
    await original.observe(request('OLD'), response(200, 'G2'));

    expect(original.session).toBe('S1');
  });

  it('ends at once on a logout', async () => {
    await original.observe(request('S1'), response());

    original.loggedOut();

    expect(original.state).toBe('expired');
  });

  it('comes back with a new login after it ended', async () => {
    await original.observe(request('S1'), response());
    original.loggedOut();
    await original.observe(request('G1', '/login'), response(302, 'S2'));

    expect(original.state).toBe('active');
    expect(original.session).toBe('S2');
  });

  // Review of #401: a logout before the check of the session it ended was answered let that late
  // answer make the dead session the login, and the dev panel went with it until MI refused a call.
  it('does not take a session still being checked when it is logged out', async () => {
    let release!: () => void;

    check.mockImplementationOnce((session) => new Promise((resolve) => (release = () => resolve(owners.get(session)))));

    const pending = original.observe(request('S1'), response());

    original.loggedOut();
    release();
    await pending;

    expect(original.state).toBe('none');
    expect(original.session).toBeUndefined();
  });

  it('does not check again a session MI could not answer for once it is logged out', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    check.mockRejectedValueOnce(new Error('MI is down'));

    await original.observe(request('S1'), response());
    original.loggedOut();

    vi.setSystemTime(Date.now() + 6000);

    expect(original.observe(request(), response())).toBeUndefined();
    expect(original.state).toBe('none');
  });

  it('takes a check MI could not answer for no verdict, and asks again later', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    check.mockRejectedValueOnce(new Error('MI is down'));

    await original.observe(request('G1', '/login'), response(302, 'S1'));
    expect(original.state).toBe('none');

    // Too soon: not asked again yet.
    expect(original.observe(request(), response())).toBeUndefined();

    vi.setSystemTime(Date.now() + 6000);
    await original.observe(request(), response());

    expect(original.session).toBe('S1');
  });

  it('lets the latest check win', async () => {
    let releaseOld!: () => void;

    check.mockImplementationOnce(
      (session) => new Promise((resolve) => (releaseOld = () => resolve(owners.get(session)))),
    );

    const old = original.observe(request('S1'), response());
    await original.observe(request('A1'), response());

    releaseOld();
    await old;

    expect(original.session).toBe('A1');
  });

  it('forgets everything on clear, a check still running included', async () => {
    let release!: () => void;

    check.mockImplementationOnce((session) => new Promise((resolve) => (release = () => resolve(owners.get(session)))));

    const pending = original.observe(request('S1'), response());

    original.clear();
    release();
    await pending;

    expect(original.state).toBe('none');
    expect(original.session).toBeUndefined();
  });

  // Review of #401: a late answer to a request sent before a newer login brought the older login
  // back, and the dev panel then wrote to MI as the wrong MI user.
  describe('sessions a newer login left behind', () => {
    beforeEach(async () => {
      owners.set('S1b', DEV);
      await original.observe(request('S1'), response());
      await original.observe(request('G1', '/login'), response(302, 'A1'));
      check.mockClear();
    });

    it('does not bring back the older login on a late answer to a request sent with it', () => {
      expect(original.isLeftBehindRequest(request('S1'))).toBe(true);
      expect(original.observe(request('S1'), response())).toBeUndefined();

      expect(check).not.toHaveBeenCalled();
      expect(original.session).toBe('A1');
    });

    it("does not take MI's rotation of a session left behind", () => {
      expect(original.observe(request('S1'), response(200, 'S1b'))).toBeUndefined();

      expect(check).not.toHaveBeenCalled();
      expect(original.session).toBe('A1');
    });

    it('does not end the newer login on a refused late request', () => {
      original.observe(request('S1', '/api/page'), response(401));

      expect(original.session).toBe('A1');
    });

    it('takes any login once logged out, the older one included', async () => {
      original.loggedOut();
      await original.observe(request('S1'), response());

      expect(original.session).toBe('S1');
    });

    it('remembers the sessions it left behind, also once the login ended', () => {
      original.loggedOut();

      expect(original.hasLeft('S1')).toBe(true);
      expect(original.hasLeft('A1')).toBe(true);
      expect(original.hasLeft('OTHER')).toBe(false);
    });
  });

  // Review of #401: an ended login noticed through a dev panel call sent no new session to the
  // browser, so nothing dropped what was cached for it.
  describe('change listeners', () => {
    let changed: ReturnType<typeof vi.fn<() => void>>;

    beforeEach(() => {
      changed = vi.fn<() => void>();
      original.onChange(changed);
    });

    it('tells of a login, a login as another MI user and an ended login', async () => {
      await original.observe(request('S1'), response());
      expect(changed).toHaveBeenCalledTimes(1);

      await original.observe(request('S1'), response(200, 'A1'));
      expect(changed).toHaveBeenCalledTimes(2);

      owners.delete('A1');
      await original.recheck('A1');
      expect(original.state).toBe('expired');
      expect(changed).toHaveBeenCalledTimes(3);
    });

    it('says nothing when MI only rotates the session of the same MI user', async () => {
      await original.observe(request('S1'), response());
      await original.observe(request('S1'), response(200, 'S2'));

      expect(original.session).toBe('S2');
      expect(changed).toHaveBeenCalledTimes(1);
    });
  });

  describe('recheck after MI refused a dev panel call', () => {
    beforeEach(async () => {
      await original.observe(request('S1'), response());
      check.mockClear();
    });

    it('ends the session when MI says it is a guest one now', async () => {
      owners.delete('S1');

      await original.recheck('S1');

      expect(original.state).toBe('expired');
    });

    it('keeps the session when MI still knows its user (a page the user may not see)', async () => {
      await original.recheck('S1');

      expect(check).toHaveBeenCalledWith('S1');
      expect(original.session).toBe('S1');
    });

    it('ignores a call sent with another session, or none', () => {
      expect(original.recheck('OTHER')).toBeUndefined();
      expect(original.recheck(undefined)).toBeUndefined();
      expect(check).not.toHaveBeenCalled();
    });
  });
});

// PP-4840: a dev server switching to another MI instance still answers requests of the old one for a
// while. Its late responses sent the old instance's session to the new one to be checked, and its
// calls went out with the new instance's session.
describe('OriginalSession — one MI instance at a time', () => {
  const A = 'https://a.mi.example.com';
  const B = 'https://b.mi.example.com';
  let original: OriginalSession;
  let checkA: ReturnType<typeof vi.fn<(session: string) => Promise<MiUser | undefined>>>;
  let checkB: ReturnType<typeof vi.fn<(session: string) => Promise<MiUser | undefined>>>;

  beforeEach(() => {
    original = new OriginalSession();
    checkA = vi.fn(async (session: string) => (session === 'A1' ? DEV : undefined));
    checkB = vi.fn(async (session: string) => (session === 'B1' ? ADMIN : undefined));
  });

  it("drops the old instance's late responses once the new one is bound", async () => {
    original.bind(A, checkA);

    const fromA = original.for(A);

    original.bind(B, checkB);

    expect(fromA.observe(request(undefined, '/login'), response(302, 'A2', '/home'))).toBeUndefined();
    expect(fromA.observe(request('A2'), response())).toBeUndefined();
    expect(checkA).not.toHaveBeenCalled();
    expect(checkB).not.toHaveBeenCalled();
    expect(original.state).toBe('none');
  });

  it("keeps the new instance's login from the old one's calls, logout and refusals", async () => {
    original.bind(A, checkA);

    const fromA = original.for(A);

    original.bind(B, checkB);
    await original.for(B).observe(request('B1'), response());

    expect(original.for(B).session).toBe('B1');
    expect(fromA.session).toBeUndefined();
    expect(fromA.isLeftBehindRequest(request('B1'))).toBe(false);
    expect(fromA.recheck('B1')).toBeUndefined();

    fromA.loggedOut();

    expect(original.state).toBe('active');
    expect(checkB).toHaveBeenCalledTimes(1);
  });

  it('forgets the login when another instance is bound, and keeps it for the same one', async () => {
    original.bind(A, checkA);
    await original.for(A).observe(request('A1'), response());

    // The same instance again (a restart), its URL with a trailing slash.
    original.bind(`${A}/`, checkA);
    expect(original.for(A).session).toBe('A1');

    original.bind(B, checkB);
    expect(original.state).toBe('none');
    expect(original.for(B).session).toBeUndefined();
  });

  it('drops a check of the old instance that answers after the new one is bound', async () => {
    let answer!: (user: MiUser | undefined) => void;

    checkA.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    original.bind(A, checkA);

    const checking = original.for(A).observe(request('A1'), response());

    original.bind(B, checkB);
    answer(DEV);
    await checking;

    expect(original.state).toBe('none');
  });
});
