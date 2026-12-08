// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { esc, fileExt, syntaxHighlightJson } from '../../../src/client/request-inspector/format.js';
import {
  renderBodySectionHtml,
  renderListHtml,
  type RequestEntry,
  type RequestSummary,
} from '../../../src/client/request-inspector/render.js';
import { startInspector } from '../../../src/client/request-inspector/inspector.js';

/**
 * The Request Inspector page used to be a template literal: its script ran from inline `onclick`
 * handlers calling functions put on `window`, and the tests could only reach a helper by cutting
 * it out of the generated page and evaluating it. These import the modules instead.
 */

const pageHtml = fs.readFileSync(
  path.resolve(__dirname, '../../../src/client/request-inspector/request-inspector.html'),
  'utf-8',
);

const b64 = (text: string) => Buffer.from(text).toString('base64');

const summaries: RequestSummary[] = [
  { id: '1', method: 'GET', url: '/data/page/1', statusCode: 200, duration: 12, responseSize: 2048, source: 'proxy' },
  { id: '2', method: 'POST', url: '/@api/users', statusCode: 500, duration: 1500, source: 'local', user: 'qa' },
];

const entry: RequestEntry = {
  ...summaries[0]!,
  timestamp: Date.UTC(2026, 9, 29, 10),
  requestHeaders: { accept: 'application/json', 'x-list': ['a', 'b'] },
  requestBody: null,
  requestBodySize: 0,
  requestBodyTruncated: false,
  requestContentType: '',
  responseHeaders: { 'content-type': 'application/json' },
  responseBody: b64('{"ok":true}'),
  responseBodySize: 11,
  responseBodyTruncated: false,
  responseContentType: 'application/json',
};

describe('Request Inspector rendering', () => {
  it('escapes invalid JSON instead of highlighting it', () => {
    const rendered = syntaxHighlightJson('</pre><img src=x onerror=alert(1)>');

    expect(rendered).toBe('&lt;/pre&gt;&lt;img src=x onerror=alert(1)&gt;');
  });

  it('highlights valid JSON', () => {
    expect(syntaxHighlightJson('{"a":1,"b":null}')).toBe(
      '{\n  <span class="body-json-key">&quot;a&quot;:</span> <span class="body-json-num">1</span>,\n' +
        '  <span class="body-json-key">&quot;b&quot;:</span> <span class="body-json-null">null</span>\n}',
    );
  });

  it('lists requests with their id for the click handler, and no inline handlers', () => {
    const html = renderListHtml([{ ...summaries[0]!, url: '/x?a="<b>"' }], '1');

    expect(html).toContain('data-id="1"');
    expect(html).toContain('req-item src-proxy selected');
    expect(html).toContain('/x?a=&quot;&lt;b&gt;&quot;');
    expect(html).not.toMatch(/\son[a-z]+=/);
  });

  it("names a body section's buttons by what they do", () => {
    const html = renderBodySectionHtml('Response Body', b64('{}'), 'application/json', false, 2, 'response', 1024);

    expect(html).toContain('data-action="copy-body" data-type="response"');
    expect(html).toContain('data-action="save-body" data-type="response"');
    expect(html).toContain('data-action="toggle-section"');
  });

  // XML was offered for copying as text and shown as "Binary data"; an SVG is shown as an image
  // and offered as text, like any XML.
  it.each(['application/xml', 'application/rss+xml', 'text/xml'])('shows an %s body as text', (type) => {
    const html = renderBodySectionHtml('Response Body', b64('<a/>'), type, false, 4, 'response', 1024);

    expect(html).toContain('<pre class="body-content">&lt;a/&gt;</pre>');
    expect(html).toContain('data-action="copy-body"');
  });

  // The Office types name XML too (`application/vnd.openxmlformats-…`), and are ZIP archives.
  it('keeps an Office document binary', () => {
    const type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const html = renderBodySectionHtml('Response Body', b64('PK\u0003\u0004'), type, false, 4, 'response', 1024);

    expect(html).toContain('Binary data');
    expect(html).not.toContain('data-action="copy-body"');
    expect(html).toContain('data-action="save-body"');
  });

  it('shows an SVG as an image, and offers its text', () => {
    const html = renderBodySectionHtml('Response Body', b64('<svg/>'), 'image/svg+xml', false, 6, 'response', 1024);

    expect(html).toContain('<img class="body-image"');
    expect(html).toContain('data-action="copy-body"');
  });

  it('notes a body over the capture limit', () => {
    expect(renderBodySectionHtml('Request Body', null, 'text/plain', true, 99, 'request', 10 * 1024 * 1024)).toContain(
      'larger than the capture limit (10.0 MB)',
    );
  });

  it('names saved bodies by their content type', () => {
    expect(fileExt('application/json; charset=utf-8')).toBe('json');
    expect(fileExt(undefined)).toBe('bin');
    expect(esc('"<&>')).toBe('&quot;&lt;&amp;&gt;');
  });
});

