// The dev panel's minimize button; in auto-hide mode it pins the panel (turns auto-hide off).
import { STORAGE_KEYS, getStorageItem, setStorageItem } from './storage.js';
import type { PanelStateController } from './panel-state.js';

const CLOSED_CLASS = 'closed';

/**
 * Wires the minimize button. It was a `div` the keyboard could not reach, and the controls of the
 * minimized panel stayed in the tab order. It stays a `div` (the panel's `button` reset would restyle
 * it), a button to the keyboard and to screen readers.
 */
export function initMinimizeButton($panel: HTMLElement, controller: PanelStateController): void {
  const $button = $panel.querySelector<HTMLElement>('.pp-dev-info__wrap-btn');
  const $arrow = $button?.querySelector('svg');

  if (!$button || !$arrow) {
    return;
  }

  // What the minimized panel slides away: out of the tab order and away from screen readers.
  const $hidden = Array.from($panel.children).filter(
    (el): el is HTMLElement =>
      el instanceof HTMLElement &&
      (el.classList.contains('pp-dev-info__drag-handle') || el.classList.contains('pp-dev-info__content')),
  );

  // From the panel's class: auto-hide turned on (panel-state.ts) takes the minimized state away too.
  const sync = () => {
    const closed = $panel.classList.contains(CLOSED_CLASS);
    const label = controller.getState().autoHide ? 'Pin panel' : closed ? 'Restore panel' : 'Minimize';

    $button.title = label;
    $button.setAttribute('aria-label', label);
    $button.setAttribute('aria-expanded', String(!closed));

    for (const $el of $hidden) {
      $el.inert = closed;
    }
  };

  $button.setAttribute('role', 'button');
  $button.tabIndex = 0;

  if (getStorageItem(STORAGE_KEYS.closed) === 'true' && !controller.getState().autoHide) {
    $panel.classList.add(CLOSED_CLASS);
    $arrow.classList.add(CLOSED_CLASS);
  }

  sync();
  controller.onChange(sync);

  $button.addEventListener('click', (event) => {
    event.preventDefault();

    if (controller.getState().autoHide) {
      controller.setAutoHide(false);
      sync();

      return;
    }

    const closed = $panel.classList.toggle(CLOSED_CLASS);

    $arrow.classList.toggle(CLOSED_CLASS, closed);
    setStorageItem(STORAGE_KEYS.closed, closed ? 'true' : 'false');
    sync();
  });

  $button.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      $button.click();
    }
  });
}
