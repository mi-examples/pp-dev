// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  DEFAULT_SWITCH_DELAY,
  getOriginalMeta,
  getTabUserName,
  initUsersPanel,
  type UsersPanelHooks,
} from '../../../src/client/users-panel.js';

/** PP-4597: the dev panel's "Users" popover. */

function makePanel(): HTMLElement {
  const $panel = document.createElement('div');

  $panel.className = 'pp-dev-info-namespace pp-dev-info';
  $panel.innerHTML = '<button class="pp-dev-info__users-btn"></button>';
  document.body.appendChild($panel);

  return $panel;
}

const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as Response;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const usersResponse = {
  available: true,
  defaultUser: 'viewer',
  users: [
    {
      name: 'viewer',
      kind: 'token',
      miUser: { id: 42, username: 'viewer@example.com' },
      origin: 'http://viewer.localhost:3000',
    },
    {
      name: 'qa',
      kind: 'session',
      state: 'expired',
      origin: 'http://qa.localhost:3000',
      loginUrl: 'http://qa.localhost:3000/login',
    },
  ],
};

describe('getTabUserName', () => {
  it.each([
    ['viewer.localhost', 'viewer'],
    ['localhost', undefined],
    ['127.0.0.1', undefined],
    ['a.b.localhost', undefined],
  ])('reads %s as %s', (hostname, name) => {
    expect(getTabUserName(hostname)).toBe(name);
  });
});

