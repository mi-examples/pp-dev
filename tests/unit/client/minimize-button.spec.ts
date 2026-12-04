// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { initMinimizeButton } from '../../../src/client/minimize-button.js';
import { createPanelStateController } from '../../../src/client/panel-state.js';

// The panel's real markup, its EJS tags (conditions, values) dropped: every control there is.
const PANEL_HTML = fs
  .readFileSync(path.resolve(__dirname, '../../../src/client/index.html'), 'utf-8')
  .replace(/\{%[\s\S]*?%\}/g, '');

/**
 * The minimize button was a `div` the keyboard could not reach (no role, no tabindex, no keys), and
 * the controls of the minimized panel stayed in the tab order.
 */
describe('the minimize button', () => {
  function makePanel(autoHide = false) {
    document.body.innerHTML = PANEL_HTML;

    const $panel = document.querySelector<HTMLElement>('.pp-dev-info')!;

    Object.assign($panel.dataset, { position: 'bottom-right', autoHide: String(autoHide), hidden: 'false' });

    const controller = createPanelStateController($panel);

    initMinimizeButton($panel, controller);

    return { $panel, controller, $button: $panel.querySelector<HTMLElement>('.pp-dev-info__wrap-btn')! };
  }

  // What Tab reaches: jsdom has no `inert`, so what is under the attribute is left out here.
  const reachable = ($panel: HTMLElement) =>
    Array.from($panel.querySelectorAll<HTMLElement>('a[href], button, input, select, [tabindex="0"]')).filter(
      ($el) => !$el.closest('[inert]'),
    );

  const key = ($el: HTMLElement, name: string) => {
    const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });

    $el.dispatchEvent(event);

    return event;
  };

  beforeEach(() => {
    localStorage.clear();
  });

  it('is a button the keyboard reaches', () => {
    const { $button } = makePanel();

    // The fixture is the markup, no template tag left in it.
    expect(document.body.innerHTML).not.toContain('{%');
    expect($button.getAttribute('role')).toBe('button');
    expect($button.tabIndex).toBe(0);
    expect($button.getAttribute('aria-label')).toBe('Minimize');
    expect($button.getAttribute('aria-expanded')).toBe('true');
  });

  it.each(['Enter', ' '])('minimizes and restores the panel with %j', (name) => {
    const { $panel, $button } = makePanel();
    const $sync = $panel.querySelector('#sync-template');

    expect(reachable($panel)).toContain($sync);

    expect(key($button, name).defaultPrevented).toBe(true);
    expect($panel.classList.contains('closed')).toBe(true);
    expect($button.getAttribute('aria-expanded')).toBe('false');
    expect($button.getAttribute('aria-label')).toBe('Restore panel');
    // Out of the tab order while minimized: the Sync, Users and Settings buttons too, which sit
    // outside the panel's content.
    expect(reachable($panel)).toEqual([$button]);

    key($button, name);

    expect($panel.classList.contains('closed')).toBe(false);
    expect(reachable($panel)).toContain($sync);
  });

  it('opens minimized as it was left, its controls out of the tab order', () => {
    localStorage.setItem('pp-dev-info-closed', 'true');

    const { $panel, $button } = makePanel();

    expect($panel.classList.contains('closed')).toBe(true);
    expect($button.getAttribute('aria-expanded')).toBe('false');
    expect(reachable($panel)).toEqual([$button]);
  });

  it('pins the panel in auto-hide mode', () => {
    const { controller, $button } = makePanel(true);

    expect($button.getAttribute('aria-label')).toBe('Pin panel');

    key($button, 'Enter');

    expect(controller.getState().autoHide).toBe(false);
    expect($button.getAttribute('aria-label')).toBe('Minimize');
  });
});
