// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { compile } from 'sass';

/**
 * The dev panel's style reset gives every element the panel's colour and no outline: an icon kept the
 * panel's colour whatever its button's (disabled, hover, a saved user's tab), and the keyboard focus
 * did not show.
 */
describe('dev panel reset styles', () => {
  beforeAll(() => {
    const { css } = compile(path.resolve(__dirname, '../../../src/client/assets/css/client.scss'));

    document.head.innerHTML = `<style>${css}</style>`;
    document.body.innerHTML =
      '<div class="pp-dev-info-namespace pp-dev-info">' +
      '<button type="button" id="button" style="color: rgb(255, 0, 0)">' +
      '<svg id="icon"><path id="path" /></svg><span id="label">Users</span>' +
      '</button>' +
      '</div>';
  });

  it.each(['icon', 'path', 'label'])("gives the %s in a button the button's colour", (id) => {
    expect(getComputedStyle(document.getElementById(id)!).color).toBe('rgb(255, 0, 0)');
  });

  // jsdom matches :focus-visible, but leaves it out of computed styles: the rules that match say it.
  const focusOutlines = (id: string) => {
    const button = document.getElementById(id)!;
    const rules = Array.from(document.styleSheets).flatMap((sheet) => Array.from(sheet.cssRules));

    button.focus();

    return rules
      .filter(
        (rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && rule.selectorText.includes(':focus-visible'),
      )
      .filter((rule) => button.matches(rule.selectorText))
      .map((rule) => rule.style.outline);
  };

  it('outlines the control with the keyboard focus', () => {
    expect(focusOutlines('button')).toEqual([expect.stringContaining('solid')]);
  });

  // The confirm modal sits outside the panel, where the page's styles reach its buttons.
  it("outlines the confirm modal's button with the keyboard focus", () => {
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div class="pp-dev-info-namespace pp-dev-info__confirm-overlay"><div class="pp-dev-info__confirm">' +
        '<button type="button" id="confirm" class="pp-dev-info__confirm-btn pp-dev-info__confirm-btn--confirm">OK</button>' +
        '</div></div>',
    );

    expect(focusOutlines('confirm')).toEqual([expect.stringContaining('solid')]);
  });
});
