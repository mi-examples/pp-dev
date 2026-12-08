// The Request Inspector page (`/@pp-dev/inspector`): lists what went through the dev server and
// shows a request's headers and bodies. main.ts starts it on request-inspector.html.
import { getStoredTheme, setTheme, applyTheme, type ThemeChoice } from '../theme.js';
import { decodeBase64, decodeTextBody, fileExt, formatBytes } from './format.js';
import {
  renderDetailInfoHtml,
  renderDetailSectionsHtml,
  renderDetailUrlHtml,
  renderListHtml,
  type RequestEntry,
  type RequestSummary,
  type Side,
} from './render.js';

/** Value of the user filter for requests sent as the original user (a saved user's name can't start with "@"). */
const ORIGINAL_USER = '@original';
const DEFAULT_CAPTURE_LIMIT = 10 * 1024 * 1024;

interface ListResponse {
  requests?: RequestSummary[];
  total: number;
  memoryUsage: number;
  maxMemory: number;
}

export interface InspectorOptions {
  /** How often the list is fetched again. */
  pollIntervalMs?: number;
}

/** Starts the page on the current document; returns a function that stops it (polling and listeners). */
export function startInspector({ pollIntervalMs = 2000 }: InspectorOptions = {}): () => void {
  const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

  const captureLimit = Number(document.body.dataset.captureLimit) || DEFAULT_CAPTURE_LIMIT;
  const listEl = byId<HTMLDivElement>('req-list');
  const detailEmpty = byId<HTMLDivElement>('detail-empty');
  const detailPanel = byId<HTMLDivElement>('detail-panel');
  const detailInfo = byId<HTMLDivElement>('detail-info');
  const detailUrl = byId<HTMLDivElement>('detail-url');
  const detailScroll = byId<HTMLDivElement>('detail-scroll');
  const filterBar = byId<HTMLDivElement>('filter-bar');
  const searchInput = byId<HTMLInputElement>('search-input');
  const methodSelect = byId<HTMLSelectElement>('method-select');
  const statusSelect = byId<HTMLSelectElement>('status-select');
  const sourceSelect = byId<HTMLSelectElement>('source-select');
  const userSelect = byId<HTMLSelectElement>('user-select');
  const themeSwitch = byId<HTMLDivElement>('theme-switch');

  let allRequests: RequestSummary[] = [];
  let filteredRequests: RequestSummary[] = [];
  let selectedId: string | null = null;
  let currentEntry: RequestEntry | null = null;

  // ── Theme (Auto/Dark/Light) ────────────────────────────────────────────────
  // The page's <head> already set the stored theme before first paint; this keeps the buttons in
  // step. Shared with the dev panel and the Variables Editor (see ../theme.ts).
  const showTheme = (theme: ThemeChoice) => {
    applyTheme(theme);

    for (const button of Array.from(themeSwitch.children) as HTMLElement[]) {
      const isActive = button.dataset.themeChoice === theme;

      button.classList.toggle('active', isActive);
      button.setAttribute('aria-pressed', String(isActive));
    }
  };

  // ── List ───────────────────────────────────────────────────────────────────
  const updateStats = (data: Pick<ListResponse, 'total' | 'memoryUsage' | 'maxMemory'>) => {
    const pct = data.maxMemory > 0 ? Math.min(100, (data.memoryUsage / data.maxMemory) * 100) : 0;

    byId('req-count').textContent = data.total + ' request' + (data.total !== 1 ? 's' : '');
    byId('mem-fill').style.width = pct + '%';
    byId('mem-text').textContent = formatBytes(data.memoryUsage) + ' / ' + formatBytes(data.maxMemory);
  };

  // The user filter only shows up once a request was sent as a saved user.
  // The users the filter offers: those of the latest requests listed unfiltered, and those a URL or
  // method search found among older ones, until the next unfiltered list.
  let userNames: string[] = [];

  /** `keep`: a filtered list, which adds the users it found and drops none (not the one picked either). */
  const updateUserOptions = (keep: boolean) => {
    const found = allRequests.map((r) => r.user).filter((u): u is string => Boolean(u));
    const names = Array.from(new Set([...(keep ? userNames : []), ...found])).sort();
    const current = userSelect.value;

    userNames = names;

    userSelect.style.display = names.length ? '' : 'none';
    userSelect.replaceChildren(
      new Option('All users', ''),
      new Option('Original', ORIGINAL_USER),
      ...names.map((name) => new Option(name, name)),
    );
    userSelect.value = current === ORIGINAL_USER || names.includes(current) ? current : '';
  };

  // What the list shows: a poll that brings nothing new leaves it, and the row with the focus, alone.
  let renderedList = '';

  const renderList = () => {
    const html = renderListHtml(filteredRequests, selectedId);

    if (html === renderedList) {
      return;
    }

    renderedList = html;

    const atBottom = listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 16;

    // The row with the keyboard focus keeps it through a redraw (the list is polled).
    const focusedId =
      document.activeElement instanceof HTMLElement && listEl.contains(document.activeElement)
        ? document.activeElement.dataset.id
        : undefined;

    listEl.innerHTML = html;

    if (focusedId !== undefined) {
      Array.from(listEl.querySelectorAll<HTMLElement>('.req-item'))
        .find((el) => el.dataset.id === focusedId)
        ?.focus({ preventScroll: true });
    }

    if (atBottom && filteredRequests.length) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  };

  const applyFilter = () => {
    const search = searchInput.value.toLowerCase();
    const method = methodSelect.value;
    const status = statusSelect.value;
    const source = sourceSelect.value;
    const user = userSelect.value;

    filteredRequests = allRequests.filter(
      (r) =>
        !(user && (r.user || ORIGINAL_USER) !== user) &&
        !(method && r.method !== method) &&
        !(status && !String(r.statusCode || '').startsWith(status)) &&
        !(source && r.source !== source) &&
        !(search && !r.url.toLowerCase().includes(search)),
    );

    renderList();
  };

  const showDetailEmpty = () => {
    detailPanel.style.display = 'none';
    detailEmpty.style.display = 'flex';
  };

  let listSeq = 0;

  const fetchList = async () => {
    const seq = ++listSeq;
    // The server lists the latest 500 of the requests it keeps: filtered by URL and method there,
    // an older request is found too, not only among those 500.
    const params = new URLSearchParams();

    if (searchInput.value) {
      params.set('search', searchInput.value);
    }

    if (methodSelect.value) {
      params.set('method', methodSelect.value);
    }

    const query = params.toString();

    try {
      const data = (await (await fetch('/@api/requests' + (query ? '?' + query : ''))).json()) as ListResponse;

      // The filter changed meanwhile: a later request lists for it.
      if (seq !== listSeq) {
        return;
      }

      allRequests = data.requests || [];
      updateStats(data);

      // A filtered list only adds users: one of an older request it found can be picked, and a URL only
      // another user requested no longer leaves the user picked out, which cleared the pick.
      updateUserOptions(Boolean(query));

      applyFilter();

      // Not listed because filtered out, or older than the latest the server lists unfiltered (one a
      // search found): still kept, so still shown. Gone only when the list holds every request kept.
      if (selectedId && !query && data.total <= allRequests.length && !allRequests.find((r) => r.id === selectedId)) {
        selectedId = null;
        showDetailEmpty();
      }
    } catch {
      // The dev server is restarting; the next poll tries again.
    }
  };

  // ── Detail ─────────────────────────────────────────────────────────────────
  const selectRequest = async (id: string) => {
    selectedId = id;
    renderList();

    detailEmpty.style.display = 'none';
    detailPanel.style.display = 'flex';
    detailPanel.style.flexDirection = 'column';
    detailPanel.style.overflow = 'hidden';
    detailScroll.innerHTML = '<div style="padding:20px;color:var(--text3)">Loading…</div>';

    try {
      const response = await fetch('/@api/requests/' + encodeURIComponent(id));

      // Another row was clicked meanwhile: this answer, arriving last, was shown under the other
      // row's highlight, and Copy/Save acted on it.
      if (selectedId !== id) {
        return;
      }

      if (!response.ok) {
        showDetailEmpty();

        return;
      }

      const loaded = (await response.json()) as RequestEntry;

      if (selectedId !== id) {
        return;
      }

      currentEntry = loaded;
      detailInfo.innerHTML = renderDetailInfoHtml(currentEntry);
      detailUrl.innerHTML = renderDetailUrlHtml(currentEntry);
      detailScroll.innerHTML = renderDetailSectionsHtml(currentEntry, captureLimit);
    } catch {
      if (selectedId === id) {
        showDetailEmpty();
      }
    }
  };

  const toggleSection = (header: HTMLElement) => {
    const body = header.nextElementSibling;
    const toggle = header.querySelector('.toggle');

    if (body && toggle) {
      toggle.textContent = body.classList.toggle('collapsed') ? '▸' : '▾';
    }
  };

  const clearAll = async () => {
    // A dev server that is restarting answers nothing (or an error): the list stays as the server
    // has it, and the next poll shows it. Unhandled, the failure was a rejection in the console,
    // and an error answer emptied the list here while the server kept every request.
    try {
      const response = await fetch('/@api/requests', { method: 'DELETE' });

      if (!response.ok) {
        return;
      }
    } catch {
      return;
    }

    allRequests = [];
    filteredRequests = [];
    selectedId = null;

    showDetailEmpty();
    renderList();
    updateStats({ total: 0, memoryUsage: 0, maxMemory: 1024 * 1024 * 1024 });
  };

  // ── Copy / Save ────────────────────────────────────────────────────────────
  const clipboard = (text: string, button: HTMLElement) => {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        const label = button.textContent;

        button.textContent = '✓';
        button.style.color = 'var(--green)';
        setTimeout(() => {
          button.textContent = label;
          button.style.color = '';
        }, 1500);
      })
      .catch(() => {});
  };

  const copyHeaders = (type: Side, button: HTMLElement) => {
    const headers = type === 'request' ? currentEntry?.requestHeaders : currentEntry?.responseHeaders;

    if (!headers) {
      return;
    }

    const text = Object.entries(headers)
      .filter(([, v]) => v != null)
      .map(([k, v]) => k + ': ' + (Array.isArray(v) ? v.join(', ') : String(v)))
      .join('\n');

    clipboard(text, button);
  };

  const bodyOf = (type: Side) => (type === 'request' ? currentEntry?.requestBody : currentEntry?.responseBody);

  const copyBody = (type: Side, button: HTMLElement) => {
    const b64 = bodyOf(type);

    if (!b64) {
      return;
    }

    try {
      clipboard(decodeTextBody(b64), button);
    } catch {
      // Not text after all.
    }
  };

  const saveBody = (type: Side) => {
    const b64 = bodyOf(type);
    const contentType = type === 'request' ? currentEntry?.requestContentType : currentEntry?.responseContentType;

    if (!b64) {
      return;
    }

    try {
      const url = URL.createObjectURL(new Blob([decodeBase64(b64) as BlobPart]));
      const link = document.createElement('a');

      link.href = url;
      link.download = type + '-body.' + fileExt(contentType);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      // Not valid base64.
    }
  };

  // ── Events ─────────────────────────────────────────────────────────────────
  // One handler for the whole page: list items carry `data-id`, buttons `data-action` (and
  // `data-type` for request/response), the theme buttons `data-theme-choice`.
  const onClick = (event: MouseEvent) => {
    const target = event.target as HTMLElement;
    const themeButton = target.closest<HTMLElement>('[data-theme-choice]');

    if (themeButton) {
      const theme = themeButton.dataset.themeChoice as ThemeChoice;

      setTheme(theme);
      showTheme(theme);

      return;
    }

    const actionEl = target.closest<HTMLElement>('[data-action]');
    const type = actionEl?.dataset.type as Side;

    switch (actionEl?.dataset.action) {
      case 'clear':
        void clearAll();

        return;
      case 'copy-url':
        clipboard(currentEntry?.url ?? '', actionEl);

        return;
      case 'copy-headers':
        copyHeaders(type, actionEl);

        return;
      case 'copy-body':
        copyBody(type, actionEl);

        return;
      case 'save-body':
        saveBody(type);

        return;
      case 'toggle-section':
        toggleSection(actionEl);

        return;
    }

    const item = target.closest<HTMLElement>('.req-item');

    if (item?.dataset.id) {
      void selectRequest(item.dataset.id);
    }
  };

  document.addEventListener('click', onClick);

  // A row is picked with Enter or Space too.
  const onListKey = (event: KeyboardEvent) => {
    const item = event.target instanceof HTMLElement && event.target.matches('.req-item') ? event.target : null;

    if (item?.dataset.id && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      void selectRequest(item.dataset.id);
    }
  };

  listEl.addEventListener('keydown', onListKey);

  const onFilter = () => {
    applyFilter();
    void fetchList();
  };

  filterBar.addEventListener('input', onFilter);
  filterBar.addEventListener('change', onFilter);

  showTheme(getStoredTheme());
  void fetchList();

  const poll = setInterval(() => void fetchList(), pollIntervalMs);

  return () => {
    clearInterval(poll);
    document.removeEventListener('click', onClick);
    listEl.removeEventListener('keydown', onListKey);
    filterBar.removeEventListener('input', onFilter);
    filterBar.removeEventListener('change', onFilter);
  };
}
