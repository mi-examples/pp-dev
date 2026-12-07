/**
 * The dev panel's "Users" popover (PP-4597): the user of this tab, the saved users (open as, log
 * in, make default, remove) and adding a user by API token or by username + password. Each user
 * works on its own host, `<name>.localhost:<port>`; see src/lib/user-registry.ts.
 */

import { MAX_USER_NAME_LENGTH, USER_HOST_SUFFIX, USER_NAME_PATTERN, getUserNameError } from '../shared/user-names.js';
import { describeTokenSettings } from '../shared/mi-environments.js';
import type { ConfirmModalOptions } from './sync-button.js';
import { initPopoverButton, popoverOpened, removePopover } from './popover-focus.js';

interface PublicUser {
  name: string;
  kind: 'token' | 'session';
  state?: 'pending' | 'active' | 'expired';
  miUser?: { id: number; username: string };
  origin: string;
  loginUrl?: string;
}

/** Who the dev panel works as: your API token, or your login on localhost (src/lib/original-session.ts). */
type OriginalUser =
  | { kind: 'token' }
  | { kind: 'session'; state: 'none' | 'active' | 'expired'; miUser?: { id: number; username: string } };

interface UsersResponse {
  available: boolean;
  /** Missing from a dev server older than the panel. */
  original?: OriginalUser;
  /** The named MI environment the dev server works with (PP-4840); missing for the top-level one. */
  environment?: string;
  users: PublicUser[];
  defaultUser: string | null;
}

const USERS_API = '/@api/users';
const REFRESH_INTERVAL = 3000;

/** How long a default pick waits for the next one: arrow keys move through the radios one change at a time. */
export const DEFAULT_SWITCH_DELAY = 400;

// The server's name rules (src/shared/user-names.ts), not a copy of them.
const USER_HOST_REGEXP = new RegExp(`^(${USER_NAME_PATTERN})${USER_HOST_SUFFIX.replace('.', '\\.')}$`);

/** Marks the user this tab works as, apart from the radio, which picks localhost's user. */
const THIS_TAB_BADGE = '<span class="pp-dev-info__users-badge">this tab</span>';

const STATE_LABELS: Record<NonNullable<PublicUser['state']>, string> = {
  pending: 'not logged in yet',
  active: 'logged in',
  expired: 'session expired',
};

/**
 * The line under "You": who the dev panel works as, on which named MI environment, and whether your
 * login on localhost lasts.
 */
export function getOriginalMeta(original: OriginalUser | undefined, environment?: string): string {
  const on = environment ? ` on ${environment}` : '';

  if (original?.kind !== 'session') {
    return `original user${on} · the dev panel always works as you`;
  }

  const who = original.miUser?.username ? ` (${original.miUser.username})` : '';

  if (original.state === 'active') {
    return `original user${who}${on}, logged in on localhost · the dev panel always works as you`;
  }

  return original.state === 'expired'
    ? `original user${who}${on} · your MI session ended: log in again on localhost`
    : `original user${on} · not logged in to MI on localhost`;
}

/** The saved user this tab belongs to, from its host; `undefined` on the main host. */
export function getTabUserName(hostname = window.location.hostname): string | undefined {
  return USER_HOST_REGEXP.exec(hostname)?.[1];
}

/** Users need `*.localhost` hosts, which only exist when the dev server is opened on localhost. */
function isOnLocalhost(hostname = window.location.hostname): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost');
}

function mainOrigin(): string {
  const { protocol, port } = window.location;

  return `${protocol}//localhost${port ? `:${port}` : ''}`;
}

