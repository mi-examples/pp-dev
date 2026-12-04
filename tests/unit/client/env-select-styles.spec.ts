// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { compile } from 'sass';

/**
 * The dev panel's MI environment list (PP-4840). The browser draws its open list in the page's color
 * scheme: with `color: initial` on the options, a dark panel on a light page opened a light list (and
 * the other way round), whatever theme the panel was in.
 */
describe('dev panel environment list styles', () => {
  beforeAll(() => {
    const { css } = compile(path.resolve(__dirname, '../../../src/client/assets/css/client.scss'));

    document.head.innerHTML = `<style>${css}</style>`;
    document.body.innerHTML =
      '<div class="pp-dev-info-namespace pp-dev-info">' +
      '<select class="pp-dev-info__env-select" id="env"><option id="option">staging</option></select>' +
      '</div>';
  });

  afterEach(() => {
    document.documentElement.removeAttribute('data-pp-dev-theme');
  });

  const select = () => getComputedStyle(document.getElementById('env')!);
  const option = () => getComputedStyle(document.getElementById('option')!);

  it('opens the list in the color scheme of the theme picked in the panel', () => {
    expect(select().colorScheme).toBe('light');

    document.documentElement.setAttribute('data-pp-dev-theme', 'dark');
    expect(select().colorScheme).toBe('dark');

    document.documentElement.setAttribute('data-pp-dev-theme', 'light');
    expect(select().colorScheme).toBe('light');
  });

  it("gives the options the panel's colors, not the page's", () => {
    expect(option().color).toBe('var(--pp-dev-info-color-dark)');
    expect(option().backgroundColor).toBe('var(--pp-dev-info-color-white)');
  });
});