describe('initUsersPanel', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    document.body.innerHTML = '';
    fetchMock = vi.fn(async () => json(200, usersResponse));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function openPopover(hooks?: UsersPanelHooks) {
    const $panel = makePanel();

    // jsdom has no navigation: a reload is a stub unless a test passes its own.
    initUsersPanel($panel, { reload: vi.fn(), ...hooks });
    $panel.querySelector<HTMLButtonElement>('.pp-dev-info__users-btn')!.click();
    await flush();

    return $panel;
  }

  it('lists you and the saved users, with the default checked', async () => {
    const $panel = await openPopover();
    const names = [...$panel.querySelectorAll('.pp-dev-info__users-name')].map((el) => el.firstChild?.textContent);
    const checked = $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-default:checked');

    expect(names).toEqual(['You', 'viewer', 'qa']);
    expect(checked?.value).toBe('viewer');
    expect($panel.textContent).toContain('viewer@example.com · API token');
    expect($panel.textContent).toContain('session expired');
  });

  it('says the main host works as the default user', async () => {
    const $panel = await openPopover();

    expect($panel.querySelector('.pp-dev-info__users-tab strong')!.textContent).toBe('viewer');
    expect($panel.querySelector('.pp-dev-info__users-row.is-current')!.getAttribute('data-user')).toBe('viewer');
    expect($panel.querySelector('.pp-dev-info__users-badge')!.closest('[data-user]')!.getAttribute('data-user')).toBe(
      'viewer',
    );
  });

  it("opens with the list loaded with the panel, before the popover's own request answers", async () => {
    const $panel = makePanel();

    initUsersPanel($panel);
    await flush();
    // The popover's own request never answers.
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
    $panel.querySelector<HTMLButtonElement>('.pp-dev-info__users-btn')!.click();

    expect($panel.querySelectorAll('.pp-dev-info__users-row')).toHaveLength(3);
    expect($panel.querySelector('.pp-dev-info__users-tab strong')!.textContent).toBe('viewer');
  });

  it("marks this tab's user apart from localhost's default on a user's tab", async () => {
    const { jsdom } = globalThis as unknown as { jsdom: { reconfigure(opts: { url: string }): void } };

    jsdom.reconfigure({ url: 'http://qa.localhost:3000/' });

    try {
      const $panel = await openPopover();
      const $badge = $panel.querySelector('.pp-dev-info__users-badge')!;

      expect($panel.querySelectorAll('.pp-dev-info__users-badge')).toHaveLength(1);
      expect($badge.closest('[data-user]')!.getAttribute('data-user')).toBe('qa');
      expect($panel.querySelector<HTMLInputElement>('.pp-dev-info__users-default:checked')!.value).toBe('viewer');
    } finally {
      jsdom.reconfigure({ url: 'http://localhost:3000/' });
    }
  });

  it("offers to open the main host as you on a user's tab only while you are the default", async () => {
    const { jsdom } = globalThis as unknown as { jsdom: { reconfigure(opts: { url: string }): void } };

    jsdom.reconfigure({ url: 'http://qa.localhost:3000/' });

    try {
      const $withDefault = await openPopover();

      // localhost works as viewer now: viewer's own row opens it as viewer.
      expect($withDefault.querySelector('[data-focus-key=":open"]')).toBeNull();

      document.body.innerHTML = '';
      fetchMock.mockImplementation(async () => json(200, { ...usersResponse, defaultUser: null }));

      const $withoutDefault = await openPopover();

      expect($withoutDefault.querySelector('[data-focus-key=":open"]')).not.toBeNull();
    } finally {
      jsdom.reconfigure({ url: 'http://localhost:3000/' });
    }
  });

  it('says an IP address works as you, whatever the default user', async () => {
    const { jsdom } = globalThis as unknown as { jsdom: { reconfigure(opts: { url: string }): void } };

    jsdom.reconfigure({ url: 'http://127.0.0.1:3000/' });

    try {
      const $panel = await openPopover();

      expect($panel.querySelector('.pp-dev-info__users-tab strong')!.textContent).toBe('you');
      expect($panel.querySelector('.pp-dev-info__users-row.is-current')!.getAttribute('data-user')).toBeNull();
    } finally {
      jsdom.reconfigure({ url: 'http://localhost:3000/' });
    }
  });

  it('offers to log in again only to a session user that needs it, and not as the default', async () => {
    const $panel = await openPopover();
    const $qa = $panel.querySelector('[data-user="qa"]')!;
    const $viewer = $panel.querySelector('[data-user="viewer"]')!;

    expect($qa.querySelector('.pp-dev-info__users-action--accent')?.textContent).toBe('Log in');
    expect($qa.querySelector<HTMLInputElement>('.pp-dev-info__users-default')!.disabled).toBe(true);
    expect($viewer.querySelector('.pp-dev-info__users-action--accent')).toBeNull();
  });

  it('marks a token user MI turned down, and keeps it from being the default', async () => {
    fetchMock.mockImplementation(async () =>
      json(200, {
        ...usersResponse,
        defaultUser: null,
        users: [{ name: 'old', kind: 'token', state: 'expired', origin: 'http://old.localhost:3000' }],
      }),
    );

    const $panel = await openPopover();
    const $old = $panel.querySelector('[data-user="old"]')!;

    expect($old.textContent).toContain('API token turned down by MI');
    expect($old.classList.contains('needs-login')).toBe(true);
    expect($old.querySelector<HTMLInputElement>('.pp-dev-info__users-default')!.disabled).toBe(true);
    expect($old.querySelector('.pp-dev-info__users-action--accent')).toBeNull();
  });

  it('adds a token user', async () => {
    const $panel = await openPopover();

    $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-name-input')!.value = 'admin';
    $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-token')!.value = 'admin-token';
    fetchMock.mockResolvedValueOnce(json(201, { user: { name: 'admin', kind: 'token', origin: 'x' } }));
    $panel.querySelector<HTMLFormElement>('.pp-dev-info__users-add')!.requestSubmit();
    await flush();

    expect(fetchMock).toHaveBeenCalledWith(
      '/@api/users',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: 'admin', token: 'admin-token' }) }),
    );
  });

  // The login page opened after the request had answered: no longer from the click, so Safari and
  // Chrome blocked it as a popup. The tab opens on the click and goes to the page once it is known.
  it('adds a session user and opens its login page from the click itself', async () => {
    const loginTab = { location: { href: '' }, close: vi.fn() };
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(loginTab as unknown as Window);
    const $panel = await openPopover();

    $panel.querySelector<HTMLButtonElement>('[data-kind="session"]')!.click();
    expect($panel.querySelector<HTMLInputElement>('.pp-dev-info__users-token')!.hidden).toBe(true);

    $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-name-input')!.value = 'qa2';
    fetchMock.mockResolvedValueOnce(
      json(201, { user: { name: 'qa2', kind: 'session', origin: 'o', loginUrl: 'http://qa2.localhost:3000/login' } }),
    );
    $panel.querySelector<HTMLFormElement>('.pp-dev-info__users-add')!.requestSubmit();

    // Before anything was awaited.
    expect(openSpy).toHaveBeenCalledWith('', '_blank');

    await flush();
    await flush();

    expect(fetchMock).toHaveBeenCalledWith(
      '/@api/users',
      expect.objectContaining({ body: JSON.stringify({ name: 'qa2', kind: 'session' }) }),
    );
    expect(loginTab.location.href).toBe('http://qa2.localhost:3000/login');
    expect(loginTab.close).not.toHaveBeenCalled();
  });

  it('closes the login tab again when the session user could not be added', async () => {
    const loginTab = { location: { href: '' }, close: vi.fn() };

    vi.spyOn(window, 'open').mockReturnValue(loginTab as unknown as Window);

    const $panel = await openPopover();

    $panel.querySelector<HTMLButtonElement>('[data-kind="session"]')!.click();
    $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-name-input')!.value = 'viewer';
    fetchMock.mockResolvedValueOnce(json(409, { error: 'A user named "viewer" already exists' }));
    $panel.querySelector<HTMLFormElement>('.pp-dev-info__users-add')!.requestSubmit();
    await flush();
    await flush();

    expect(loginTab.close).toHaveBeenCalled();
  });

  it('lets the browser refuse a name its pattern rejects, sending and opening nothing', async () => {
    const openSpy = vi.spyOn(window, 'open');
    const $panel = await openPopover();
    const $input = $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-name-input')!;

    $panel.querySelector<HTMLButtonElement>('[data-kind="session"]')!.click();
    $input.value = 'Bad-';
    fetchMock.mockClear();
    $panel.querySelector<HTMLFormElement>('.pp-dev-info__users-add')!.requestSubmit();
    await flush();

    expect($input.validity.patternMismatch).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('checks the name with the server’s rules before sending it, opening nothing', async () => {
    const openSpy = vi.spyOn(window, 'open');
    const $panel = await openPopover();

    $panel.querySelector<HTMLButtonElement>('[data-kind="session"]')!.click();
    // Longer than allowed: `maxlength` only stops typing, not a value set like this one.
    $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-name-input')!.value = 'a'.repeat(33);
    fetchMock.mockClear();
    $panel.querySelector<HTMLFormElement>('.pp-dev-info__users-add')!.requestSubmit();
    await flush();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    expect($panel.querySelector<HTMLElement>('.pp-dev-info__users-error')!.textContent).toContain('at most 32');
  });

  // The rules were copied by hand into the panel, and its `pattern` didn't compile where browsers
  // compile it (with the `v` flag), so they ignored it.
  it('gives the name input a pattern browsers accept, of the same rules as the server', async () => {
    const $panel = await openPopover();
    const $input = $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-name-input')!;
    const pattern = new RegExp(`^(?:${$input.pattern})$`, 'v');

    expect($input.maxLength).toBe(32);
    expect(['viewer', 'qa-2', 'a'].every((name) => pattern.test(name))).toBe(true);
    expect(['Viewer', '2qa', 'qa-', 'q_a'].some((name) => pattern.test(name))).toBe(false);
  });

  it("shows the API's error", async () => {
    const $panel = await openPopover();

    $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-name-input')!.value = 'viewer';
    fetchMock.mockResolvedValueOnce(json(409, { error: 'A user named "viewer" already exists' }));
    $panel.querySelector<HTMLFormElement>('.pp-dev-info__users-add')!.requestSubmit();
    await flush();
    await flush();

    const $error = $panel.querySelector<HTMLElement>('.pp-dev-info__users-error')!;

    expect($error.hidden).toBe(false);
    expect($error.textContent).toBe('A user named "viewer" already exists');
  });

  const afterDefaultSwitch = () => new Promise((resolve) => setTimeout(resolve, DEFAULT_SWITCH_DELAY + 50));
  const defaultPuts = () =>
    fetchMock.mock.calls.filter(
      ([url, init]) => url === '/@api/users/default' && (init as RequestInit)?.method === 'PUT',
    );

  // The page was rendered as the user before, and only its new requests went as the new one.
  it('switches the default user, and reloads localhost to show the page as that user', async () => {
    const reload = vi.fn();
    const $panel = await openPopover({ reload });
    const $you = $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-default[value=""]')!;

    $you.checked = true;
    $you.dispatchEvent(new Event('change'));
    await afterDefaultSwitch();

    expect(fetchMock).toHaveBeenCalledWith(
      '/@api/users/default',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ name: null }) }),
    );
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('keeps the page when the server refuses the switch', async () => {
    const reload = vi.fn();
    const $panel = await openPopover({ reload });

    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT' ? json(409, { error: 'No' }) : json(200, usersResponse),
    );

    const $you = $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-default[value=""]')!;

    $you.checked = true;
    $you.dispatchEvent(new Event('change'));
    await afterDefaultSwitch();
    await flush();

    expect(reload).not.toHaveBeenCalled();
    expect($panel.querySelector<HTMLInputElement>('.pp-dev-info__users-default:checked')!.value).toBe('viewer');
  });

  // Arrow keys move through the radios one change at a time: each sent a PUT, and each would reload.
  it('sends only the last of quick picks', async () => {
    const reload = vi.fn();
    const $panel = await openPopover({ reload });
    const $qa = $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-default[value="qa"]')!;
    const $you = $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-default[value=""]')!;

    $qa.checked = true;
    $qa.dispatchEvent(new Event('change'));
    $you.checked = true;
    $you.dispatchEvent(new Event('change'));
    await afterDefaultSwitch();

    expect(defaultPuts()).toHaveLength(1);
    expect(defaultPuts()[0]![1]).toMatchObject({ body: JSON.stringify({ name: null }) });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  // Picked again while a slow PUT ran: its answer reloaded the page under the later pick, whose PUT
  // never went.
  it('sends a pick made while the PUT before it runs, and reloads on the latest answer only', async () => {
    const reload = vi.fn();
    const $panel = await openPopover({ reload });
    const $qa = $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-default[value="qa"]')!;
    const $you = $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-default[value=""]')!;
    let answerFirst: (response: Response) => void = () => {};

    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (answerFirst = resolve)));
    $qa.checked = true;
    $qa.dispatchEvent(new Event('change'));
    await afterDefaultSwitch();
    $you.checked = true;
    $you.dispatchEvent(new Event('change'));
    await afterDefaultSwitch();

    // The second PUT waits for the first.
    expect(defaultPuts()).toHaveLength(1);

    answerFirst(json(200, { defaultUser: 'qa' }));
    await flush();
    await flush();

    expect(defaultPuts().map(([, init]) => (init as RequestInit).body)).toEqual([
      JSON.stringify({ name: 'qa' }),
      JSON.stringify({ name: null }),
    ]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  // A refresh while a pick's PUT was on its way saw the default it had already applied and reloaded,
  // before a later pick's PUT went.
  it('leaves the reload to the pick on its way, not to a refresh that sees it applied', async () => {
    const reload = vi.fn();
    const $panel = await openPopover({ reload });
    const $you = $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-default[value=""]')!;
    let answerPut: (response: Response) => void = () => {};

    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'PUT'
        ? new Promise<Response>((resolve) => (answerPut = resolve))
        : Promise.resolve(json(200, { ...usersResponse, defaultUser: null })),
    );
    $you.checked = true;
    $you.dispatchEvent(new Event('change'));
    await afterDefaultSwitch();
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();

    expect(reload).not.toHaveBeenCalled();

    answerPut(json(200, { defaultUser: null }));
    await flush();

    expect(reload).toHaveBeenCalledTimes(1);
  });

  // A disabled button loses the focus at once: asked after × was disabled, the confirm had nothing to
  // give the focus back to.
  it('asks before disabling ×, so the confirm can give the focus back to it', async () => {
    let disabledWhenAsked: boolean | undefined;
    const confirmModal = vi.fn(async () => {
      disabledWhenAsked = document.querySelector<HTMLButtonElement>('[data-remove="viewer"]')!.disabled;

      return false;
    });
    const $panel = await openPopover({ confirmModal });

    $panel.querySelector<HTMLButtonElement>('[data-remove="viewer"]')!.click();
    await flush();

    expect(confirmModal).toHaveBeenCalledTimes(1);
    expect(disabledWhenAsked).toBe(false);
  });

  // Removing localhost's default user makes localhost work as you: the page stayed as the user's.
  it('reloads localhost when its default user is removed, and only then', async () => {
    const reload = vi.fn();
    const $panel = await openPopover({ reload, confirmModal: async () => true });

    $panel.querySelector<HTMLButtonElement>('[data-remove="qa"]')!.click();
    await flush();

    expect(reload).not.toHaveBeenCalled();

    $panel.querySelector<HTMLButtonElement>('[data-remove="viewer"]')!.click();
    await flush();

    expect(reload).toHaveBeenCalledTimes(1);
  });

  // A user's host always works as its user: the default changes nothing there.
  it("keeps a user's tab when the default changes", async () => {
    const { jsdom } = globalThis as unknown as { jsdom: { reconfigure(opts: { url: string }): void } };

    jsdom.reconfigure({ url: 'http://qa.localhost:3000/' });

    try {
      const reload = vi.fn();
      const $panel = await openPopover({ reload });
      const $you = $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-default[value=""]')!;

      $you.checked = true;
      $you.dispatchEvent(new Event('change'));
      await afterDefaultSwitch();

      expect(defaultPuts()).toHaveLength(1);
      expect(reload).not.toHaveBeenCalled();
    } finally {
      jsdom.reconfigure({ url: 'http://localhost:3000/' });
    }
  });

  // On localhost working as a saved user the panel looked as it does working as you.
  it('marks the panel on localhost while it works as a saved user', async () => {
    const $panel = await openPopover();
    const $btn = $panel.querySelector<HTMLButtonElement>('.pp-dev-info__users-btn')!;

    expect($panel.classList.contains('pp-dev-info--user-tab')).toBe(true);
    expect($btn.title).toBe('This tab works as viewer. Users…');
  });

  it('leaves the panel unmarked on localhost while it works as you', async () => {
    fetchMock.mockImplementation(async () => json(200, { ...usersResponse, defaultUser: null }));

    const $panel = await openPopover();

    expect($panel.classList.contains('pp-dev-info--user-tab')).toBe(false);
    expect($panel.querySelector<HTMLButtonElement>('.pp-dev-info__users-btn')!.title).not.toContain('works as');
  });

  // A default changed in another tab (a user's tab included) left localhost rendered as the old
  // one, only relabelled, while its new requests went as the new one.
  it('reloads localhost once another tab changed its default user, when it is shown again', async () => {
    const reload = vi.fn();

    await openPopover({ reload });
    fetchMock.mockImplementation(async () => json(200, { ...usersResponse, defaultUser: 'qa' }));
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload localhost for a refresh with the same default user', async () => {
    const reload = vi.fn();

    await openPopover({ reload });
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();

    expect(reload).not.toHaveBeenCalled();
  });

  describe('refreshing while open', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('leaves the list, and the keyboard focus, alone when nothing changed', async () => {
      const $panel = await openPopover();
      const $open = $panel.querySelector<HTMLButtonElement>('[data-focus-key="viewer:open"]')!;

      $open.focus();
      vi.advanceTimersByTime(3000);
      await flush();

      expect($panel.querySelector('[data-focus-key="viewer:open"]')).toBe($open);
      expect(document.activeElement).toBe($open);
    });

    it('leaves the edit form, and what is typed into it, alone', async () => {
      const $panel = await openPopover();

      $panel.querySelector<HTMLButtonElement>('[data-edit="viewer"]')!.click();
      $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-edit-name')!.value = 'read';
      fetchMock.mockImplementation(async () =>
        json(200, { ...usersResponse, users: [...usersResponse.users].reverse() }),
      );
      vi.advanceTimersByTime(3000);
      await flush();

      expect($panel.querySelector<HTMLInputElement>('.pp-dev-info__users-edit-name')!.value).toBe('read');
    });

    it("puts the focus back on the same user's control when the list changes", async () => {
      const $panel = await openPopover();

      $panel.querySelector<HTMLButtonElement>('[data-focus-key="qa:remove"]')!.focus();
      fetchMock.mockImplementation(async () =>
        json(200, { ...usersResponse, users: [...usersResponse.users].reverse() }),
      );
      vi.advanceTimersByTime(3000);
      await flush();

      expect((document.activeElement as HTMLElement).dataset.focusKey).toBe('qa:remove');
    });
  });

  // The button said nothing of its popover, the focus stayed behind it and was not given back, and
  // Escape in the edit form closed the whole popover.
  describe('with the keyboard', () => {
    const escape = () =>
      (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );

    it('says it opens a popover, takes the focus into it and gives it back on Escape', async () => {
      const $panel = await openPopover();
      const $btn = $panel.querySelector<HTMLButtonElement>('.pp-dev-info__users-btn')!;
      const $popover = $panel.querySelector<HTMLElement>('.pp-dev-info__users')!;

      expect($btn.getAttribute('aria-haspopup')).toBe('dialog');
      expect($btn.getAttribute('aria-expanded')).toBe('true');
      expect($popover.getAttribute('role')).toBe('dialog');
      expect($popover.getAttribute('aria-label')).toBe('Users');
      expect($popover.contains(document.activeElement)).toBe(true);

      escape();

      expect($panel.querySelector('.pp-dev-info__users')).toBeNull();
      expect($btn.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe($btn);
    });

    it('closes only the edit form on Escape in it, back on its Edit button', async () => {
      const $panel = await openPopover();

      $panel.querySelector<HTMLButtonElement>('[data-edit="viewer"]')!.click();
      expect(document.activeElement).toBe($panel.querySelector('.pp-dev-info__users-edit-name'));

      escape();

      expect($panel.querySelector('.pp-dev-info__users')).not.toBeNull();
      expect($panel.querySelector('.pp-dev-info__users-edit')).toBeNull();
      expect(document.activeElement).toBe($panel.querySelector('[data-edit="viewer"]'));
    });

    it('goes back to the Edit button on Cancel', async () => {
      const $panel = await openPopover();

      $panel.querySelector<HTMLButtonElement>('[data-edit="viewer"]')!.click();
      $panel.querySelector<HTMLButtonElement>('[data-cancel-edit]')!.click();

      expect(document.activeElement).toBe($panel.querySelector('[data-edit="viewer"]'));
    });
  });

  describe('editing a token user', () => {
    it('offers Edit for token users only', async () => {
      const $panel = await openPopover();

      expect($panel.querySelector('[data-user="viewer"] [data-edit]')).not.toBeNull();
      expect($panel.querySelector('[data-user="qa"] [data-edit]')).toBeNull();
    });

    it('renames the user, leaving its token alone when no new one is typed', async () => {
      const $panel = await openPopover();

      $panel.querySelector<HTMLButtonElement>('[data-edit="viewer"]')!.click();

      const $name = $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-edit-name')!;

      expect($name.value).toBe('viewer');
      $name.value = 'reader';
      fetchMock.mockResolvedValueOnce(json(200, { user: { name: 'reader', kind: 'token', origin: 'o' } }));
      $panel.querySelector<HTMLFormElement>('.pp-dev-info__users-edit')!.requestSubmit();
      await flush();

      expect(fetchMock).toHaveBeenCalledWith(
        '/@api/users/viewer',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: 'reader' }) }),
      );
    });

    // Enter twice sent a second PATCH, which a rename answered with 404 ("not found") although
    // the rename had gone through.
    it('sends one request for a form submitted twice while it runs', async () => {
      const $panel = await openPopover();

      $panel.querySelector<HTMLButtonElement>('[data-edit="viewer"]')!.click();
      $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-edit-name')!.value = 'reader';

      let answer: (response: Response) => void = () => {};

      fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));

      const $form = $panel.querySelector<HTMLFormElement>('.pp-dev-info__users-edit')!;

      $form.requestSubmit();
      $form.dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();

      const patches = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit)?.method === 'PATCH');

      expect(patches()).toHaveLength(1);
      expect($form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);

      answer(json(200, { user: { name: 'reader', kind: 'token', origin: 'o' } }));
      await flush();

      expect(patches()).toHaveLength(1);
    });

    // The lock was released when the answer's headers came, before its body was read: a second
    // Enter then sent a PATCH to the old name, answered 404.
    it('keeps the form locked until the answer has been read', async () => {
      const $panel = await openPopover();

      $panel.querySelector<HTMLButtonElement>('[data-edit="viewer"]')!.click();
      $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-edit-name')!.value = 'reader';

      let readBody: (body: unknown) => void = () => {};

      fetchMock.mockImplementationOnce(async () => ({
        ok: true,
        status: 200,
        json: () => new Promise((resolve) => (readBody = resolve)),
      }));

      const $form = $panel.querySelector<HTMLFormElement>('.pp-dev-info__users-edit')!;

      $form.requestSubmit();
      await flush();
      $form.dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();

      const patches = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit)?.method === 'PATCH');

      expect(patches()).toHaveLength(1);

      readBody({ user: { name: 'reader', kind: 'token', origin: 'o' } });
      await flush();

      expect(patches()).toHaveLength(1);
    });

    it('sends a new token when one is typed', async () => {
      const $panel = await openPopover();

      $panel.querySelector<HTMLButtonElement>('[data-edit="viewer"]')!.click();
      $panel.querySelector<HTMLInputElement>('.pp-dev-info__users-edit-token')!.value = 'new-token';
      fetchMock.mockResolvedValueOnce(json(200, { user: { name: 'viewer', kind: 'token', origin: 'o' } }));
      $panel.querySelector<HTMLFormElement>('.pp-dev-info__users-edit')!.requestSubmit();
      await flush();

      expect(fetchMock).toHaveBeenCalledWith(
        '/@api/users/viewer',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: 'viewer', token: 'new-token' }) }),
      );
    });

    it('moves the form to another user when Edit is clicked on it', async () => {
      fetchMock.mockImplementation(async () =>
        json(200, {
          ...usersResponse,
          users: [...usersResponse.users, { name: 'admin', kind: 'token', origin: 'http://admin.localhost:3000' }],
        }),
      );

      const $panel = await openPopover();

      $panel.querySelector<HTMLButtonElement>('[data-edit="viewer"]')!.click();
      $panel.querySelector<HTMLButtonElement>('[data-edit="admin"]')!.click();

      expect($panel.querySelector<HTMLElement>('.pp-dev-info__users-edit')!.dataset.user).toBe('admin');
      expect($panel.querySelector<HTMLInputElement>('.pp-dev-info__users-edit-name')!.value).toBe('admin');
    });

    it('cancels back to the row', async () => {
      const $panel = await openPopover();

      $panel.querySelector<HTMLButtonElement>('[data-edit="viewer"]')!.click();
      $panel.querySelector<HTMLButtonElement>('[data-cancel-edit]')!.click();

      expect($panel.querySelector('.pp-dev-info__users-edit')).toBeNull();
      expect($panel.querySelector('[data-edit="viewer"]')).not.toBeNull();
    });
  });

  it('removes a user', async () => {
    const $panel = await openPopover();

    $panel.querySelector<HTMLButtonElement>('[data-remove="viewer"]')!.click();
    await flush();

    expect(fetchMock).toHaveBeenCalledWith('/@api/users/viewer', expect.objectContaining({ method: 'DELETE' }));
  });

  it('removes a user once on a double click, without a false error', async () => {
    const $panel = await openPopover();
    const $remove = $panel.querySelector<HTMLButtonElement>('[data-remove="viewer"]')!;

    $remove.click();
    $remove.click();
    await flush();

    const deletes = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE');

    expect(deletes).toHaveLength(1);
    expect($panel.querySelector<HTMLElement>('.pp-dev-info__users-error')?.hidden ?? true).toBe(true);
  });

  // A click on × removed the user at once, with no way back: its saved token had to be added again.
  it('asks before removing a user, and removes it only once confirmed', async () => {
    const confirmModal = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const $panel = await openPopover({ confirmModal });
    const deletes = () =>
      fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE');

    $panel.querySelector<HTMLButtonElement>('[data-remove="viewer"]')!.click();
    await flush();

    expect(confirmModal).toHaveBeenCalledWith(expect.objectContaining({ confirmText: 'Remove viewer' }));
    expect(deletes()).toHaveLength(0);

    $panel.querySelector<HTMLButtonElement>('[data-remove="viewer"]')!.click();
    await flush();

    expect(deletes()).toHaveLength(1);
  });

  // The confirm sits outside the popover: a click on it, or Escape to close it, closed the popover too.
  it('stays open while its confirm is answered', async () => {
    const $panel = await openPopover({ confirmModal: () => new Promise<boolean>(() => {}) });
    const $overlay = document.createElement('div');

    $overlay.className = 'pp-dev-info__confirm-overlay';
    $overlay.innerHTML = '<button type="button">Cancel</button>';
    document.body.appendChild($overlay);
    $overlay.querySelector('button')!.click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    expect($panel.querySelector('.pp-dev-info__settings.pp-dev-info__users')).not.toBeNull();

    $overlay.remove();
  });

  it('explains when users are not available', async () => {
    fetchMock.mockImplementation(async () => json(200, { ...usersResponse, available: false }));

    const $panel = await openPopover();

    expect($panel.querySelector<HTMLElement>('.pp-dev-info__users-add')!.hidden).toBe(true);
    expect($panel.querySelector('.pp-dev-info__users-unavailable')!.textContent).toContain('API token');
  });

  // PP-4840: a named environment never falls back to mi.token / MI_ACCESS_TOKEN.
  it("names the environment next to you, and its own token's settings", async () => {
    fetchMock.mockImplementation(async () =>
      json(200, {
        ...usersResponse,
        available: false,
        original: { kind: 'session', state: 'none' },
        environment: 'staging-eu',
      }),
    );

    const $panel = await openPopover();

    expect($panel.querySelector('.pp-dev-info__users-meta')!.textContent).toBe(
      'original user on staging-eu · not logged in to MI on localhost',
    );
    expect($panel.querySelector('.pp-dev-info__users-unavailable')!.textContent).toBe(
      'Adding users needs you logged in to MI on localhost, or your own API token (envs.staging-eu.token or MI_ACCESS_TOKEN_STAGING_EU).',
    );
  });
});