/** The current page on another origin, so "open as" keeps the page you are on. */
function samePageOn(origin: string): string {
  const { pathname, search, hash } = window.location;

  return `${origin}${pathname}${search}${hash}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

function describeUser(user: PublicUser): string {
  const who = user.miUser?.username || (user.miUser ? `MI user ${user.miUser.id}` : '');
  const how =
    user.kind === 'token'
      ? user.state === 'expired'
        ? 'API token turned down by MI'
        : 'API token'
      : STATE_LABELS[user.state ?? 'pending'];

  return [who, how].filter(Boolean).join(' · ');
}

async function readError(response: Response): Promise<string> {
  try {
    const body = await response.json();

    return body?.error || `Request failed (${response.status})`;
  } catch {
    return `Request failed (${response.status})`;
  }
}

export interface UsersPanelHooks {
  onOpenChange?: (open: boolean) => void;
  /** Reloads the page once localhost works as another user; `window.location.reload` by default. */
  reload?: () => void;
  /** Asks before a user is removed; without it a user is removed at once. */
  confirmModal?: (opts: ConfirmModalOptions) => Promise<boolean>;
}

export function initUsersPanel($panel: HTMLElement, hooks?: UsersPanelHooks): void {
  const $btn = $panel.querySelector<HTMLButtonElement>('.pp-dev-info__users-btn');

  if (!$btn) {
    return;
  }

  initPopoverButton($btn);

  const tabUser = getTabUserName();

  // On a saved user's host the button stands out (the name is in its tooltip and the popover, so a
  // long name doesn't widen the panel), so the tab is never mistaken for your own.
  if (tabUser) {
    $panel.classList.add('pp-dev-info--user-tab');
    $btn.title = `This tab works as ${tabUser}. Users…`;
    $btn.setAttribute('aria-label', `Users (this tab works as ${tabUser})`);
  }

  const btnTitle = $btn.title;
  const btnLabel = $btn.getAttribute('aria-label');
  let $popover: HTMLDivElement | null = null;
  let refreshTimer: number | undefined;
  let defaultTimer: number | undefined;
  // The default-user picks, in order: a PUT waits for the one before it, and only the latest pick's
  // answer reloads (a slow PUT's answer reloaded the page under a later pick, whose PUT never went).
  let defaultPick = 0;
  // The last pick whose PUT has been answered: a pick after it is still on its way.
  let settledPick = 0;
  let defaultPuts: Promise<unknown> = Promise.resolve();
  // Who the main host's page was rendered as: its default user when the panel loaded. A default
  // changed in another tab left the page rendered as the old one, its new requests going as the new.
  let renderedAs: string | null | undefined;
  let addKind: PublicUser['kind'] = 'token';
  let data: UsersResponse | null = null;
  // What the list shows now, so a refresh with the same data leaves it (and the focus) alone.
  let renderedData = '';
  // Only the latest refresh paints: two quick default switches sent two, and the first one's
  // answer, arriving last, drew the state before the second.
  let refreshSeq = 0;
  // The token user being edited, whose row shows the edit form instead.
  let editing: string | null = null;

  // A confirm the popover asked (removing a user) sits outside it: answering it keeps the popover.
  const inConfirm = (target: EventTarget | null) =>
    target instanceof Element && Boolean(target.closest('.pp-dev-info__confirm-overlay'));

  const onDocClick = (ev: MouseEvent) => {
    const target = ev.target as Node;

    if ($popover && !$popover.contains(target) && !$btn.contains(target) && !inConfirm(target)) {
      close();
    }
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    // Escape in an open confirm closes only the confirm.
    if (ev.key !== 'Escape' || document.querySelector('.pp-dev-info__confirm-overlay')) {
      return;
    }

    // Escape in the edit form closes only the form.
    const $cancelEdit = ev.target instanceof Element ? ev.target.closest('.pp-dev-info__users-edit') : null;

    if ($cancelEdit && $popover?.contains($cancelEdit)) {
      ev.preventDefault();
      $cancelEdit.querySelector<HTMLButtonElement>('[data-cancel-edit]')?.click();

      return;
    }

    close();
  };

  const close = () => {
    if (!$popover) {
      return;
    }

    editing = null;
    window.clearInterval(refreshTimer);
    removePopover($btn, $popover);
    $popover = null;
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
    hooks?.onOpenChange?.(false);
  };

  const setError = (message: string) => {
    const $error = $popover?.querySelector<HTMLElement>('.pp-dev-info__users-error');

    if ($error) {
      $error.textContent = message;
      $error.hidden = !message;
    }
  };

  const request = async (method: string, path: string, body?: unknown): Promise<Response | null> => {
    try {
      const response = await fetch(path, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

      if (!response.ok) {
        setError(await readError(response));

        return null;
      }

      setError('');

      return response;
    } catch {
      setError('pp-dev is not reachable');

      return null;
    }
  };

  /**
   * Who this tab works as: on a user's host that user, on localhost the default user, and on an IP
   * address or a custom domain you (`undefined`). Before the users are loaded, a user's host only.
   */
  const getCurrentUser = (): string | undefined =>
    tabUser ?? (window.location.hostname === 'localhost' ? data?.defaultUser : null) ?? undefined;

  /** The main host (localhost), which works as the default user. */
  const isMainHost = () => !tabUser && window.location.hostname === 'localhost';
  const reloadPage = () => (hooks?.reload ?? (() => window.location.reload()))();

  // localhost working as a saved user stands out as a user's host does, so it is never taken for you.
  const markTab = () => {
    if (!isMainHost()) {
      return;
    }

    const user = getCurrentUser();

    $panel.classList.toggle('pp-dev-info--user-tab', Boolean(user));
    $btn.title = user ? `This tab works as ${user}. Users…` : btnTitle;

    if (user) {
      $btn.setAttribute('aria-label', `Users (this tab works as ${user})`);
    } else if (btnLabel === null) {
      $btn.removeAttribute('aria-label');
    } else {
      $btn.setAttribute('aria-label', btnLabel);
    }
  };

  const renderList = () => {
    const $list = $popover?.querySelector<HTMLElement>('.pp-dev-info__users-list');

    if (!$popover || !$list || !data) {
      return;
    }

    // The user being edited is gone (removed, logged out): nothing to edit any more.
    if (editing && !data.users.some((user) => user.name === editing && user.kind === 'token')) {
      editing = null;
    } else if (editing && $list.querySelector<HTMLElement>('.pp-dev-info__users-edit')?.dataset.user === editing) {
      // A refresh must not wipe what is being typed into the edit form. (Edit on another user
      // redraws it for that one.)
      return;
    }

    const snapshot = JSON.stringify(data);

    if (snapshot === renderedData) {
      return;
    }

    renderedData = snapshot;

    // The control that has the keyboard focus, to focus its counterpart in the new list.
    const focusKey =
      document.activeElement instanceof HTMLElement && $list.contains(document.activeElement)
        ? document.activeElement.dataset.focusKey
        : undefined;

    const defaultUser = data.defaultUser;
    const currentUser = getCurrentUser();
    const $tab = $popover.querySelector<HTMLElement>('.pp-dev-info__users-tab strong');

    if ($tab) {
      $tab.textContent = currentUser ?? 'you';
    }

    const rows = [
      `<div class="pp-dev-info__users-row${currentUser ? '' : ' is-current'}">
        <input type="radio" name="pp-dev-default-user" class="pp-dev-info__users-default" value="" data-focus-key=":default"
          title="Make the main host (localhost) work as you" ${defaultUser ? '' : 'checked'} />
        <div class="pp-dev-info__users-who">
          <span class="pp-dev-info__users-name">You${currentUser ? '' : THIS_TAB_BADGE}</span>
          <span class="pp-dev-info__users-meta">${escapeHtml(getOriginalMeta(data.original, data.environment))}</span>
        </div>
        ${
          // The main host works as you only while no other user is the default; then that user's
          // row is the one to open.
          tabUser && !defaultUser
            ? `<button type="button" class="pp-dev-info__users-action" data-open="${escapeHtml(mainOrigin())}" data-focus-key=":open" title="Open this page on the main host">Open</button>`
            : ''
        }
      </div>`,
      ...data.users.map((user) => {
        const canBeDefault = user.kind === 'token' ? user.state !== 'expired' : user.state === 'active';
        const needsLogin = user.kind === 'session' && user.state !== 'active';
        const needsAttention = needsLogin || user.state === 'expired';
        const name = escapeHtml(user.name);

        if (user.kind === 'token' && user.name === editing) {
          return `<form class="pp-dev-info__users-row pp-dev-info__users-edit" data-user="${name}">
            <input class="pp-dev-info__users-input pp-dev-info__users-edit-name" value="${name}" maxlength="${MAX_USER_NAME_LENGTH}" pattern="${USER_NAME_PATTERN}"
              autocomplete="off" spellcheck="false" aria-label="Name" data-focus-key="${name}:edit-name"
              title="Lowercase latin letters, digits and -, starting with a letter. The user opens on <name>.localhost." />
            <input class="pp-dev-info__users-input pp-dev-info__users-edit-token" type="password" autocomplete="off"
              placeholder="New API token (empty keeps the current one)" aria-label="New API token" data-focus-key="${name}:edit-token" />
            <div class="pp-dev-info__users-edit-actions">
              <button type="submit" class="pp-dev-info__users-action pp-dev-info__users-action--accent" data-focus-key="${name}:save">Save</button>
              <button type="button" class="pp-dev-info__users-action" data-cancel-edit data-focus-key="${name}:cancel">Cancel</button>
            </div>
          </form>`;
        }

        let defaultTitle = `Make the main host (localhost) work as ${name}`;

        if (!canBeDefault) {
          defaultTitle =
            user.kind === 'token' ? `MI turned down the API token of ${name}` : `${name} has to log in first`;
        }

        return `<div class="pp-dev-info__users-row${user.name === currentUser ? ' is-current' : ''}${
          needsAttention ? ' needs-login' : ''
        }" data-user="${name}">
          <input type="radio" name="pp-dev-default-user" class="pp-dev-info__users-default" value="${name}" data-focus-key="${name}:default"
            title="${defaultTitle}"
            ${user.name === defaultUser ? 'checked' : ''} ${canBeDefault ? '' : 'disabled'} />
          <div class="pp-dev-info__users-who">
            <span class="pp-dev-info__users-name">${name}${user.name === currentUser ? THIS_TAB_BADGE : ''}</span>
            <span class="pp-dev-info__users-meta">${escapeHtml(describeUser(user))}</span>
          </div>
          ${
            needsLogin && user.loginUrl
              ? `<button type="button" class="pp-dev-info__users-action pp-dev-info__users-action--accent" data-open="${escapeHtml(user.loginUrl)}" data-raw="true" data-focus-key="${name}:login">Log in</button>`
              : ''
          }
          ${
            user.kind === 'token'
              ? `<button type="button" class="pp-dev-info__users-action" data-edit="${name}" data-focus-key="${name}:edit" title="Rename ${name} or replace its API token">Edit</button>`
              : ''
          }
          <button type="button" class="pp-dev-info__users-action" data-open="${escapeHtml(user.origin)}" data-focus-key="${name}:open" title="Open this page as ${name}">Open</button>
          <button type="button" class="pp-dev-info__users-remove" data-remove="${name}" data-focus-key="${name}:remove" title="Remove ${name}" aria-label="Remove ${name}">×</button>
        </div>`;
      }),
    ];

    $list.innerHTML = rows.join('');

    if (focusKey !== undefined) {
      // The same control of the same user, or the list's first control if it is gone.
      const $same = [...$list.querySelectorAll<HTMLElement>('[data-focus-key]')].find(
        ($el) => $el.dataset.focusKey === focusKey,
      );

      ($same ?? $list.querySelector<HTMLElement>('[data-focus-key]'))?.focus();
    }

    $list.querySelectorAll<HTMLButtonElement>('[data-open]').forEach(($open) => {
      $open.addEventListener('click', (ev) => {
        ev.preventDefault();

        const target = $open.dataset.open;

        if (!target) {
          return;
        }

        window.open($open.dataset.raw ? target : samePageOn(target), '_blank');
      });
    });

    const startEditing = (name: string | null) => {
      editing = name;
      renderedData = '';
      renderList();
      $list.querySelector<HTMLInputElement>('.pp-dev-info__users-edit-name')?.focus();
    };

    $list.querySelectorAll<HTMLButtonElement>('[data-edit]').forEach(($edit) => {
      $edit.addEventListener('click', (ev) => {
        ev.preventDefault();
        startEditing($edit.dataset.edit ?? null);
      });
    });

    $list.querySelector<HTMLButtonElement>('[data-cancel-edit]')?.addEventListener('click', (ev) => {
      const name = editing;

      ev.preventDefault();
      setError('');
      startEditing(null);
      // Back to the Edit button the form came from.
      [...$list.querySelectorAll<HTMLElement>('[data-focus-key]')]
        .find(($el) => $el.dataset.focusKey === `${name}:edit`)
        ?.focus();
    });

    $list.querySelector<HTMLFormElement>('.pp-dev-info__users-edit')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();

      const name = editing;
      const $form = ev.currentTarget as HTMLFormElement;
      const $save = $form.querySelector<HTMLButtonElement>('button[type="submit"]');

      // One request at a time, as the Add form does: Enter twice sent a second PATCH, which a
      // rename answered with 404, shown as "not found" although the rename had gone through.
      if (!name || $form.dataset.submitting === 'true') {
        return;
      }

      const newName = $form.querySelector<HTMLInputElement>('.pp-dev-info__users-edit-name')?.value.trim() ?? '';
      const token = $form.querySelector<HTMLInputElement>('.pp-dev-info__users-edit-token')?.value.trim() ?? '';

      $form.dataset.submitting = 'true';

      if ($save) {
        $save.disabled = true;
      }

      // Held until the answer is read and the list refreshed: released when the headers came, a
      // second Enter while a rename's body was on its way sent a PATCH to the old name (404).
      try {
        const response = await request('PATCH', `${USERS_API}/${encodeURIComponent(name)}`, {
          name: newName,
          ...(token ? { token } : {}),
        });

        if (!response) {
          return;
        }

        const { user } = (await response.json()) as { user: PublicUser };

        // This tab's own user got a new host: go on there (the old one would only send it on).
        if (tabUser === name && user.name !== name) {
          window.location.href = samePageOn(user.origin);

          return;
        }

        editing = null;
        renderedData = '';
        await refresh();
      } finally {
        delete $form.dataset.submitting;

        if ($save) {
          $save.disabled = false;
        }
      }
    });

    $list.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach(($remove) => {
      $remove.addEventListener('click', async (ev) => {
        ev.preventDefault();

        const name = $remove.dataset.remove;

        // One request at a time: a double click sent a second DELETE, whose 404 showed "There is
        // no user named …" for a user just removed.
        if (!name || $remove.disabled) {
          return;
        }

        // Asked before × is disabled: a disabled button loses the focus at once, and the confirm
        // keeps what has the focus as it opens, to give the focus back.
        const asked = hooks?.confirmModal
          ? hooks.confirmModal({
              title: 'Remove user',
              content: `Remove ${name}? Its tabs (${name}${USER_HOST_SUFFIX}) stop working as it.`,
              confirmText: `Remove ${name}`,
              cancelText: 'Cancel',
            })
          : Promise.resolve(true);

        $remove.disabled = true;

        try {
          const confirmed = await asked;

          if (confirmed && (await request('DELETE', `${USERS_API}/${encodeURIComponent(name)}`))) {
            // localhost worked as the user removed, and works as you now.
            if (isMainHost() && data?.defaultUser === name) {
              reloadPage();

              return;
            }

            await refresh();
          }
        } finally {
          $remove.disabled = false;
        }
      });
    });

    $list.querySelectorAll<HTMLInputElement>('.pp-dev-info__users-default').forEach(($radio) => {
      $radio.addEventListener('change', () => {
        const name = $radio.value || null;

        const pick = ++defaultPick;

        // The last of quick picks only (arrow keys): each sent its PUT, and each would reload.
        window.clearTimeout(defaultTimer);
        defaultTimer = window.setTimeout(() => {
          defaultPuts = defaultPuts.then(async () => {
            const response = await request('PUT', `${USERS_API}/default`, { name });

            // Picked again while this PUT ran: the later pick's PUT, sent after this one, decides.
            if (pick !== defaultPick) {
              return;
            }

            settledPick = pick;

            // The page was rendered as the user before, and only its new requests went as the new one.
            if (response && isMainHost()) {
              reloadPage();

              return;
            }

            // Redrawn even if refused: the radio the click checked must go back.
            renderedData = '';
            await refresh();
          });
        }, DEFAULT_SWITCH_DELAY);
      });
    });
  };

  const renderAvailability = () => {
    if (!$popover || !data) {
      return;
    }

    const $form = $popover.querySelector<HTMLElement>('.pp-dev-info__users-add');
    const $unavailable = $popover.querySelector<HTMLElement>('.pp-dev-info__users-unavailable');
    let reason = '';

    if (!isOnLocalhost()) {
      reason = 'Users open on <name>.localhost hosts: open the dev server on localhost to use them.';
    } else if (!data.available) {
      reason =
        data.original?.kind === 'session' && data.original.state === 'expired'
          ? 'Your MI session on localhost ended: log in again on localhost to add users.'
          : `Adding users needs you logged in to MI on localhost, or your own API token (${describeTokenSettings(data.environment)}).`;
    }

    if ($form) {
      $form.hidden = Boolean(reason);
    }

    if ($unavailable) {
      $unavailable.textContent = reason;
      $unavailable.hidden = !reason;
    }
  };

  const refresh = async () => {
    const seq = ++refreshSeq;

    try {
      const response = await fetch(USERS_API);

      if (!response.ok) {
        return;
      }

      const loaded = (await response.json()) as UsersResponse;

      if (seq !== refreshSeq) {
        return;
      }

      data = loaded;

      // The default changed in another tab (a user's tab included): the main host's page goes on
      // as the new one, as it does when it changes the default itself.
      if (isMainHost()) {
        const defaultUser = loaded.defaultUser ?? null;

        if (renderedAs === undefined) {
          renderedAs = defaultUser;
        } else if (defaultUser !== renderedAs && settledPick === defaultPick) {
          // Not while a pick of this tab is on its way: an earlier pick's PUT, already applied, showed
          // here, and the reload lost the later pick. The latest pick's answer reloads.
          reloadPage();

          return;
        }
      }

      markTab();
      renderList();
      renderAvailability();
    } catch {
      // The next refresh tries again.
    }
  };

  const renderKind = () => {
    if (!$popover) {
      return;
    }

    $popover.querySelectorAll<HTMLButtonElement>('.pp-dev-info__users-kind').forEach(($kind) => {
      const active = $kind.dataset.kind === addKind;

      $kind.classList.toggle('active', active);
      $kind.setAttribute('aria-pressed', String(active));
    });

    const $token = $popover.querySelector<HTMLInputElement>('.pp-dev-info__users-token');
    const $submit = $popover.querySelector<HTMLButtonElement>('.pp-dev-info__users-submit');
    const $kindHint = $popover.querySelector<HTMLElement>('.pp-dev-info__users-kind-hint');

    if ($token) {
      $token.hidden = addKind !== 'token';
    }

    if ($submit) {
      $submit.textContent = addKind === 'token' ? 'Add user' : 'Add and log in…';
    }

    if ($kindHint) {
      $kindHint.textContent =
        addKind === 'token'
          ? 'Checked with MI before the user is added. SSO users can only be added this way.'
          : "Opens MI's login page on the user's own host. pp-dev never sees the password.";
    }
  };

  const submit = async () => {
    if (!$popover) {
      return;
    }

    const $name = $popover.querySelector<HTMLInputElement>('.pp-dev-info__users-name-input');
    const $token = $popover.querySelector<HTMLInputElement>('.pp-dev-info__users-token');
    const $submit = $popover.querySelector<HTMLButtonElement>('.pp-dev-info__users-submit');

    if (!$name || !$token || !$submit) {
      return;
    }

    const name = $name.value.trim();
    const nameError = getUserNameError(name);

    if (nameError) {
      setError(nameError);

      return;
    }

    const body = addKind === 'token' ? { name, token: $token.value } : { name, kind: 'session' };
    // A session user logs in on a tab of its own. Opened here, while the click still counts as the
    // user's: opened after the request, Safari and Chrome blocked it as a popup.
    const loginTab = addKind === 'session' ? window.open('', '_blank') : null;

    $submit.disabled = true;

    const response = await request('POST', USERS_API, body);

    $submit.disabled = false;

    if (!response) {
      loginTab?.close();

      return;
    }

    const { user } = (await response.json()) as { user: PublicUser };

    $name.value = '';
    $token.value = '';

    if (user.kind === 'session' && user.loginUrl && loginTab) {
      loginTab.location.href = user.loginUrl;
    } else {
      loginTab?.close();
    }

    await refresh();
  };

  const open = () => {
    renderedData = '';
    $popover = document.createElement('div');
    $popover.classList.add('pp-dev-info__settings', 'pp-dev-info__users');
    $popover.innerHTML = `
      <div class="pp-dev-info__settings-title">Users</div>
      <div class="pp-dev-info__users-tab">
        This tab works as <strong>${escapeHtml(getCurrentUser() ?? 'you')}</strong>.
      </div>
      <div class="pp-dev-info__users-list-head" aria-hidden="true">localhost</div>
      <div class="pp-dev-info__users-list" role="radiogroup" aria-label="Who localhost works as">
        <span class="pp-dev-info__users-meta">Loading users…</span>
      </div>
      <div class="pp-dev-info__settings-hint">The radio picks who localhost works as; each user's own host always works as that user.</div>
      <div class="pp-dev-info__users-unavailable" hidden></div>
      <form class="pp-dev-info__settings-group pp-dev-info__users-add" hidden>
        <span class="pp-dev-info__settings-label">Add user</span>
        <div class="pp-dev-info__theme-grid" role="group" aria-label="How the user logs in">
          <button type="button" class="pp-dev-info__theme-btn pp-dev-info__users-kind" data-kind="token">API token</button>
          <button type="button" class="pp-dev-info__theme-btn pp-dev-info__users-kind" data-kind="session">Username + password</button>
        </div>
        <input class="pp-dev-info__users-input pp-dev-info__users-name-input" placeholder="Name, e.g. viewer" maxlength="${MAX_USER_NAME_LENGTH}"
          autocomplete="off" spellcheck="false" pattern="${USER_NAME_PATTERN}"
          title="Lowercase latin letters, digits and -, starting with a letter. The user opens on <name>.localhost." />
        <input class="pp-dev-info__users-input pp-dev-info__users-token" type="password" placeholder="API token" autocomplete="off" />
        <button type="submit" class="pp-dev-info__vars-btn pp-dev-info__users-submit">Add user</button>
        <div class="pp-dev-info__settings-hint pp-dev-info__users-kind-hint"></div>
      </form>
      <div class="pp-dev-info__users-error" role="alert" hidden></div>
      <div class="pp-dev-info__settings-hint">Each user opens on <code>&lt;name&gt;.localhost</code> and stays with the MI instance it was added for.</div>
    `;

    $popover.querySelectorAll<HTMLButtonElement>('.pp-dev-info__users-kind').forEach(($kind) => {
      $kind.addEventListener('click', (ev) => {
        ev.preventDefault();
        addKind = $kind.dataset.kind as PublicUser['kind'];
        renderKind();
      });
    });

    $popover.querySelector<HTMLFormElement>('.pp-dev-info__users-add')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      submit();
    });

    renderKind();
    $panel.appendChild($popover);
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    hooks?.onOpenChange?.(true);

    // Shown right away from what was loaded with the panel, then brought up to date.
    renderList();
    renderAvailability();
    popoverOpened($btn, $popover, 'Users');
    refresh();
    // Picks up logins and expired sessions while the popover is open.
    refreshTimer = window.setInterval(refresh, REFRESH_INTERVAL);
  };

  // Loaded with the panel, so the popover opens with its list.
  refresh();

  // Back to the main host's tab: the default may have changed in another tab meanwhile.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isMainHost()) {
      void refresh();
    }
  });

  $btn.addEventListener('click', (ev) => {
    ev.preventDefault();

    if ($popover) {
      close();
    } else {
      open();
    }
  });
}
