// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { compile } from 'sass';

/**
 * The Settings and Users popovers of the dev panel. In a short window (DevTools docked below) the
 * settings popover, about 450px tall, started above the top of the screen: its title, Position and
 * Auto-hide could not be reached.
 */
describe('dev panel popover styles', () => {
  beforeAll(() => {
    const { css } = compile(path.resolve(__dirname, '../../../src/client/assets/css/client.scss'));

    document.head.innerHTML = `<style>${css}</style>`;
    document.body.innerHTML =
      '<div class="pp-dev-info-namespace pp-dev-info pp-dev-info--bottom-right">' +
      '<div class="pp-dev-info__settings" id="settings"></div>' +
      '<div class="pp-dev-info__settings pp-dev-info__users" id="users"></div>' +
      '</div>';
  });

  it.each(['settings', 'users'])('keeps the %s popover within the window, scrolling what does not fit', (id) => {
    const style = getComputedStyle(document.getElementById(id)!);

    // The panel's 32px, the 8px gap and 8px to the far edge.
    expect(style.maxHeight).toBe(`${window.innerHeight - 48}px`);
    expect(style.overflowY).toBe('auto');
  });
});