describe('getOriginalMeta (PP-4602)', () => {
  it('says the dev panel works as you with a token', () => {
    expect(getOriginalMeta({ kind: 'token' })).toBe('original user · the dev panel always works as you');
    // A dev server older than the panel sends no original.
    expect(getOriginalMeta(undefined)).toBe('original user · the dev panel always works as you');
  });

  it('names your login on localhost while it lasts', () => {
    expect(getOriginalMeta({ kind: 'session', state: 'active', miUser: { id: 7, username: 'dev' } })).toBe(
      'original user (dev), logged in on localhost · the dev panel always works as you',
    );
  });

  it('asks to log in again on localhost once the session ended', () => {
    expect(getOriginalMeta({ kind: 'session', state: 'expired', miUser: { id: 7, username: 'dev' } })).toBe(
      'original user (dev) · your MI session ended: log in again on localhost',
    );
  });

  it('says nobody is logged in on localhost yet', () => {
    expect(getOriginalMeta({ kind: 'session', state: 'none' })).toBe(
      'original user · not logged in to MI on localhost',
    );
  });

  it('names the MI environment the dev server works with (PP-4840)', () => {
    expect(getOriginalMeta({ kind: 'token' }, 'staging')).toBe(
      'original user on staging · the dev panel always works as you',
    );
    expect(getOriginalMeta({ kind: 'session', state: 'active', miUser: { id: 7, username: 'dev' } }, 'staging')).toBe(
      'original user (dev) on staging, logged in on localhost · the dev panel always works as you',
    );
    expect(getOriginalMeta({ kind: 'session', state: 'expired', miUser: { id: 7, username: 'dev' } }, 'staging')).toBe(
      'original user (dev) on staging · your MI session ended: log in again on localhost',
    );
  });
});
