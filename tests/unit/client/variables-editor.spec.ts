// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { VARIABLES_EDITOR_PATH } from '../../../src/lib/variables-editor.js';
import { startVariablesEditor } from '../../../src/client/variables-editor/editor.js';

/**
 * The Variables Editor page, driven the way a browser tab would: the page's markup, its script
 * started by startVariablesEditor(), `fetch` stubbed, and the user's clicks and typing dispatched
 * on the page's own controls. These ran the script cut out of the server's template literal with
 * `eval` in a JSDOM before it moved to src/client.
 */

const PAGE_HTML = fs.readFileSync(
  path.resolve(__dirname, '../../../src/client/variables-editor/variables-editor.html'),
  'utf-8',
);

/** The page at `url` (its markup and address); `start()` runs its script, `close()` stops it. */
function openEditorPage(url: string, { templateLess = false } = {}) {
  const html = PAGE_HTML.replace('{{templateLess}}', String(templateLess));

  // jsdom has no layout, so no scrollIntoView; the Values tab scrolls to the selected variable.
  Element.prototype.scrollIntoView ??= () => {};

  document.documentElement.innerHTML = /<html[^>]*>([\s\S]*)<\/html>/.exec(html)![1]!;
  history.replaceState(null, '', new URL(url).pathname + new URL(url).search);

  let stop = () => {};

  return {
    window: window as unknown as Window & typeof globalThis,
    start() {
      stop = startVariablesEditor({ templateLess });
    },
    close() {
      stop();
      vi.unstubAllGlobals();
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function find<T extends HTMLElement = HTMLElement>(selector: string): T {
  const el = document.querySelector<T>(selector);

  if (!el) {
    throw new Error(`Nothing matches ${selector}`);
  }

  return el;
}

/** A click on the control (bubbling, as a user's). */
const click = (target: string | HTMLElement) => (typeof target === 'string' ? find(target) : target).click();

/** What typing (`input`) or picking (`change`) does to a field: its new value, and the event. */
function enter(
  target: string | HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
  type: 'input' | 'change' = 'input',
) {
  const el = typeof target === 'string' ? find<HTMLInputElement>(target) : target;

  el.value = value;
  el.dispatchEvent(new Event(type, { bubbles: true }));
}

/** A drag event as the browser fires it, with the `dataTransfer` the handlers write to. */
function drag(el: Element, type: string, relatedTarget: Element | null = null) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, relatedTarget });

  Object.defineProperty(event, 'dataTransfer', {
    value: { effectAllowed: '', dropEffect: '', setData: vi.fn() },
  });
  el.dispatchEvent(event);

  return event;
}

const banner = () => document.querySelector('#content > .banner')?.textContent ?? '';

