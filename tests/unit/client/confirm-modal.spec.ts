// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FOCUS_BACK_WINDOW, closeAllConfirmModals, confirmModal } from '../../../src/client/confirm-modal.js';

/**
 * The confirm modal was a plain `div`: no dialog role or name, the focus stayed on the page behind it
 * (Tab walked the page, Enter pressed the page's button again) and nothing gave it back on close.
 */
describe('the confirm modal', () => {
  const options = { title: 'Remove user', content: 'Remove ann?', confirmText: 'Remove ann', cancelText: 'Cancel' };
  let $opener: HTMLButtonElement;

  const key = (name: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });

    (document.activeElement ?? document.body).dispatchEvent(event);

    return event;
  };
  // MutationObserver callbacks run as a microtask.
  const flushMutations = () => Promise.resolve();
  const button = (kind: 'cancel' | 'confirm') =>
    document.querySelector<HTMLButtonElement>(`.pp-dev-info__confirm-btn--${kind}`)!;

  beforeEach(() => {
    document.body.innerHTML = '<button type="button" id="opener">Remove</button>';
    $opener = document.querySelector<HTMLButtonElement>('#opener')!;
    $opener.focus();
  });

  afterEach(() => {
    closeAllConfirmModals();
  });

  it('is a modal dialog named by its title and described by its content', () => {
    void confirmModal(options);

    const $dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

    expect($dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById($dialog.getAttribute('aria-labelledby')!)?.textContent).toBe('Remove user');
    expect(document.getElementById($dialog.getAttribute('aria-describedby')!)?.textContent).toBe('Remove ann?');
  });

  it('takes the focus, on Cancel, and keeps Tab inside', () => {
    void confirmModal(options);

    expect(document.activeElement).toBe(button('cancel'));

    expect(key('Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(button('confirm'));

    key('Tab');
    expect(document.activeElement).toBe(button('cancel'));

    key('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(button('confirm'));
  });

  it.each([
    ['Escape cancels', () => key('Escape'), false],
    ['the confirm button confirms', () => button('confirm').click(), true],
  ])('gives the focus back when it closes: %s', async (_name, close, expected) => {
    const result = confirmModal(options);

    close();

    await expect(result).resolves.toBe(expected);
    expect(document.querySelector('.pp-dev-info__confirm-overlay')).toBeNull();
    expect(document.activeElement).toBe($opener);
  });

  // × of a user and Sync are disabled while the confirm they asked for is open: focus() did nothing.
  it('gives the focus back to an opener disabled meanwhile, once it is enabled', async () => {
    $opener.disabled = true;

    const result = confirmModal(options);

    key('Escape');
    await expect(result).resolves.toBe(false);
    expect(document.activeElement).toBe(document.body);

    $opener.disabled = false;
    await flushMutations();

    expect(document.activeElement).toBe($opener);
  });

  it('leaves the focus where it went before a disabled opener is enabled', async () => {
    const $other = document.body.appendChild(document.createElement('button'));

    $opener.disabled = true;

    const result = confirmModal(options);

    button('cancel').click();
    await result;
    $other.focus();
    $opener.disabled = false;
    await flushMutations();

    expect(document.activeElement).toBe($other);
  });

  // Sync is enabled when the sync ends, maybe minutes later: the focus jumped to it out of nowhere.
  it('leaves the focus alone when a disabled opener is enabled long after', async () => {
    vi.useFakeTimers();

    try {
      $opener.disabled = true;

      const result = confirmModal(options);

      key('Escape');
      await result;
      vi.advanceTimersByTime(FOCUS_BACK_WINDOW + 1);
      $opener.disabled = false;
      await flushMutations();

      expect(document.activeElement).toBe(document.body);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the focus alone when what opened it is gone', async () => {
    const result = confirmModal(options);

    $opener.remove();
    button('confirm').click();

    await expect(result).resolves.toBe(true);
    expect(document.activeElement).toBe(document.body);
  });
});
