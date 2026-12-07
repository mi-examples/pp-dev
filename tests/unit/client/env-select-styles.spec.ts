// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { compile } from 'sass';

/**
 * The dev panel's MI environment list (PP-4840). The browser draws its open list in the page's color
 * scheme: with `color: initial` on the options, a dark panel on a light page opened a light list (and
 * the other way round), whatever theme the panel was in.
 */
/**
 * jsdom applies no `@media` rule. A system in dark mode is the stylesheet with the rules of its
 * `prefers-color-scheme: dark` blocks taken out of them, in their place.
 */
function withDarkSystem(css: string): string {
  const query = '@media screen and (prefers-color-scheme: dark)';
  let out = '';
  let from = 0;

  for (let at = css.indexOf(query); at !== -1; at = css.indexOf(query, from)) {
    const open = css.indexOf('{', at);
    let depth = 1;
    let close = open + 1;

    for (; depth > 0; close += 1) {
      depth += css[close] === '{' ? 1 : css[close] === '}' ? -1 : 0;
    }

    out += css.slice(from, at) + css.slice(open + 1, close - 1);
    from = close;
  }

  return out + css.slice(from);
}

describe('dev panel environment list styles', () => {
  let css = '';

  const useStyles = (styles: string) => {
    document.head.innerHTML = `<style>${styles}</style>`;
  };

  beforeAll(() => {
    css = compile(path.resolve(__dirname, '../../../src/client/assets/css/client.scss')).css;

    useStyles(css);
    document.body.innerHTML =
      '<div class="pp-dev-info-namespace pp-dev-info">' +
      '<select class="pp-dev-info__env-select" id="env"><option id="option">staging</option></select>' +
      '</div>';
  });

  afterEach(() => {
    document.documentElement.removeAttribute('data-pp-dev-theme');
    useStyles(css);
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

  it('follows a system in dark mode on Auto, and the theme picked in the panel over it', () => {
    const dark = withDarkSystem(css);

    // The emulation took every dark-mode block out, and left the rest whole.
    expect(dark).not.toContain('prefers-color-scheme');
    expect(dark.length).toBeGreaterThan(css.length * 0.9);
    useStyles(dark);

    expect(select().colorScheme).toBe('dark');

    document.documentElement.setAttribute('data-pp-dev-theme', 'light');
    expect(select().colorScheme).toBe('light');

    document.documentElement.setAttribute('data-pp-dev-theme', 'dark');
    expect(select().colorScheme).toBe('dark');
  });

  it("gives the options the panel's colors, not the page's", () => {
    expect(option().color).toBe('var(--pp-dev-info-color-dark)');
    expect(option().backgroundColor).toBe('var(--pp-dev-info-color-white)');
  });
});