describe('Request Inspector page', () => {
  let stop: () => void;
  let fetchMock: ReturnType<typeof vi.fn>;
  let writeText: ReturnType<typeof vi.fn>;

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const click = (el: Element | null) => (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
  const $ = (selector: string) => document.querySelector(selector);

  beforeEach(async () => {
    const body = /<body[^>]*>([\s\S]*)<\/body>/.exec(pageHtml)![1]!;

    document.body.innerHTML = body;
    document.body.dataset.captureLimit = '2048';
    localStorage.clear();
    document.documentElement.removeAttribute('data-pp-dev-theme');

    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        return new Response('{"ok":true}');
      }

      if (url === '/@api/requests') {
        return new Response(JSON.stringify({ requests: summaries, total: 2, memoryUsage: 512, maxMemory: 1024 }));
      }

      // Filtered on the server, which keeps more than it lists unfiltered: an older request, '0'.
      if (url.startsWith('/@api/requests?')) {
        const query = new URLSearchParams(url.split('?')[1]);
        const search = query.get('search') ?? '';
        const method = query.get('method') ?? '';
        const kept = [{ ...summaries[0]!, id: '0', url: '/old/report', user: 'alice' }, ...summaries];

        return new Response(
          JSON.stringify({
            requests: kept.filter((r) => r.url.includes(search) && (!method || r.method === method)),
            total: 3,
            memoryUsage: 512,
            maxMemory: 1024,
          }),
        );
      }

      return new Response(JSON.stringify(entry));
    });
    vi.stubGlobal('fetch', fetchMock);
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    stop = startInspector({ pollIntervalMs: 60_000 });
    await flush();
  });

  afterEach(() => {
    stop();
    vi.unstubAllGlobals();
  });

  it('lists the requests and the stats', () => {
    expect(document.querySelectorAll('.req-item')).toHaveLength(2);
    expect($('#req-count')!.textContent).toBe('2 requests');
    expect($('#mem-text')!.textContent).toBe('512 B / 1.0 KB');
    // A request was sent as a saved user, so the user filter shows.
    expect(($('#user-select') as HTMLSelectElement).style.display).toBe('');
  });

  it('filters the list', () => {
    const search = $('#search-input') as HTMLInputElement;

    search.value = '@api';
    search.dispatchEvent(new Event('input', { bubbles: true }));

    expect(Array.from(document.querySelectorAll('.req-item')).map((el) => (el as HTMLElement).dataset.id)).toEqual([
      '2',
    ]);

    const user = $('#user-select') as HTMLSelectElement;

    search.value = '';
    user.value = '@original';
    user.dispatchEvent(new Event('change', { bubbles: true }));

    expect(Array.from(document.querySelectorAll('.req-item')).map((el) => (el as HTMLElement).dataset.id)).toEqual([
      '1',
    ]);
  });

  // A URL only another user requested: the filtered list, which has no request of the user picked,
  // rebuilt the user filter from its own requests, dropped the pick and listed the other user's.
  it('keeps the user picked when a URL filter lists none of its requests', async () => {
    const user = $('#user-select') as HTMLSelectElement;
    const search = $('#search-input') as HTMLInputElement;

    user.value = 'qa';
    user.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    search.value = '/data';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();

    expect(user.value).toBe('qa');
    expect(document.querySelectorAll('.req-item')).toHaveLength(0);
  });

  it('finds a request older than the latest ones listed, filtering on the server', async () => {
    const search = $('#search-input') as HTMLInputElement;

    search.value = '/old';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();

    expect(fetchMock).toHaveBeenCalledWith('/@api/requests?search=%2Fold');
    expect(Array.from(document.querySelectorAll('.req-item')).map((el) => (el as HTMLElement).dataset.id)).toEqual([
      '0',
    ]);
  });

  // The user filter was left as the latest requests had it during a search: alice, found only among
  // older ones, could not be picked.
  it('offers the users of the older requests a search finds, dropping none', async () => {
    const user = $('#user-select') as HTMLSelectElement;
    const search = $('#search-input') as HTMLInputElement;
    const options = () => Array.from(user.options).map((o) => o.value);

    user.value = 'qa';
    user.dispatchEvent(new Event('change', { bubbles: true }));
    search.value = '/old';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();

    expect(options()).toEqual(['', '@original', 'alice', 'qa']);
    expect(user.value).toBe('qa');

    user.value = 'alice';
    user.dispatchEvent(new Event('change', { bubbles: true }));

    expect(Array.from(document.querySelectorAll('.req-item')).map((el) => (el as HTMLElement).dataset.id)).toEqual([
      '0',
    ]);
  });

  // The request a search found older than the latest listed unfiltered: clearing the search took it for
  // deleted, and closed it.
  it('keeps showing a request a search found once the search is cleared', async () => {
    const search = $('#search-input') as HTMLInputElement;
    const detail = $('#detail-panel') as HTMLElement;
    let kept = 3;
    const filtered = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;

    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url === '/@api/requests'
        ? new Response(JSON.stringify({ requests: summaries, total: kept, memoryUsage: 512, maxMemory: 1024 }))
        : filtered(url, init),
    );

    search.value = '/old';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    click($('.req-item[data-id="0"] .req-url'));
    await flush();
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();

    expect(detail.style.display).toBe('flex');

    // Gone once the list holds every request kept, and not it.
    kept = 2;
    $('#method-select')!.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    expect(detail.style.display).toBe('none');
  });

  // The method, status and source filters all read "All", with nothing naming them.
  it('names its filters', () => {
    const named = ['#method-select', '#status-select', '#source-select', '#user-select'].map((id) => {
      const select = $(id) as HTMLSelectElement;

      return [select.getAttribute('aria-label'), select.options[0]!.textContent];
    });

    expect(named).toEqual([
      ['Method', 'All methods'],
      ['Status', 'All statuses'],
      ['Source', 'All sources'],
      ['User', 'All users'],
    ]);
  });

  // The rows were plain divs the keyboard could not reach or pick.
  it.each(['Enter', ' '])('shows a request picked with %j from its row, keeping the focus on it', async (key) => {
    const row = () => $('.req-item[data-id="1"]') as HTMLElement;

    expect([row().getAttribute('role'), row().tabIndex]).toEqual(['button', 0]);

    row().focus();

    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });

    row().dispatchEvent(event);
    await flush();

    expect(event.defaultPrevented).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('/@api/requests/1');
    expect(row().getAttribute('aria-current')).toBe('true');
    // The list was drawn again to mark the row, and the focus stayed on it.
    expect(document.activeElement).toBe(row());
  });

  // Each poll drew the list again, the same rows included: the row with the focus was a new element
  // every two seconds, announced again by a screen reader.
  it('leaves the rows alone when a refresh brings nothing new', async () => {
    const row = $('.req-item[data-id="1"]') as HTMLElement;

    row.focus();
    $('#method-select')!.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect($('.req-item[data-id="1"]')).toBe(row);
    expect(document.activeElement).toBe(row);
  });

  it('shows a request when its row is clicked', async () => {
    click($('.req-item[data-id="1"] .req-url'));
    await flush();

    expect(fetchMock).toHaveBeenCalledWith('/@api/requests/1');
    expect(($('#detail-panel') as HTMLElement).style.display).toBe('flex');
    expect($('#detail-url')!.textContent).toContain('/data/page/1');
    expect($('#detail-scroll .body-json-key')!.textContent).toBe('"ok":');
    expect($('.req-item[data-id="1"]')!.classList.contains('selected')).toBe(true);
  });

  // Click A, then B, with A's answer arriving last: A was shown under B's highlight, and Copy/Save
  // acted on A.
  it('shows the request clicked last, whichever answer comes first', async () => {
    let answerFirst: (() => void) | undefined;
    const second: RequestEntry = { ...entry, ...summaries[1]!, responseBody: b64('{"second":true}') };

    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/@api/requests') {
        return new Response(JSON.stringify({ requests: summaries, total: 2, memoryUsage: 512, maxMemory: 1024 }));
      }

      if (url === '/@api/requests/1') {
        await new Promise<void>((resolve) => {
          answerFirst = resolve;
        });

        return new Response(JSON.stringify(entry));
      }

      return new Response(JSON.stringify(second));
    });

    click($('.req-item[data-id="1"]'));
    click($('.req-item[data-id="2"]'));
    await flush();

    expect($('#detail-url')!.textContent).toContain('/@api/users');

    answerFirst!();
    await flush();

    expect($('#detail-url')!.textContent).toContain('/@api/users');
    expect($('.req-item.selected')!.getAttribute('data-id')).toBe('2');

    click($('[data-action="copy-body"][data-type="response"]'));

    expect(writeText).toHaveBeenCalledWith('{"second":true}');
  });

  it("collapses a section from its header, but not from the header's buttons", async () => {
    click($('.req-item[data-id="1"]'));
    await flush();

    const header = $('#detail-scroll .detail-section-hdr')!;

    click(header.querySelector('[data-action="copy-headers"]'));
    await flush();

    expect(writeText).toHaveBeenCalledWith('accept: application/json\nx-list: a, b');
    expect(header.nextElementSibling!.classList.contains('collapsed')).toBe(false);

    click(header.querySelector('.section-title'));

    expect(header.nextElementSibling!.classList.contains('collapsed')).toBe(true);
    expect(header.querySelector('.toggle')!.textContent).toBe('▸');
  });

  it('copies the URL and the response body', async () => {
    click($('.req-item[data-id="1"]'));
    await flush();
    click($('[data-action="copy-url"]'));
    click($('[data-action="copy-body"][data-type="response"]'));

    expect(writeText).toHaveBeenNthCalledWith(1, '/data/page/1');
    expect(writeText).toHaveBeenNthCalledWith(2, '{"ok":true}');
  });

  it('clears the requests', async () => {
    click($('[data-action="clear"]'));
    await flush();

    expect(fetchMock).toHaveBeenCalledWith('/@api/requests', { method: 'DELETE' });
    expect(document.querySelectorAll('.req-item')).toHaveLength(0);
    expect($('#req-count')!.textContent).toBe('0 requests');
  });

  // A dev server that is restarting answers nothing: the failure was an unhandled rejection, and an
  // error answer emptied the list here while the server kept every request.
  it.each([
    ['answers nothing', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['answers an error', () => Promise.resolve(new Response('{"error":"x"}', { status: 500 }))],
  ])('keeps the list when the dev server %s to Clear', async (_name, answer) => {
    fetchMock.mockImplementationOnce(answer);
    click($('[data-action="clear"]'));
    await flush();

    expect(fetchMock).toHaveBeenCalledWith('/@api/requests', { method: 'DELETE' });
    expect(document.querySelectorAll('.req-item')).toHaveLength(2);
  });

  it('switches the theme and remembers it', () => {
    click($('[data-theme-choice="dark"]'));

    expect(document.documentElement.getAttribute('data-pp-dev-theme')).toBe('dark');
    expect(localStorage.getItem('pp-dev-info-theme')).toBe('dark');
    expect($('[data-theme-choice="dark"]')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('stops listening once stopped', () => {
    stop();
    fetchMock.mockClear();
    click($('.req-item[data-id="1"]'));

    expect(fetchMock).not.toHaveBeenCalled();

    stop = () => {};
  });

  it('stops filtering once stopped', () => {
    stop();
    fetchMock.mockClear();

    const search = $('#search-input') as HTMLInputElement;

    search.value = '/old';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    search.dispatchEvent(new Event('change', { bubbles: true }));

    expect(fetchMock).not.toHaveBeenCalled();

    stop = () => {};
  });
});
