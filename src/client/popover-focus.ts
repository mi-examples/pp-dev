// What the panel's popovers (Panel settings, Users) share for the keyboard and screen readers.
const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex="0"]';

/** The button that opens a popover says so, and whether it is open. */
export function initPopoverButton($btn: HTMLElement): void {
  $btn.setAttribute('aria-haspopup', 'dialog');
  $btn.setAttribute('aria-expanded', 'false');
}

/** A popover is open: it gets a name, and the focus moves to its first control. */
export function popoverOpened($btn: HTMLElement, $popover: HTMLElement, label: string): void {
  $popover.setAttribute('role', 'dialog');
  $popover.setAttribute('aria-label', label);
  $btn.setAttribute('aria-expanded', 'true');

  const $first = Array.from($popover.querySelectorAll<HTMLElement>(FOCUSABLE)).find(($el) => !$el.closest('[hidden]'));

  if ($first) {
    $first.focus();
  } else {
    $popover.tabIndex = -1;
    $popover.focus();
  }
}

/**
 * Removes a popover. The focus it had goes back to the button (Escape, a control that closes it);
 * a click somewhere else keeps the focus where it went.
 */
export function removePopover($btn: HTMLElement, $popover: HTMLElement): void {
  const hadFocus = $popover.contains(document.activeElement);

  $popover.remove();
  $btn.setAttribute('aria-expanded', 'false');

  if (hadFocus) {
    $btn.focus();
  }
}
