// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { initMinimizeButton } from '../../../src/client/minimize-button.js';
import { createPanelStateController } from '../../../src/client/panel-state.js';

/**
 * The minimize button was a `div` the keyboard could not reach (no role, no tabindex, no keys), and
 * the controls of the minimized panel stayed in the tab order.
 */
describe('the minimize button', () => {
  function makePanel(autoHide = false) {
    document.body.innerHTML = `
      <div class="pp-dev-info-namespace pp-dev-info" data-position="bottom-right" data-auto-hide="${autoHide}" data-hidden="false">
        <div class="pp-dev-info__wrap-btn"><svg></svg></div>
        <div class="pp-dev-info__drag-handle"></div>
        <div class="pp-dev-info__content"><button type="button">Sync</button></div>
      </div>`;

    const $panel = document.querySelector<HTMLElement>('.pp-dev-info')!;
    const controller = createPanelStateController($panel);

    initMinimizeButton($panel, controller);

    return { $panel, controller, $button: $panel.querySelector<HTMLElement>('.pp-dev-info__wrap-btn')! };
  }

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

    expect($button.getAttribute('role')).toBe('button');
    expect($button.tabIndex).toBe(0);
    expect($button.getAttribute('aria-label')).toBe('Minimize');
    expect($button.getAttribute('aria-expanded')).toBe('true');
  });

  it.each(['Enter', ' '])('minimizes and restores the panel with %j', (name) => {
    const { $panel, $button } = makePanel();
    const $content = $panel.querySelector<HTMLElement>('.pp-dev-info__content')!;

    expect(key($button, name).defaultPrevented).toBe(true);
    expect($panel.classList.contains('closed')).toBe(true);
    expect($button.getAttribute('aria-expanded')).toBe('false');
    expect($button.getAttribute('aria-label')).toBe('Restore panel');
    // Out of the tab order while minimized.
    expect($content.inert).toBe(true);
    expect($panel.querySelector<HTMLElement>('.pp-dev-info__drag-handle')!.inert).toBe(true);

    key($button, name);

    expect($panel.classList.contains('closed')).toBe(false);
    expect($content.inert).toBe(false);
  });

  it('opens minimized as it was left, its controls out of the tab order', () => {
    localStorage.setItem('pp-dev-info-closed', 'true');

    const { $panel, $button } = makePanel();

    expect($panel.classList.contains('closed')).toBe(true);
    expect($button.getAttribute('aria-expanded')).toBe('false');
    expect($panel.querySelector<HTMLElement>('.pp-dev-info__content')!.inert).toBe(true);
  });

  it('pins the panel in auto-hide mode', () => {
    const { controller, $button } = makePanel(true);

    expect($button.getAttribute('aria-label')).toBe('Pin panel');

    key($button, 'Enter');

    expect(controller.getState().autoHide).toBe(false);
    expect($button.getAttribute('aria-label')).toBe('Minimize');
  });
});