describe('Variables Editor page', () => {
  // The Schema and Values tabs were two plain buttons to screen readers, with nothing saying which
  // one was open.
  it('marks the Schema and Values tabs as tabs, the open one selected, moved between with the arrows', async () => {
    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ schema: null, live: [], combined: [] }) })),
    );

    // A failed expectation must still stop the page: its listeners would act in the next tests.
    try {
      dom.start();
      await flush();

      const $schema = find('#tab-schema');
      const $values = find('#tab-values');

      expect(find('.tabs').getAttribute('role')).toBe('tablist');
      expect([$schema.getAttribute('role'), $schema.getAttribute('aria-selected'), $schema.tabIndex]).toEqual([
        'tab',
        'false',
        -1,
      ]);
      expect([$values.getAttribute('aria-selected'), $values.tabIndex]).toEqual(['true', 0]);
      expect(find('#content').getAttribute('role')).toBe('tabpanel');
      expect(find('#content').getAttribute('aria-labelledby')).toBe('tab-values');

      $values.focus();
      $values.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe($schema);

      click($schema);
      await flush();

      expect($schema.getAttribute('aria-selected')).toBe('true');
      expect($values.getAttribute('aria-selected')).toBe('false');
      expect(find('#content').getAttribute('aria-labelledby')).toBe('tab-schema');
    } finally {
      dom.close();
    }
  });

  it('keeps the newest values response when overlapping loads resolve out of order', async () => {
    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);
    const pending: Array<(response: { ok: boolean; json: () => Promise<unknown> }) => void> = [];
    const fetch = vi.fn(
      () =>
        new Promise<{ ok: boolean; json: () => Promise<unknown> }>((resolve) => {
          pending.push(resolve);
        }),
    );

    vi.stubGlobal('fetch', fetch);

    dom.start();
    expect(fetch).toHaveBeenCalledTimes(1);

    click('[data-action="refresh"]');
    expect(fetch).toHaveBeenCalledTimes(2);

    pending[1]!({
      ok: true,
      json: async () => ({ schema: null, live: [], combined: [{ name: 'title', value: 'newer' }] }),
    });
    await flush();

    pending[0]!({
      ok: true,
      json: async () => ({ schema: null, live: [], combined: [{ name: 'title', value: 'older' }] }),
    });
    await flush();

    const valueInput = dom.window.document.querySelector<HTMLInputElement>('#content .ve-values-detail input');

    expect(valueInput?.value).toBe('newer');

    dom.close();
  });

  it('shows an error banner instead of hanging when the initial values fetch rejects', async () => {
    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);
    const fetch = vi.fn().mockRejectedValue(new Error('network down'));

    vi.stubGlobal('fetch', fetch);

    dom.start();
    await flush();

    expect(dom.window.document.querySelector('#content > .banner')?.textContent).toContain(
      'Failed to load values: network down',
    );

    dom.close();
  });

  it('offers to update the local pages while they show other values than MI', async () => {
    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          schema: null,
          live: [
            { name: 'Region', value: 'EMEA' },
            { name: 'Limit', value: '50' },
          ],
          combined: [
            { name: 'Region', value: 'EMEA' },
            { name: 'Limit', value: '50' },
          ],
          local: [
            { name: 'Region', value: 'US' },
            { name: 'Limit', value: '50' },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          local: [
            { name: 'Region', value: 'EMEA' },
            { name: 'Limit', value: '50' },
          ],
        }),
      });

    vi.stubGlobal('fetch', fetch);

    dom.start();
    await flush();

    const button = dom.window.document.getElementById('local-update-btn') as HTMLButtonElement;

    expect(button.hidden).toBe(false);
    expect(button.textContent).toBe('Update local pages · 1');
    expect(button.title).toContain('Region: US → EMEA');
    expect(button.title).not.toContain('Limit');

    click(button);
    await flush();

    expect(fetch).toHaveBeenLastCalledWith('/@api/variables/values/local', { method: 'POST' });
    expect(button.hidden).toBe(true);
    expect(dom.window.document.querySelector('#content > .banner')?.textContent).toContain('Local pages updated');

    dom.close();
  });

  async function openValuesTab(responses: unknown[], mode = '') {
    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values${mode}`);
    const fetch = vi.fn();

    for (const body of responses) {
      fetch.mockResolvedValueOnce({ ok: true, json: async () => body });
    }

    vi.stubGlobal('fetch', fetch);

    dom.start();
    await flush();

    const button = dom.window.document.getElementById('local-update-btn') as HTMLButtonElement;
    const update = async () => {
      click(button);
      await flush();
    };

    return { dom, fetch, button, update };
  }

  it("renders a variable's description as markdown", async () => {
    const { dom } = await openValuesTab([
      {
        schema: { tags: [{ name: 'Region', description: '**Pick** one of `EMEA`, <u>US</u>' }] },
        live: [{ name: 'Region', value: 'EMEA' }],
        combined: [{ name: 'Region', value: 'EMEA' }],
        local: [{ name: 'Region', value: 'EMEA' }],
      },
    ]);
    const hint = dom.window.document.querySelector('#content .ve-md');

    expect(hint?.innerHTML).toBe('<p><strong>Pick</strong> one of <code>EMEA</code>, <u>US</u></p>');

    dom.close();
  });

  it('tells a missing variable from an empty one', async () => {
    const { dom, button } = await openValuesTab([
      { schema: null, live: [{ name: 'Note', value: '' }], combined: [{ name: 'Note', value: '' }], local: [] },
    ]);

    expect(button.hidden).toBe(false);
    expect(button.title).toContain('Note: (missing) → (empty)');

    dom.close();
  });

  it("takes the reloaded values for MI's latest, so a change in MI meanwhile doesn't keep the button", async () => {
    const { dom, button, update } = await openValuesTab([
      {
        schema: null,
        live: [{ name: 'Region', value: 'EMEA' }],
        combined: [{ name: 'Region', value: 'EMEA' }],
        local: [{ name: 'Region', value: 'US' }],
      },
      // MI changed to APAC after the tab loaded.
      { local: [{ name: 'Region', value: 'APAC' }] },
    ]);

    await update();

    expect(button.hidden).toBe(true);

    dom.close();
  });

  it('keeps an unsaved raw JSON draft when updating the local pages', async () => {
    const { dom, update } = await openValuesTab(
      [
        {
          schema: null,
          live: [{ name: 'Region', value: 'EMEA' }],
          combined: [{ name: 'Region', value: 'EMEA' }],
          local: [{ name: 'Region', value: 'US' }],
        },
        { local: [{ name: 'Region', value: 'EMEA' }] },
      ],
      '&mode=json',
    );
    const editor = () => dom.window.document.getElementById('values-raw-editor') as HTMLTextAreaElement;

    editor().value = '[{"name":"Region","value":"draft"}]';
    await update();

    expect(editor().value).toBe('[{"name":"Region","value":"draft"}]');

    dom.close();
  });

  it('shows only the message on a page without a template', () => {
    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}`, { templateLess: true });
    const fetch = vi.fn();

    vi.stubGlobal('fetch', fetch);
    dom.start();

    expect(document.body.dataset.templateLess).toBe('true');
    expect(document.getElementById('content')!.textContent).toContain('no associated template');
    expect(fetch).not.toHaveBeenCalled();

    dom.close();
  });

  it('switches the theme from the toolbar, also on a page without a template', () => {
    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}`, { templateLess: true });

    vi.stubGlobal('fetch', vi.fn());
    dom.start();

    click('[data-theme-choice="dark"]');

    expect(document.documentElement.getAttribute('data-pp-dev-theme')).toBe('dark');
    expect(localStorage.getItem('pp-dev-info-theme')).toBe('dark');
    expect(find('[data-theme-choice="dark"]').getAttribute('aria-pressed')).toBe('true');
    expect(find('[data-theme-choice="auto"]').getAttribute('aria-pressed')).toBe('false');

    click('[data-theme-choice="auto"]');

    expect(document.documentElement.hasAttribute('data-pp-dev-theme')).toBe(false);

    dom.close();
    localStorage.clear();
  });

  // The name pattern lived in the template literal, where `\s` had to be written `\\s`: a single
  // backslash turned it into a plain `s`, and every name with a space got the warning.
  it('accepts whitespace in variable names, but not other characters MI rejects', async () => {
    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=schema`);
    const tag = (name: string) => ({ name, tag_source: 'static', tag_type: 'text', additional_options: '' });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          exists: true,
          raw: '{"tags":[]}',
          schema: { tags: [tag('Connection Report Meta'), tag('bad$name')] },
        }),
      }),
    );
    dom.start();
    await flush();

    const warnings = document.body.textContent!.match(/Contains a character MI's own editor doesn't allow/g) ?? [];

    expect(warnings).toHaveLength(1);

    dom.close();
  });

  // The title was escaped by the caller and again by showInfoModal(): `&` showed as `&amp;`.
  it('shows the additional_options help title escaped once', async () => {
    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=schema`);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          exists: true,
          raw: '{"tags":[]}',
          schema: { tags: [{ name: 'v', tag_type: 'a&b', tag_source: '<src>', additional_options: '' }] },
        }),
      }),
    );
    dom.start();
    await flush();

    click('[data-action="show-additional-options-help"][data-index="0"]');

    expect(document.querySelector('.ve-modal-title')!.textContent).toBe('additional_options — a&b / <src>');

    dom.close();
  });

  it('does not save malformed additional_options text as a string', async () => {
    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=schema`);
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        exists: true,
        raw: '{"tags":[]}',
        schema: {
          tags: [{ additional_options: [], name: 'choice', tag_source: 'static', tag_type: 'select' }],
        },
      }),
    });

    vi.stubGlobal('fetch', fetch);

    dom.start();
    await flush();

    enter('#ao-raw-0', 'not valid JSON');
    click('#save-btn');
    await flush();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(dom.window.document.querySelector('#content > .banner')?.textContent).toContain(
      'additional_options must be valid JSON',
    );

    dom.close();
  });

  it('preserves value edits made while a save request is pending', async () => {
    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);
    const pending: Array<(response: { ok: boolean; json: () => Promise<unknown> }) => void> = [];
    const fetch = vi.fn(
      () =>
        new Promise<{ ok: boolean; json: () => Promise<unknown> }>((resolve) => {
          pending.push(resolve);
        }),
    );

    vi.stubGlobal('fetch', fetch);

    dom.start();
    pending[0]!({
      ok: true,
      json: async () => ({ schema: null, live: [], combined: [{ name: 'title', value: 'initial' }] }),
    });
    await flush();

    const valueInputBeforeSave = dom.window.document.querySelector<HTMLInputElement>(
      '#content .ve-values-detail input',
    )!;

    enter(valueInputBeforeSave, 'submitted');
    click('#save-btn');
    // Save opens a confirmation diff modal instead of saving immediately — confirm it.
    click('.ve-modal-ok');
    expect(fetch).toHaveBeenCalledTimes(2);

    enter(valueInputBeforeSave, 'newer unsaved edit');
    pending[1]!({ ok: true, json: async () => ({ ok: true, warnings: [] }) });
    await flush();

    if (pending[2]) {
      pending[2]({
        ok: true,
        json: async () => ({ schema: null, live: [], combined: [{ name: 'title', value: 'submitted' }] }),
      });
      await flush();
    }

    const valueInput = dom.window.document.querySelector<HTMLInputElement>('#content .ve-values-detail input');

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(valueInput?.value).toBe('newer unsaved edit');
    expect(dom.window.document.querySelector('#content > .banner')?.textContent).toContain(
      'Newer edits remain unsaved.',
    );

    click('[data-action="refresh"]');
    expect(dom.window.document.querySelector('.ve-modal-title')?.textContent).toBe('Discard unsaved changes?');

    dom.close();
  });

  it('handles each event once after being stopped and started again in the same document', async () => {
    const first = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);
    const valuesResponse = { ok: true, json: async () => ({ schema: null, live: [], combined: [] }) };

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(valuesResponse));
    first.start();
    await flush();
    first.close();

    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);
    const fetch = vi.fn().mockResolvedValue(valuesResponse);

    vi.stubGlobal('fetch', fetch);
    dom.start();
    await flush();

    click('[data-action="refresh"]');
    await flush();

    expect(fetch).toHaveBeenCalledTimes(2);

    dom.close();
  });

  it("leaves a restarted page to the new instance when the stopped one's load resolves late", async () => {
    type FetchResponse = { ok: boolean; json: () => Promise<unknown> };

    const values = (value: string) => ({
      ok: true,
      json: () => Promise.resolve({ schema: null, live: [], combined: [{ name: 'title', value }] }),
    });
    const pending: Array<(response: FetchResponse) => void> = [];
    const pendingError: Array<(error: Error) => void> = [];

    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);

    // Two instances on the same markup, stopped while their loads are pending; those resolve once
    // a third has loaded.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<FetchResponse>((resolve, reject) => {
            pending.push(resolve);
            pendingError.push(reject);
          }),
      ),
    );
    startVariablesEditor({ templateLess: false })();
    startVariablesEditor({ templateLess: false })();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(values('current')));
    dom.start();
    await flush();

    pending[0](values('stale'));
    pendingError[1](new Error('network down'));
    await flush();

    expect(find<HTMLInputElement>('#content .ve-values-detail input').value).toBe('current');
    expect(banner()).toBe('');

    dom.close();
  });

  it('does not load the tab switched to after being stopped within the debounce', async () => {
    const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);
    const fetch = vi
      .fn()
      .mockResolvedValue({ ok: true, json: () => Promise.resolve({ schema: null, live: [], combined: [] }) });

    vi.stubGlobal('fetch', fetch);
    dom.start();
    await flush();
    click('#tab-schema');
    dom.close();
    vi.stubGlobal('fetch', fetch);

    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(fetch).toHaveBeenCalledTimes(1);

    vi.unstubAllGlobals();
  });

  describe('client: failed loads and saves', () => {
    type FetchResponse = { ok: boolean; status?: number; statusText?: string; json: () => Promise<unknown> };

    const htmlErrorPage = (status: number, statusText: string): FetchResponse => ({
      ok: false,
      status,
      statusText,
      json: async () => {
        throw new SyntaxError('Unexpected token \'<\', "<!DOCTYPE "... is not valid JSON');
      },
    });

    async function openEditor(tab: 'schema' | 'values', fetch: ReturnType<typeof vi.fn>) {
      const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=${tab}`);

      vi.stubGlobal('fetch', fetch);

      dom.start();
      await flush();

      const confirmSave = async () => {
        click('#save-btn');
        click('.ve-modal-ok');
        await flush();
      };
      const asksToDiscard = () => {
        click('[data-action="refresh"]');

        const asked = dom.window.document.querySelector('.ve-modal-title')?.textContent === 'Discard unsaved changes?';

        dom.window.document.querySelector<HTMLButtonElement>('.ve-modal-cancel')?.click();

        return asked;
      };

      return { dom, confirmSave, asksToDiscard };
    }

    const schemaResponse: FetchResponse = {
      ok: true,
      json: async () => ({ exists: true, raw: '{"tags":[{"name":"title"}]}', schema: { tags: [{ name: 'title' }] } }),
    };

    const valuesResponse: FetchResponse = {
      ok: true,
      json: async () => ({ schema: null, live: [], combined: [{ name: 'title', value: 'initial' }] }),
    };

    it('shows why a schema save failed on an HTML error page, keeping the raw draft and the unsaved state', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(schemaResponse)
        .mockResolvedValueOnce(htmlErrorPage(500, 'Internal Server Error'));
      const { dom, confirmSave, asksToDiscard } = await openEditor('schema', fetch);
      const draft = '{"tags":[{"name":"title"},{"name":"subtitle"}]}';

      click('[data-action="toggle-raw-mode"]');
      enter('#raw-editor', draft);
      await confirmSave();

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(banner()).toContain('Save failed: the dev server answered HTTP 500 Internal Server Error');
      expect(dom.window.document.querySelector<HTMLTextAreaElement>('#raw-editor')!.value).toBe(draft);
      expect(asksToDiscard()).toBe(true);

      dom.close();
    });

    it("shows the server's error for a values save over the body limit, keeping the raw draft", async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(valuesResponse)
        .mockResolvedValueOnce({
          ok: false,
          status: 413,
          statusText: 'Payload Too Large',
          json: async () => ({ error: 'The request body is larger than the dev server accepts (10mb).' }),
        });
      const { dom, confirmSave, asksToDiscard } = await openEditor('values', fetch);
      const draft = '[{"name":"title","value":"edited"}]';

      click('[data-action="toggle-values-raw-mode"]');
      enter('#values-raw-editor', draft);
      await confirmSave();

      expect(banner()).toContain('Save failed: The request body is larger than the dev server accepts (10mb).');
      expect(dom.window.document.querySelector<HTMLTextAreaElement>('#values-raw-editor')!.value).toBe(draft);
      expect(asksToDiscard()).toBe(true);

      dom.close();
    });

    it("shows the server's details when MI rejects a values save", async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(valuesResponse)
        .mockResolvedValueOnce({
          ok: false,
          status: 502,
          statusText: 'Bad Gateway',
          json: async () => ({
            error: 'Failed to save live page variables.',
            details: 'Request failed with status 500',
          }),
        });
      const { dom, confirmSave } = await openEditor('values', fetch);

      enter('#content .ve-values-detail input', 'edited');
      await confirmSave();

      expect(banner()).toContain('Save failed: Failed to save live page variables. Request failed with status 500');

      dom.close();
    });

    // PP-4840 phase 4: the server refuses values loaded in another environment than its own now.
    it('saves the values with the environment they were loaded in, and shows why one was refused', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            schema: null,
            live: [],
            combined: [{ name: 'title', value: 'initial' }],
            environment: 'default https://mi.example.com 7',
          }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 409,
          statusText: 'Conflict',
          json: async () => ({
            code: 'ENVIRONMENT_CHANGED',
            error: 'The dev server now works with the MI environment stg70 (https://stg70, app 1): reload the editor.',
          }),
        });
      const { dom, confirmSave } = await openEditor('values', fetch);

      enter('#content .ve-values-detail input', 'edited');
      await confirmSave();

      const put = fetch.mock.calls.find(([, init]) => init?.method === 'PUT');

      expect(JSON.parse(put![1].body)).toEqual({
        tags: [{ name: 'title', value: 'edited' }],
        environment: 'default https://mi.example.com 7',
      });
      expect(banner()).toContain('Save failed: The dev server now works with the MI environment stg70');

      dom.close();
    });

    // A refresh that ended while the Save diff was open brought the new environment's name, and the
    // tags in the diff, loaded in the old one, went with it past the server's check.
    it('saves the tags of the diff with the environment they were loaded in, whatever a refresh brought since', async () => {
      let refreshed!: (response: FetchResponse) => void;
      const fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            schema: null,
            live: [],
            combined: [{ name: 'title', value: 'initial' }],
            environment: 'default https://mi.example.com 7',
          }),
        })
        .mockImplementationOnce(() => new Promise<FetchResponse>((resolve) => (refreshed = resolve)))
        .mockResolvedValue({ ok: true, json: async () => ({ ok: true, warnings: [] }) });
      const { dom } = await openEditor('values', fetch);
      const document = dom.window.document;

      enter('#content .ve-values-detail input', 'edited');
      // Refresh, its discard confirmed: the edited rows stay on screen until the load ends.
      click('[data-action="refresh"]');
      click('.ve-modal-ok');
      await flush();

      click('#save-btn');
      expect(document.querySelector('.ve-modal-ok')).not.toBeNull();

      refreshed({
        ok: true,
        json: async () => ({
          schema: null,
          live: [],
          combined: [{ name: 'title', value: 'stg70 value' }],
          environment: 'stg70 https://stg70 1',
        }),
      });
      await flush();

      click('.ve-modal-ok');
      await flush();

      const put = fetch.mock.calls.find(([, init]) => init?.method === 'PUT');

      expect(JSON.parse(put![1].body)).toEqual({
        tags: [{ name: 'title', value: 'edited' }],
        environment: 'default https://mi.example.com 7',
      });

      dom.close();
    });

    // PP-4840 phase 2: the server asks for a save to a protected environment, naming it.
    describe('in a protected MI environment', () => {
      const asked: FetchResponse = {
        ok: false,
        status: 409,
        statusText: 'Conflict',
        json: async () => ({
          code: 'PROTECTED_ENVIRONMENT',
          error:
            'Saving writes the values to staging (https://mi.example.com, app 42). This environment is protected: save to it?',
          environment: 'staging',
          confirmation: 'staging https://mi.example.com 42',
        }),
      };
      const puts = (fetch: ReturnType<typeof vi.fn>) =>
        fetch.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => JSON.parse(init.body));

      it("asks with the server's question, and sends the save again confirmed for that environment", async () => {
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(valuesResponse)
          .mockResolvedValueOnce(asked)
          .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, warnings: [] }) })
          .mockResolvedValue(valuesResponse);
        const { dom, confirmSave } = await openEditor('values', fetch);

        enter('#content .ve-values-detail input', 'edited');
        await confirmSave();

        expect(find('.ve-modal-title').textContent).toBe(
          'Saving writes the values to staging (https://mi.example.com, app 42). This environment is protected: save to it?',
        );
        expect(find('.ve-modal-ok').textContent).toBe('Save to staging');

        click('.ve-modal-ok');
        await flush();
        await flush();

        expect(puts(fetch)).toEqual([
          { tags: [{ name: 'title', value: 'edited' }] },
          { tags: [{ name: 'title', value: 'edited' }], confirmEnvironment: 'staging https://mi.example.com 42' },
        ]);
        expect(banner()).not.toContain('Not saved');

        dom.close();
      });

      // The Enter that confirmed the diff before it must not confirm this one too.
      it('is confirmed by a click only: the focus starts on Cancel and Enter does not confirm', async () => {
        const fetch = vi.fn().mockResolvedValueOnce(valuesResponse).mockResolvedValueOnce(asked);
        const { dom, confirmSave } = await openEditor('values', fetch);

        enter('#content .ve-values-detail input', 'edited');
        await confirmSave();

        expect(document.activeElement).toBe(find('.ve-modal-cancel'));

        find('.ve-modal-overlay').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await flush();

        expect(document.querySelector('.ve-modal-overlay')).not.toBeNull();

        // Review of #405: Enter on a focused "Save to staging" pressed it, as the browser presses
        // a focused button on Enter.
        const ok = find<HTMLButtonElement>('.ve-modal-ok');
        const onOk = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });

        ok.focus();
        ok.dispatchEvent(onOk);
        await flush();

        expect(onOk.defaultPrevented).toBe(true);
        expect(document.querySelector('.ve-modal-overlay')).not.toBeNull();
        expect(fetch.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);

        // Enter on Cancel is left to the button: it cancels.
        const onCancel = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });

        find('.ve-modal-cancel').dispatchEvent(onCancel);

        expect(onCancel.defaultPrevented).toBe(false);

        dom.close();
      });

      it('saves nothing and keeps the edits when the question is cancelled', async () => {
        const fetch = vi.fn().mockResolvedValueOnce(valuesResponse).mockResolvedValueOnce(asked);
        const { dom, confirmSave, asksToDiscard } = await openEditor('values', fetch);

        enter('#content .ve-values-detail input', 'edited');
        await confirmSave();
        click('.ve-modal-cancel');
        await flush();

        expect(puts(fetch)).toHaveLength(1);
        expect(banner()).toContain('Not saved: the MI environment is protected and the save was not confirmed.');
        expect(asksToDiscard()).toBe(true);

        dom.close();
      });
    });

    // A save was a full replacement of what the editor loaded: a change made since (the file by hand
    // or in another tab, the values in MI) was lost without a word. The server asks now.
    describe('changed since the editor loaded it', () => {
      const versioned = (response: FetchResponse, version: string): FetchResponse => ({
        ...response,
        json: async () => ({ ...((await response.json()) as object), version }),
      });
      const conflict = (version: string): FetchResponse => ({
        ok: false,
        status: 409,
        statusText: 'Conflict',
        json: async () => ({
          code: 'CHANGED_SINCE_LOAD',
          error: 'The values changed in MI since the editor loaded them. Save over the change?',
          version,
        }),
      });
      const protectedAsked: FetchResponse = {
        ok: false,
        status: 409,
        statusText: 'Conflict',
        json: async () => ({
          code: 'PROTECTED_ENVIRONMENT',
          error: 'This environment is protected: save to it?',
          environment: 'staging',
          confirmation: 'staging https://mi.example.com 42',
        }),
      };
      const saved = (version: string): FetchResponse => ({
        ok: true,
        json: async () => ({ ok: true, warnings: [], version }),
      });
      const puts = (fetch: ReturnType<typeof vi.fn>) =>
        fetch.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => JSON.parse(init.body));
      const tags = [{ name: 'title', value: 'edited' }];

      it('sends the version it loaded, and saves over a change once confirmed', async () => {
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(versioned(valuesResponse, 'v1'))
          .mockResolvedValueOnce(conflict('v2'))
          .mockResolvedValueOnce(saved('v3'))
          .mockResolvedValue(versioned(valuesResponse, 'v3'));
        const { dom, confirmSave } = await openEditor('values', fetch);

        enter('#content .ve-values-detail input', 'edited');
        await confirmSave();

        expect(find('.ve-modal-title').textContent).toBe(
          'The values changed in MI since the editor loaded them. Save over the change?',
        );
        expect(find('.ve-modal-ok').textContent).toBe('Save over it');

        click('.ve-modal-ok');
        await flush();
        await flush();

        expect(puts(fetch)).toEqual([
          { tags, baseVersion: 'v1' },
          { tags, baseVersion: 'v2' },
        ]);
        expect(banner()).toContain('Values saved.');

        dom.close();
      });

      // A refresh finishing while the diff was open brought a newer version, which the save then sent
      // with the values made on the older one: a change in MI was saved over without asking.
      it('sends the version its diff was made on, also after a refresh finishes under it', async () => {
        let answerRefresh: (response: FetchResponse) => void = () => {};
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(versioned(valuesResponse, 'v1'))
          .mockImplementationOnce(() => new Promise<FetchResponse>((resolve) => (answerRefresh = resolve)))
          .mockResolvedValueOnce(saved('v3'))
          .mockResolvedValue(versioned(valuesResponse, 'v3'));
        const { dom } = await openEditor('values', fetch);

        // A failed expectation must still stop the page: its listeners would act in the next tests.
        try {
          click('[data-action="refresh"]');
          enter('#content .ve-values-detail input', 'edited');
          click('#save-btn');
          answerRefresh(versioned(valuesResponse, 'v2'));
          await flush();
          click('.ve-modal-ok');
          await flush();

          expect(puts(fetch)).toEqual([{ tags, baseVersion: 'v1' }]);
        } finally {
          dom.close();
        }
      });

      // A load that finished after the typing began kept the edits but took the newer version: the
      // save, made on the older values, went over the change that load brought without asking.
      it('keeps edits made during a load on the version they were made on', async () => {
        let answerRefresh: (response: FetchResponse) => void = () => {};
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(versioned(valuesResponse, 'v1'))
          .mockImplementationOnce(() => new Promise<FetchResponse>((resolve) => (answerRefresh = resolve)))
          .mockResolvedValueOnce(conflict('v2'));
        const { dom, confirmSave } = await openEditor('values', fetch);

        // A failed expectation must still stop the page: its listeners would act in the next tests.
        try {
          click('[data-action="refresh"]');
          enter('#content .ve-values-detail input', 'edited');
          answerRefresh(versioned(valuesResponse, 'v2'));
          await flush();
          await confirmSave();

          expect(puts(fetch)).toEqual([{ tags, baseVersion: 'v1' }]);
          expect(find('.ve-modal-ok').textContent).toBe('Save over it');
        } finally {
          dom.close();
        }
      });

      // Edits kept through a load stay on the older version; a discard put back the rows that load
      // brought but kept that version, and the next save asked about a change that was not there.
      it('saves on the version of the rows a discard put back', async () => {
        let valuesLoads = 0;
        let answerRefresh: (response: FetchResponse) => void = () => {};
        const fetch = vi.fn((url: string, init?: RequestInit) => {
          if (init?.method === 'PUT') {
            return Promise.resolve(saved('v3'));
          }

          if (url.includes('/schema')) {
            return Promise.resolve(schemaResponse);
          }

          valuesLoads += 1;

          if (valuesLoads === 1) {
            return Promise.resolve(versioned(valuesResponse, 'v1'));
          }

          if (valuesLoads === 2) {
            return new Promise<FetchResponse>((resolve) => (answerRefresh = resolve));
          }

          // The reload after switching back never comes in time.
          return new Promise<FetchResponse>(() => {});
        });
        const { dom, confirmSave } = await openEditor('values', fetch);

        // A failed expectation must still stop the page: its listeners would act in the next tests.
        try {
          click('[data-action="refresh"]');
          enter('#content .ve-values-detail input', 'kept');
          answerRefresh(versioned(valuesResponse, 'v2'));
          await flush();

          // Discarded on the way to the Schema tab, then back to Values.
          click('#tab-schema');
          click('.ve-modal-ok');
          await flush();
          click('#tab-values');
          enter('#content .ve-values-detail input', 'edited');
          await confirmSave();

          expect(puts(fetch)).toEqual([{ tags, baseVersion: 'v2' }]);
        } finally {
          dom.close();
        }
      });

      it('keeps the edits unsaved when saving over the change is declined', async () => {
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(versioned(valuesResponse, 'v1'))
          .mockResolvedValueOnce(conflict('v2'));
        const { dom, confirmSave, asksToDiscard } = await openEditor('values', fetch);

        enter('#content .ve-values-detail input', 'edited');
        await confirmSave();
        click('.ve-modal-cancel');
        await flush();

        expect(puts(fetch)).toHaveLength(1);
        expect(banner()).toContain('Not saved: it changed since the editor loaded it.');
        expect(asksToDiscard()).toBe(true);

        dom.close();
      });

      it('asks for a protected environment and for a change, keeping both answers', async () => {
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(versioned(valuesResponse, 'v1'))
          .mockResolvedValueOnce(protectedAsked)
          .mockResolvedValueOnce(conflict('v2'))
          .mockResolvedValueOnce(saved('v3'))
          .mockResolvedValue(versioned(valuesResponse, 'v3'));
        const { dom, confirmSave } = await openEditor('values', fetch);

        enter('#content .ve-values-detail input', 'edited');
        await confirmSave();
        click('.ve-modal-ok');
        await flush();
        await flush();
        click('.ve-modal-ok');
        await flush();
        await flush();

        const confirmEnvironment = 'staging https://mi.example.com 42';

        expect(puts(fetch)).toEqual([
          { tags, baseVersion: 'v1' },
          { tags, baseVersion: 'v1', confirmEnvironment },
          { tags, baseVersion: 'v2', confirmEnvironment },
        ]);

        dom.close();
      });

      // The version is kept with the baseline: a save that ends with newer edits has no reload, and
      // the next save, made on what it wrote, must not be taken for one over a change.
      it('makes the next schema save on the version the last one wrote, also after a discard', async () => {
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(versioned(schemaResponse, 'v1'))
          .mockResolvedValueOnce(saved('v2'))
          .mockResolvedValue(saved('v3'));
        const { dom } = await openEditor('schema', fetch);
        const nameInput = 'tr.schema-row[data-row-index="0"] .col-name input';

        enter(nameInput, 'submitted');
        click('#save-btn');
        click('.ve-modal-ok');
        enter(nameInput, 'newer');
        await flush();

        expect(banner()).toContain('Newer edits remain unsaved.');

        click('#tab-values');
        click('.ve-modal-ok');
        click('#tab-schema');
        enter(nameInput, 'third');
        click('#save-btn');
        click('.ve-modal-ok');
        await flush();

        expect(puts(fetch).map((body) => body.baseVersion)).toEqual(['v1', 'v2']);

        dom.close();
      });
    });

    it('shows a network failure of a save instead of leaving it pending', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(valuesResponse)
        .mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const { dom, confirmSave, asksToDiscard } = await openEditor('values', fetch);

      enter('#content .ve-values-detail input', 'edited');
      await confirmSave();

      expect(banner()).toContain('Save failed: Failed to fetch');
      expect(asksToDiscard()).toBe(true);

      dom.close();
    });

    it('treats a 2xx answer that is not JSON as a failed save', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(valuesResponse)
        .mockResolvedValueOnce({ ...htmlErrorPage(200, 'OK'), ok: true });
      const { dom, confirmSave, asksToDiscard } = await openEditor('values', fetch);

      enter('#content .ve-values-detail input', 'edited');
      await confirmSave();

      expect(banner()).toContain('Save failed: the dev server sent an answer that is not JSON');
      expect(asksToDiscard()).toBe(true);

      dom.close();
    });

    it('shows a failed schema load as an error, not as a missing file', async () => {
      const fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        json: async () => ({ error: 'Dist service or MiAPI is not defined' }),
      });
      const { dom } = await openEditor('schema', fetch);

      expect(banner()).toContain('Failed to load the schema: Dist service or MiAPI is not defined');
      expect(dom.window.document.querySelector('#content')?.textContent).not.toContain(
        'No local __template_variables.json found',
      );

      click('#save-btn');
      await flush();

      expect(banner()).toContain('Cannot save the schema until it has loaded successfully.');
      expect(fetch).toHaveBeenCalledTimes(1);

      dom.close();
    });
  });

  describe('client: schema tab controls', () => {
    const tag = (name: string, extra: Record<string, unknown> = {}) => ({
      name,
      uid: 'uid-' + name,
      tag_type: 'text',
      tag_source: 'static',
      additional_options: '',
      ...extra,
    });

    async function openSchemaTab(tags: unknown[]) {
      const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=schema`);
      const fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ exists: true, raw: JSON.stringify({ tags }), schema: { tags } }),
      });

      vi.stubGlobal('fetch', fetch);
      dom.start();
      await flush();

      return dom;
    }

    const names = () =>
      Array.from(document.querySelectorAll<HTMLInputElement>('tr.schema-row .col-name input')).map((i) => i.value);

    /** The tags the editor would save, read from its raw JSON view. */
    const rawTags = () => {
      click('[data-action="toggle-raw-mode"]');

      return (JSON.parse(find<HTMLTextAreaElement>('#raw-editor').value) as { tags: Record<string, unknown>[] }).tags;
    };

    it('reorders variables by dragging a row onto another', async () => {
      const dom = await openSchemaTab([tag('a'), tag('b'), tag('c')]);

      drag(find('tr.schema-row[data-row-index="0"] .ve-schema-row-handle'), 'dragstart');

      expect(find('tr.schema-row[data-row-index="0"]').classList.contains('is-dragging')).toBe(true);
      expect(drag(find('tr.schema-row[data-row-index="2"] .col-type'), 'dragover').defaultPrevented).toBe(true);
      expect(find('tr.schema-row[data-row-index="2"]').classList.contains('is-drop-target')).toBe(true);

      drag(find('tr.schema-row[data-row-index="2"] .col-type'), 'drop');

      expect(names()).toEqual(['b', 'c', 'a']);
      expect(document.querySelector('.is-drop-target')).toBeNull();

      drag(find('tr.schema-row[data-row-index="2"] .ve-schema-row-handle'), 'dragend');
      click('[data-action="refresh"]');

      expect(document.querySelector('.ve-modal-title')?.textContent).toBe('Discard unsaved changes?');

      dom.close();
    });

    // "Discard" on a tab switch kept the edited rows: they showed again on the way back, and went
    // out with the next Save when the reload didn't replace them (here, it fails).
    it('throws the edits away when they are discarded on a tab switch', async () => {
      const dom = await openSchemaTab([tag('a'), tag('b')]);

      enter('tr.schema-row[data-row-index="0"] .col-name input', 'renamed');
      click('#tab-values');
      click('.ve-modal-ok');
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
      click('#tab-schema');

      expect(names()).toEqual(['a', 'b']);

      await new Promise((resolve) => setTimeout(resolve, 250));

      expect(names()).toEqual(['a', 'b']);

      dom.close();
    });

    it("drops a dragged row on a list column card of another row's open details", async () => {
      const dom = await openSchemaTab([
        tag('a'),
        tag('items', { tag_type: 'list', additional_options: [{ name: 'x', type: 'textarea' }] }),
      ]);

      click('[data-action="toggle-schema-advanced"][data-index="1"]');

      expect(find('#advanced-1').style.display).toBe('');

      drag(find('tr.schema-row[data-row-index="0"] .ve-schema-row-handle'), 'dragstart');

      const card = find('#advanced-1 .ve-ao-column');

      expect(drag(card.querySelector('input')!, 'dragover').defaultPrevented).toBe(true);
      expect(find('#advanced-1').classList.contains('is-drop-target')).toBe(true);

      drag(card.querySelector('input')!, 'drop');

      expect(names()).toEqual(['items', 'a']);
      // The moved row's details stay open, now under its new index.
      expect(find('#advanced-0').style.display).toBe('');
      expect(find('#advanced-1').style.display).toBe('none');

      dom.close();
    });

    it('edits, adds, reorders and removes the columns of a list variable', async () => {
      const dom = await openSchemaTab([
        tag('items', {
          tag_type: 'list',
          additional_options: [
            { name: 'x', type: 'textarea' },
            { name: 'y', type: 'color' },
          ],
        }),
      ]);

      click('[data-action="add-list-column"][data-index="0"]');
      enter('[data-action="list-column-name"][data-col="2"]', 'z');
      enter('[data-action="list-column-field"][data-col="2"][data-field="type"]', 'select', 'change');
      enter('[data-action="list-column-options"][data-col="2"]', 'one, two');

      const columns = () => find<HTMLElement>('#advanced-0').querySelectorAll<HTMLElement>('.ve-ao-column');

      drag(columns()[2].querySelector('.ve-ao-column-handle')!, 'dragstart');
      drag(columns()[0], 'dragover');
      drag(columns()[0], 'drop');
      click('[data-action="remove-list-column"][data-col="2"]');

      expect(rawTags()[0].additional_options).toEqual([
        { name: 'z', type: 'select', options: ['one', 'two'] },
        { name: 'x', type: 'textarea' },
      ]);

      dom.close();
    });

    it('applies a type picked from the select and the editor flags, keeping the details open', async () => {
      const dom = await openSchemaTab([tag('a')]);

      click('[data-action="toggle-schema-advanced"][data-index="0"]');
      enter('[data-action="schema-field"][data-field="description"]', 'About a');

      const flag = find<HTMLInputElement>('[data-action="editor-flag"][data-field="use_hmtl_editor_ind"]');

      flag.checked = true;
      flag.dispatchEvent(new Event('change', { bubbles: true }));

      expect(find('#advanced-0').style.display).toBe('');
      // WYSIWYG hides the Raw HTML and JSON Editor flags, as MI's own form does.
      expect(document.querySelector('[data-action="editor-flag"][data-field="use_raw_html_ind"]')).toBeNull();

      enter('[data-action="custom-select"][data-field="tag_type"]', 'color', 'change');

      expect(find('#advanced-0').style.display).toBe('');
      expect(find<HTMLSelectElement>('[data-action="custom-select"][data-field="tag_type"]').value).toBe('color');
      expect(rawTags()[0]).toMatchObject({
        tag_type: 'color',
        description: 'About a',
        use_hmtl_editor_ind: 'Y',
        use_raw_html_ind: 'N',
        use_json_editor_ind: 'N',
      });

      dom.close();
    });

    it('adds a variable, and removes one once confirmed', async () => {
      const dom = await openSchemaTab([tag('a'), tag('b')]);

      click('[data-action="add-schema-row"]');

      expect(names()).toEqual(['a', 'b', 'new_variable_3']);

      click('[data-action="remove-schema-row"][data-index="0"]');

      expect(find('.ve-modal-title').textContent).toBe('Delete variable "a"? This only takes effect once you Save.');

      click('.ve-modal-ok');

      expect(names()).toEqual(['b', 'new_variable_3']);

      dom.close();
    });
  });

  describe('client: a reload while editing, and after a save', () => {
    type Resolver = (response: { ok: boolean; json: () => Promise<unknown> }) => void;

    /** The page with every fetch left pending, to answer in the test's own order. */
    function openWithPendingFetches(url: string) {
      const dom = openEditorPage(url);
      const pending: Resolver[] = [];
      const fetch = vi.fn(
        () =>
          new Promise<{ ok: boolean; json: () => Promise<unknown> }>((resolve) => {
            pending.push(resolve);
          }),
      );

      vi.stubGlobal('fetch', fetch);
      dom.start();

      return { dom, pending, fetch };
    }

    const valuesResponse = (value: string) => ({
      ok: true,
      json: async () => ({ schema: null, live: [], combined: [{ name: 'title', value }] }),
    });

    // The tab paints what it has and loads in the background; the response then replaced the
    // rows, and what was typed meanwhile was gone (with the tab still dirty).
    it('keeps the edits made while a reload was in flight, and only takes the baseline from it', async () => {
      const { dom, pending } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);

      pending[0]!(valuesResponse('initial'));
      await flush();

      click('[data-action="refresh"]');
      expect(pending).toHaveLength(2);

      enter('#content .ve-values-detail input', 'typed meanwhile');
      pending[1]!(valuesResponse('changed in MI'));
      await flush();

      expect(find<HTMLInputElement>('#content .ve-values-detail input').value).toBe('typed meanwhile');
      expect(find('#loading-indicator').style.display).toBe('none');

      // Still unsaved: a refresh asks first.
      click('[data-action="refresh"]');
      expect(find('.ve-modal-title').textContent).toBe('Discard unsaved changes?');

      dom.close();
    });

    // "Saved." was replaced by "Failed to load …", and the state zeroed: it read as a failed save.
    it('keeps saying the values were saved when the reload afterwards fails', async () => {
      const { dom, pending } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);

      pending[0]!(valuesResponse('initial'));
      await flush();

      enter('#content .ve-values-detail input', 'edited');
      click('#save-btn');
      click('.ve-modal-ok');
      pending[1]!({ ok: true, json: async () => ({ ok: true, warnings: [] }) });
      await flush();

      pending[2]!({ ok: false, json: async () => ({ error: 'MI is not reachable.' }) });
      await flush();

      expect(banner()).toContain('Values saved.');
      expect(banner()).toContain('reloading afterwards did not: MI is not reachable.');

      dom.close();
    });

    // The baseline was read from the textarea when a reload ended, so the diff shown before a
    // save compared with whatever the textarea held then, not with the file.
    it("compares a raw-mode save with the file's text, not with what the textarea held at the reload", async () => {
      const { dom, pending } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=schema`);
      const broken = {
        ok: true,
        json: async () => ({ exists: true, raw: '{"tags": [', schema: null, parseError: 'x' }),
      };

      pending[0]!(broken);
      await flush();

      enter('#raw-editor', '{"tags": [ "typed"');
      click('[data-action="refresh"]');
      click('.ve-modal-ok');
      pending[1]!(broken);
      await flush();

      expect(find<HTMLTextAreaElement>('#raw-editor').value).toBe('{"tags": [');

      enter('#raw-editor', '{"tags": []}');
      click('#save-btn');

      const removed = Array.from(document.querySelectorAll('.ve-diff-line.is-remove')).map((el) => el.textContent);

      expect(removed.join('\n')).toContain('{"tags": [');
      expect(removed.join('\n')).not.toContain('typed');

      dom.close();
    });

    const schemaResponse = {
      ok: true,
      json: async () => ({
        exists: true,
        raw: '{"tags":[{"name":"a","tag_type":"text"}]}',
        schema: { tags: [{ name: 'a', tag_type: 'text' }] },
      }),
    };

    // A reload that failed emptied the tab (the state and rows zeroed, a skeleton painted): what
    // was typed meanwhile was gone, with the tab still dirty.
    it('keeps the values edits made while a reload that fails was in flight', async () => {
      const { dom, pending } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);

      pending[0]!(valuesResponse('initial'));
      await flush();

      click('[data-action="refresh"]');
      enter('#content .ve-values-detail input', 'typed meanwhile');
      pending[1]!({ ok: false, json: async () => ({ error: 'MI is not reachable.' }) });
      await flush();

      expect(banner()).toContain('MI is not reachable.');
      expect(find<HTMLInputElement>('#content .ve-values-detail input').value).toBe('typed meanwhile');

      dom.close();
    });

    it('keeps the schema edits made while a reload that fails was in flight', async () => {
      const { dom, pending } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=schema`);

      pending[0]!(schemaResponse);
      await flush();

      click('[data-action="refresh"]');
      enter('#content input[data-field="name"]', 'renamed');
      pending[1]!({ ok: false, json: async () => ({ error: 'no dist service' }) });
      await flush();

      expect(banner()).toContain('no dist service');
      expect(find<HTMLInputElement>('#content input[data-field="name"]').value).toBe('renamed');

      dom.close();
    });

    it('still empties a tab that was not edited when its reload fails', async () => {
      const { dom, pending } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);

      pending[0]!(valuesResponse('initial'));
      await flush();

      click('[data-action="refresh"]');
      pending[1]!({ ok: false, json: async () => ({ error: 'MI is not reachable.' }) });
      await flush();

      expect(document.querySelector('#content .ve-values-detail input')).toBeNull();

      dom.close();
    });

    // The error banner re-rendered the tab, and the textarea was made again from the last loaded
    // rows: the whole draft was gone for one missing bracket.
    it('keeps a values JSON draft that is not valid when Save refuses it', async () => {
      const { dom, pending } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values&mode=json`);

      pending[0]!(valuesResponse('initial'));
      await flush();

      const draft = '[{"name":"title","value":"typed but broken"';

      enter('#values-raw-editor', draft);
      click('#save-btn');

      expect(banner()).toContain('Raw JSON is not valid');
      expect(find<HTMLTextAreaElement>('#values-raw-editor').value).toBe(draft);

      dom.close();
    });

    // While a save's PUT ran, Save stayed on: a second one diffed against the baseline the first
    // was about to replace, and sent a second full replacement.
    it('turns Save off while a save and its reload run', async () => {
      const { dom, pending, fetch } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);

      pending[0]!(valuesResponse('initial'));
      await flush();

      enter('#content .ve-values-detail input', 'edited');
      click('#save-btn');
      click('.ve-modal-ok');

      expect(find<HTMLButtonElement>('#save-btn').disabled).toBe(true);
      click('#save-btn');
      expect(document.querySelector('.ve-modal-diff')).toBeNull();

      pending[1]!({ ok: true, json: async () => ({ ok: true, warnings: [] }) });
      await flush();
      pending[2]!(valuesResponse('edited'));
      await flush();

      expect(find<HTMLButtonElement>('#save-btn').disabled).toBe(false);
      const calls = fetch.mock.calls as unknown as Array<[string, RequestInit | undefined]>;

      expect(calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);

      dom.close();
    });

    // A save that ended with newer edits left the baseline as it was before the save: the next
    // diff showed the lines just saved as changes again.
    it('compares the next save with what the last one saved, also with newer edits', async () => {
      const { dom, pending } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);

      pending[0]!(valuesResponse('initial'));
      await flush();

      const input = () => find<HTMLInputElement>('#content .ve-values-detail input');

      enter(input(), 'submitted');
      click('#save-btn');
      click('.ve-modal-ok');
      enter(input(), 'newer');
      pending[1]!({ ok: true, json: async () => ({ ok: true, warnings: [] }) });
      await flush();

      expect(banner()).toContain('Newer edits remain unsaved.');

      click('#save-btn');

      const removed = Array.from(document.querySelectorAll('.ve-diff-line.is-remove')).map((el) => el.textContent);

      expect(removed.join('\n')).toContain('submitted');
      expect(removed.join('\n')).not.toContain('initial');

      dom.close();
    });

    const schemaNames = () =>
      Array.from(document.querySelectorAll<HTMLInputElement>('tr.schema-row .col-name input')).map((i) => i.value);

    // "Discard" on a tab switch only cleared the dirty flag: back on the tab the edited rows showed,
    // and went out with the next Save.
    it('throws a value edit away when it is discarded on a tab switch', async () => {
      const { dom, pending } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);

      pending[0]!(valuesResponse('initial'));
      await flush();

      enter('#content .ve-values-detail input', 'edited');
      click('#tab-schema');
      click('.ve-modal-ok');
      click('#tab-values');

      expect(find<HTMLInputElement>('#content .ve-values-detail input').value).toBe('initial');

      dom.close();
    });

    // A save that ended with newer edits has no reload: a discard then put the schema back as it was
    // before that save, and a failed reload left it so, for the next Save to write.
    it('puts the schema back as the last save wrote it, also with newer edits', async () => {
      const { dom, pending, fetch } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=schema`);
      const tags = [{ name: 'a', tag_source: 'static', tag_type: 'text', additional_options: '' }];

      pending[0]!({ ok: true, json: async () => ({ exists: true, raw: JSON.stringify({ tags }), schema: { tags } }) });
      await flush();

      const nameInput = 'tr.schema-row[data-row-index="0"] .col-name input';

      enter(nameInput, 'submitted');
      click('#save-btn');
      click('.ve-modal-ok');
      enter(nameInput, 'newer');
      pending[1]!({ ok: true, json: async () => ({ ok: true, warnings: [] }) });
      await flush();

      expect(banner()).toContain('Newer edits remain unsaved.');

      click('#tab-values');
      click('.ve-modal-ok');
      fetch.mockRejectedValue(new Error('network down'));
      click('#tab-schema');

      expect(schemaNames()).toEqual(['submitted']);

      await new Promise((resolve) => setTimeout(resolve, 250));

      expect(schemaNames()).toEqual(['submitted']);

      dom.close();
    });

    // The save sent the table's rows themselves: typed while the PUT ran, the newer value became
    // the saved baseline, and JSON mode no longer flagged it as changed.
    it('records what was saved, not what was typed while the save ran', async () => {
      const { dom, pending } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);

      pending[0]!({
        ok: true,
        json: async () => ({
          schema: { tags: [{ name: 'title', tag_type: 'text' }] },
          live: [],
          combined: [{ name: 'title', value: 'initial' }],
        }),
      });
      await flush();

      const field = () =>
        find<HTMLInputElement>('#content .ve-values-detail textarea, #content .ve-values-detail input');

      enter(field(), 'submitted');
      click('#save-btn');
      click('.ve-modal-ok');
      enter(field(), 'newer');
      pending[1]!({ ok: true, json: async () => ({ ok: true, warnings: [] }) });
      await flush();

      expect(banner()).toContain('Newer edits remain unsaved.');

      click('[data-action="toggle-values-raw-mode"]');

      expect(find('.ve-json-issues').textContent).toContain('title');

      dom.close();
    });

    // The JSON issues bar worked out while the PUT ran compared with the old values, and stayed:
    // the value just saved was flagged as changed until the next keystroke.
    it('works the JSON issues out again once the save has recorded what it saved', async () => {
      const { dom, pending } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values&mode=json`);

      pending[0]!({
        ok: true,
        json: async () => ({
          schema: { tags: [{ name: 'title', tag_type: 'text' }] },
          live: [],
          combined: [{ name: 'title', value: 'initial' }],
        }),
      });
      await flush();

      enter('#values-raw-editor', '[{"name":"title","value":"submitted"}]');
      click('#save-btn');
      click('.ve-modal-ok');
      // A newer edit while the PUT runs: the bar is worked out against "initial".
      enter('#values-raw-editor', '[{"name":"title","value":"submitted"} ]');
      await new Promise((resolve) => setTimeout(resolve, 350));

      expect(find('#values-raw-issues').textContent).toContain('title');

      pending[1]!({ ok: true, json: async () => ({ ok: true, warnings: [] }) });
      await flush();

      expect(banner()).toContain('Newer edits remain unsaved.');
      expect(find('#values-raw-issues').textContent).not.toContain('title');

      dom.close();
    });

    // additional_options text that isn't JSON was kept as a string; raw mode serialized it as a
    // valid JSON string, and the rows it made back were no longer marked: `{bad` was saved.
    it('keeps raw mode closed while an additional_options text is not JSON', async () => {
      const { dom, pending } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=schema`);

      pending[0]!(schemaResponse);
      await flush();

      enter('#ao-raw-0', '{bad');
      click('[data-action="toggle-raw-mode"]');

      expect(banner()).toContain('additional_options must be valid JSON for "a"');
      expect(document.querySelector('#raw-editor')).toBeNull();
      expect(find<HTMLTextAreaElement>('#ao-raw-0').value).toBe('{bad');

      dom.close();
    });

    // The keys were heard on the overlay only: a click on the diff's text put the focus on <body>,
    // and Escape did nothing; Tab left the dialog for the page behind it.
    it("hears the diff dialog's keys with the focus outside it, and keeps Tab inside", async () => {
      const { dom, pending } = openWithPendingFetches(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);

      pending[0]!(valuesResponse('initial'));
      await flush();

      enter('#content .ve-values-detail input', 'edited');
      click('#save-btn');

      const ok = find<HTMLButtonElement>('.ve-modal-ok');

      expect(document.activeElement).toBe(ok);

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(find('.ve-modal-close'));

      (document.activeElement as HTMLElement).blur();
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

      expect(document.querySelector('.ve-modal-diff')).toBeNull();

      dom.close();
    });
  });

  describe('client: values tab controls', () => {
    async function openValues(tags: unknown[], combined: { name: string; value: string }[]) {
      const dom = openEditorPage(`http://localhost${VARIABLES_EDITOR_PATH}?tab=values`);
      const fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ schema: { tags }, live: combined, combined, local: combined }),
      });

      vi.stubGlobal('fetch', fetch);
      dom.start();
      await flush();

      return { dom, fetch };
    }

    /** The values the editor would save, read from its raw JSON view. */
    const rawValues = () => {
      click('[data-action="toggle-values-raw-mode"]');

      return JSON.parse(find<HTMLTextAreaElement>('#values-raw-editor').value) as { name: string; value: unknown }[];
    };

    const options = [{ id: 'us', text: 'USA' }, 'Canada', { id: 'mx', text: 'Mexico' }];

    it('picks an option of a select from its list, which shows while the input has the focus', async () => {
      const { dom } = await openValues(
        [{ name: 'Country', tag_type: 'select', tag_source: 'static', additional_options: options }],
        [{ name: 'Country', value: '' }],
      );
      const input = find<HTMLInputElement>('.ve-combo-input');
      const list = find('#combo-list-0');

      expect(list.style.display).toBe('none');

      input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));

      expect(list.style.display).toBe('');

      enter(input, 'mex');

      expect(Array.from(list.children).map((o) => (o as HTMLElement).style.display)).toEqual(['none', 'none', '']);

      const pick = new MouseEvent('mousedown', { bubbles: true, cancelable: true });

      list.children[2].dispatchEvent(pick);

      // Picked on mousedown, its default prevented so the input keeps the focus until then.
      expect(pick.defaultPrevented).toBe(true);
      expect(input.value).toBe('mx');
      expect(list.style.display).toBe('none');
      expect(rawValues()).toEqual([{ name: 'Country', value: 'mx' }]);

      dom.close();
    });

    // A null among the options (hand-edited JSON) threw while the tab rendered: it stayed on the
    // loading skeleton, with nothing on the page to say why.
    it('shows the tab when an option list holds a null', async () => {
      const tags = [
        { name: 'Country', tag_type: 'select', tag_source: 'static', additional_options: [null, 'Canada', 7] },
        {
          name: 'Rows',
          tag_type: 'list',
          tag_source: 'static',
          additional_options: [null, { name: 'kind', type: 'select', options: [null, 'a'] }],
        },
      ];
      const { dom } = await openValues(tags, [
        { name: 'Country', value: '' },
        { name: 'Rows', value: JSON.stringify([{ kind: 'a' }]) },
      ]);

      expect(document.querySelector('.ve-skeleton')).toBeNull();
      expect(Array.from(find('#combo-list-0').children).map((o) => o.textContent)).toEqual(['Canada', '7']);

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({ exists: true, raw: JSON.stringify({ tags }), schema: { tags } }),
        }),
      );
      click('#tab-schema');
      // The tab loads after a short debounce.
      await new Promise((resolve) => setTimeout(resolve, 250));

      expect(document.querySelector('.ve-skeleton')).toBeNull();
      expect(find<HTMLInputElement>('[data-action="list-column-options"]').value).toBe('a');

      dom.close();
    });

    it('adds and removes the chips of a multiselect', async () => {
      const { dom } = await openValues(
        [{ name: 'Countries', tag_type: 'multiselect', tag_source: 'static', additional_options: options }],
        [{ name: 'Countries', value: 'us' }],
      );
      const pick = (text: string) =>
        Array.from(document.querySelectorAll('.ve-combo-option'))
          .find((o) => (o as HTMLElement).dataset.text === text)!
          .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));

      pick('Canada');
      pick('Mexico');
      pick('Canada');

      const chips = () => Array.from(document.querySelectorAll<HTMLElement>('.ve-chip')).map((c) => c.dataset.id);

      expect(chips()).toEqual(['us', 'Canada', 'mx']);

      const remove = find('.ve-chip[data-id="us"] button');
      const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });

      remove.dispatchEvent(press);
      click(remove);

      expect(press.defaultPrevented).toBe(true);
      expect(chips()).toEqual(['Canada', 'mx']);
      expect(rawValues()).toEqual([{ name: 'Countries', value: 'Canada,mx' }]);

      dom.close();
    });

    it('adds, edits and reorders the items of a list', async () => {
      const columns = [
        { name: 'label', type: 'textarea' },
        { name: 'kind', type: 'select', options: ['a', 'b'] },
      ];
      const { dom } = await openValues(
        [{ name: 'Rows', tag_type: 'list', tag_source: 'static', additional_options: columns }],
        [{ name: 'Rows', value: '[{"label":"first","kind":"a"}]' }],
      );

      click('[data-action="add-list-item"][data-index="0"]');
      enter('[data-action="list-item-field"][data-item="1"][data-column="label"]', 'second');
      enter('[data-action="list-item-select"][data-item="1"][data-column="kind"]', 'b', 'change');

      const items = () => document.querySelectorAll<HTMLElement>('.ve-values-list-item');

      drag(items()[1].querySelector('.ve-values-list-item-handle')!, 'dragstart');
      drag(items()[0], 'dragover');
      drag(items()[0], 'drop');

      expect(rawValues()).toEqual([
        {
          name: 'Rows',
          value: [
            { label: 'second', kind: 'b' },
            { label: 'first', kind: 'a' },
          ],
        },
      ]);

      dom.close();
    });

    // A single select showed its first option for an item without a value, and picking that option
    // changed nothing: the item was saved with "" while the editor showed "a".
    it("shows a list item's select as empty, or with its own value, when it holds no option", async () => {
      const columns = [{ name: 'kind', type: 'select', options: ['a', 'b'] }];
      const { dom } = await openValues(
        [{ name: 'Rows', tag_type: 'list', tag_source: 'static', additional_options: columns }],
        [{ name: 'Rows', value: '[{"label":"no kind"},{"kind":"old"}]' }],
      );
      const select = (item: number) =>
        document.querySelector<HTMLSelectElement>(
          `[data-action="list-item-select"][data-item="${item}"][data-column="kind"]`,
        )!;

      expect(select(0).value).toBe('');
      expect(select(1).value).toBe('old');
      expect(select(1).selectedOptions[0]!.textContent).toBe('old (not an option)');

      enter('[data-action="list-item-select"][data-item="0"][data-column="kind"]', 'a', 'change');

      expect(rawValues()).toEqual([{ name: 'Rows', value: [{ label: 'no kind', kind: 'a' }, { kind: 'old' }] }]);

      dom.close();
    });

    it('removes an item of a list, of objects and of plain strings', async () => {
      const { dom } = await openValues(
        [
          {
            name: 'Rows',
            tag_type: 'list',
            tag_source: 'static',
            additional_options: [{ name: 'label', type: 'text' }],
          },
          { name: 'Names', tag_type: 'list', tag_source: 'static', additional_options: '' },
        ],
        [
          { name: 'Rows', value: '[{"label":"first"},{"label":"second"},{"label":"third"}]' },
          { name: 'Names', value: '["ann","bob"]' },
        ],
      );

      click('[data-action="remove-list-item"][data-index="0"][data-item="1"]');

      expect(document.querySelectorAll('.ve-values-list-item[data-value-index="0"]')).toHaveLength(2);

      click('[data-action="select-value-row"][data-value-index="1"]');
      click('[data-action="remove-list-item"][data-index="1"][data-item="0"]');

      expect(rawValues()).toEqual([
        { name: 'Rows', value: [{ label: 'first' }, { label: 'third' }] },
        { name: 'Names', value: ['bob'] },
      ]);

      dom.close();
    });

    it('sets a boolean from its checkbox', async () => {
      const { dom } = await openValues([{ name: 'On', tag_type: 'boolean' }], [{ name: 'On', value: 'false' }]);
      const box = find<HTMLInputElement>('[data-action="value-boolean"]');

      box.checked = true;
      box.dispatchEvent(new Event('change', { bubbles: true }));

      expect(rawValues()).toEqual([{ name: 'On', value: 'true' }]);

      dom.close();
    });

    // Any Enter on the dialog confirmed it: with the focus on Cancel (Shift+Tab from OK), Enter
    // deleted the row, or saved in the diff dialog.
    it('leaves Enter on a focused button to that button', async () => {
      const { dom } = await openValues(
        [{ name: 'a' }, { name: 'b' }],
        [
          { name: 'a', value: '1' },
          { name: 'b', value: '2' },
        ],
      );

      click('[data-action="remove-value-row"][data-index="0"]');

      const cancel = find('.ve-modal-cancel');

      cancel.focus();
      cancel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

      expect(document.querySelector('.ve-modal-overlay')).not.toBeNull();

      find('.ve-modal-overlay').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

      expect(document.querySelector('.ve-modal-overlay')).toBeNull();
      expect(rawValues()).toEqual([{ name: 'b', value: '2' }]);

      dom.close();
    });

    // A second row of a name MI already holds a value for: one of the two was lost on save.
    it('refuses a variable name that is in the list already, trimmed', async () => {
      const { dom } = await openValues([{ name: 'a' }], [{ name: 'a', value: '1' }]);

      click('[data-action="add-value-row"]');
      enter('.ve-modal-input', ' a ');
      click('.ve-modal-ok');

      expect(banner()).toContain('A variable named "a" is in the list already.');

      click('[data-action="add-value-row"]');
      enter('.ve-modal-input', ' b ');
      click('.ve-modal-ok');

      expect(rawValues()).toEqual([
        { name: 'a', value: '1' },
        { name: 'b', value: '' },
      ]);

      dom.close();
    });

    it('names a page without a name on MI by its internal name', async () => {
      const { dom, fetch } = await openValues([{ name: 'Region' }], [{ name: 'Region', value: 'EMEA' }]);

      fetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ pages: [{ id: 7, name: null, internal_name: 'sales-eu', sameTemplate: true }] }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ importable: [{ name: 'Region', sourceValue: 'US', tagType: 'text' }], skipped: [] }),
        });

      click('[data-action="open-import-modal"]');
      await flush();

      expect(find('[data-page-id="7"] .ve-import-page-name').textContent).toBe('sales-eu');

      click('[data-page-id="7"]');
      await flush();

      expect(find('#ve-import-overlay .ve-modal-title').textContent).toBe('Import values from "sales-eu"');

      dom.close();
    });

    it('imports the values picked from another page', async () => {
      const { dom, fetch } = await openValues(
        [{ name: 'Region' }, { name: 'Limit' }],
        [
          { name: 'Region', value: 'EMEA' },
          { name: 'Limit', value: '50' },
        ],
      );

      fetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            pages: [
              { id: 7, name: 'Sales "EU"', internal_name: 'sales-eu', sameTemplate: true },
              { id: 8, name: 'Other', internal_name: 'other', sameTemplate: false },
            ],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            importable: [
              { name: 'Region', sourceValue: 'US', tagType: 'text' },
              { name: 'Limit', sourceValue: '10', tagType: 'text' },
            ],
            skipped: [],
          }),
        });

      click('[data-action="open-import-modal"]');
      await flush();

      expect(fetch).toHaveBeenLastCalledWith('/@api/variables/pages');

      enter('#ve-import-filter', 'sales');

      expect(find('[data-page-id="8"]').style.display).toBe('none');

      click('[data-page-id="7"]');
      await flush();

      expect(fetch).toHaveBeenLastCalledWith('/@api/variables/import-plan/7');
      expect(find('#ve-import-overlay .ve-modal-title').textContent).toBe('Import values from "Sales "EU""');

      const limit = find<HTMLInputElement>('.ve-import-check[data-index="1"]');

      limit.checked = false;
      limit.dispatchEvent(new Event('change', { bubbles: true }));

      expect(find('#ve-import-count').textContent).toBe('1 of 2 selected');
      expect(find<HTMLInputElement>('#ve-import-select-all').checked).toBe(false);

      click('#ve-import-apply-btn');

      expect(document.getElementById('ve-import-overlay')).toBeNull();
      expect(banner()).toContain('Imported 1 of 2 variable(s) from "Sales "EU"". Save to apply.');
      expect(rawValues()).toEqual([
        { name: 'Region', value: 'US' },
        { name: 'Limit', value: '50' },
      ]);

      dom.close();
    });
  });
});
