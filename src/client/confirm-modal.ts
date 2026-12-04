// The dev panel's confirm modal (sync, environment switch, user removal).
import type { ConfirmModalOptions } from './sync-button.js';

const OVERLAY_CLASS = 'pp-dev-info__confirm-overlay';

/** How long a disabled opener may take to be enabled and still get the focus back. */
export const FOCUS_BACK_WINDOW = 1000;

interface ActiveModal {
  resolve: (value: boolean) => void;
  onKeyDown: (event: KeyboardEvent) => void;
  /** What had the focus before the modal took it: it gets it back on close. */
  opener: Element | null;
}

const activeModals = new Map<HTMLDivElement, ActiveModal>();
let nextId = 0;

function teardown(overlay: HTMLDivElement, result: boolean) {
  const entry = activeModals.get(overlay);

  if (!entry) {
    return;
  }

  document.removeEventListener('keydown', entry.onKeyDown);

  activeModals.delete(overlay);

  const hadFocus = overlay.contains(document.activeElement);

  overlay.remove();

  // Back to where the keyboard was, unless the focus has gone somewhere else meanwhile or the
  // opener is gone (a removed user's row).
  if (hadFocus && entry.opener instanceof HTMLElement && entry.opener.isConnected) {
    giveFocusBack(entry.opener);
  }

  entry.resolve(result);
}

/**
 * Focuses the opener; one that is disabled while its action runs (× of a user, Sync) cannot take
 * the focus yet, and gets it once it is enabled again, if nothing else has taken it meanwhile.
 * Soon after only (× is enabled as the confirm closes): a sync enables its button when it ends,
 * minutes later, when the focus jumping to it would surprise (and slide out an auto-hidden panel).
 */
function giveFocusBack($opener: HTMLElement) {
  $opener.focus();

  if (document.activeElement === $opener) {
    return;
  }

  const observer = new MutationObserver(() => {
    if ($opener.hasAttribute('disabled')) {
      return;
    }

    observer.disconnect();
    window.clearTimeout(timer);

    const $active = document.activeElement;

    if ($opener.isConnected && (!$active || $active === document.body)) {
      $opener.focus();
    }
  });

  const timer = window.setTimeout(() => observer.disconnect(), FOCUS_BACK_WINDOW);

  observer.observe($opener, { attributes: true, attributeFilter: ['disabled'] });
}

export function closeAllConfirmModals(): void {
  for (const overlay of [...activeModals.keys()]) {
    teardown(overlay, false);
  }
}

/**
 * Asks to confirm; resolves `true` on the confirm button. A dialog to screen readers and to the
 * keyboard: the focus moves into it (on Cancel, as every use of it overwrites or removes something),
 * Tab stays inside, Escape cancels, and the focus goes back where it was.
 */
export function confirmModal(opts: ConfirmModalOptions): Promise<boolean> {
  closeAllConfirmModals();

  return new Promise<boolean>((resolve) => {
    const id = `pp-dev-info-confirm-${++nextId}`;
    const $overlay = document.createElement('div');

    $overlay.classList.add('pp-dev-info-namespace', OVERLAY_CLASS);

    const $confirm = document.createElement('div');

    $confirm.classList.add('pp-dev-info__confirm');
    $confirm.setAttribute('role', 'dialog');
    $confirm.setAttribute('aria-modal', 'true');
    $confirm.setAttribute('aria-labelledby', `${id}-title`);
    $confirm.setAttribute('aria-describedby', `${id}-content`);

    const $title = document.createElement('div');

    $title.id = `${id}-title`;
    $title.classList.add('pp-dev-info__confirm-title');
    $title.textContent = opts.title;

    const $content = document.createElement('div');

    $content.id = `${id}-content`;
    $content.classList.add('pp-dev-info__confirm-content');
    $content.textContent = opts.content;

    const $actions = document.createElement('div');

    $actions.classList.add('pp-dev-info__confirm-actions');

    const $cancelButton = document.createElement('button');

    $cancelButton.type = 'button';
    $cancelButton.classList.add('pp-dev-info__confirm-btn', 'pp-dev-info__confirm-btn--cancel');
    $cancelButton.textContent = opts.cancelText;

    const $confirmButton = document.createElement('button');

    $confirmButton.type = 'button';
    $confirmButton.classList.add('pp-dev-info__confirm-btn', 'pp-dev-info__confirm-btn--confirm');
    $confirmButton.textContent = opts.confirmText;

    $actions.append($cancelButton, $confirmButton);
    $confirm.append($title, $content, $actions);
    $overlay.appendChild($confirm);

    const buttons = [$cancelButton, $confirmButton];

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        teardown($overlay, false);

        return;
      }

      if (event.key !== 'Tab') {
        return;
      }

      // Keep Tab inside: from the last button to the first and back, and from anywhere else (a click
      // on the dialog's text moved the focus out of the buttons) into it.
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = at === -1 ? 0 : (at + (event.shiftKey ? buttons.length - 1 : 1)) % buttons.length;

      event.preventDefault();
      buttons[next].focus();
    };

    activeModals.set($overlay, { resolve, onKeyDown, opener: document.activeElement });

    $confirmButton.addEventListener('click', () => {
      teardown($overlay, true);
    });

    $cancelButton.addEventListener('click', () => {
      teardown($overlay, false);
    });

    $overlay.addEventListener('click', (event) => {
      if (event.target === $overlay) {
        teardown($overlay, false);
      }
    });

    document.addEventListener('keydown', onKeyDown);
    document.body.appendChild($overlay);
    $cancelButton.focus();
  });
}
