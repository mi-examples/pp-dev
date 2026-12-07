import type { Corner } from './panel-state.js';

export const AUTO_HIDE_SHOW_DELAY = 300;
export const AUTO_HIDE_HIDE_DELAY = 500;

const PEEKING_CLASS = 'is-peeking';
const DRAGGING_CLASS = 'is-dragging';

/** How far the pointer moves before a press on the handle is a drag, not a click. */
export const DRAG_THRESHOLD = 4;

/** Nearest screen corner for a viewport point; ties resolve toward bottom-right. */
export function nearestCorner(x: number, y: number, viewportWidth: number, viewportHeight: number): Corner {
  const left = x < viewportWidth / 2;
  const top = y < viewportHeight / 2;

  if (top) {
    return left ? 'top-left' : 'top-right';
  }

  return left ? 'bottom-left' : 'bottom-right';
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Drag the panel by its handle and snap the panel's centre to the nearest corner on release.
 * Pointer capture keeps the drag tracking over iframes and outside the window. A press that
 * moves less than DRAG_THRESHOLD is a click and leaves the panel where it is: snapping by the
 * pointer moved a wide panel, whose handle sits in the other half, to the other corner.
 */
export function initDrag($panel: HTMLElement, $handle: HTMLElement, onSnap: (corner: Corner) => void): void {
  let dragging = false;
  let pointerId = -1;
  let offsetX = 0;
  let offsetY = 0;
  let panelWidth = 0;
  let panelHeight = 0;
  let startX = 0;
  let startY = 0;
  let moved = false;
  /** The panel's top-left corner where the drag has taken it. */
  let panelX = 0;
  let panelY = 0;

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      stop(false);
    }
  };

  const stop = (snap: boolean) => {
    if (!dragging) {
      return;
    }

    dragging = false;

    try {
      $handle.releasePointerCapture(pointerId);
    } catch {
      // pointer already released
    }

    document.body.style.userSelect = '';
    document.removeEventListener('keydown', onKeyDown, true);

    // Re-enable transitions before clearing the inline placement so the snap animates.
    $panel.classList.remove(DRAGGING_CLASS);
    $panel.style.left = '';
    $panel.style.top = '';
    $panel.style.right = '';
    $panel.style.bottom = '';
    $panel.style.transform = '';

    if (snap && moved) {
      onSnap(nearestCorner(panelX + panelWidth / 2, panelY + panelHeight / 2, window.innerWidth, window.innerHeight));
    }
  };

  const moveTo = (ev: PointerEvent) => {
    const x = clamp(ev.clientX - offsetX, 0, Math.max(0, window.innerWidth - panelWidth));
    const y = clamp(ev.clientY - offsetY, 0, Math.max(0, window.innerHeight - panelHeight));

    panelX = x;
    panelY = y;
    $panel.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  };

  $handle.addEventListener('pointerdown', (ev: PointerEvent) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) {
      return;
    }

    const rect = $panel.getBoundingClientRect();

    dragging = true;
    pointerId = ev.pointerId;
    offsetX = ev.clientX - rect.left;
    offsetY = ev.clientY - rect.top;
    panelWidth = rect.width;
    panelHeight = rect.height;
    startX = ev.clientX;
    startY = ev.clientY;
    moved = false;

    $handle.setPointerCapture(ev.pointerId);
    $panel.classList.add(DRAGGING_CLASS);

    // Anchor to the top-left origin so translate3d coordinates are viewport-absolute;
    // inline styles override the corner-class placement for the duration of the drag.
    $panel.style.left = '0';
    $panel.style.top = '0';
    $panel.style.right = 'auto';
    $panel.style.bottom = 'auto';

    moveTo(ev);

    document.body.style.userSelect = 'none';
    document.addEventListener('keydown', onKeyDown, true);
    ev.preventDefault();
  });

  $handle.addEventListener('pointermove', (ev: PointerEvent) => {
    if (!dragging) {
      return;
    }

    if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD) {
      return;
    }

    moved = true;
    moveTo(ev);
  });

  $handle.addEventListener('pointerup', () => stop(true));
  $handle.addEventListener('pointercancel', () => stop(false));
}

export interface AutoHideHandle {
  /** Force the panel to stay revealed (e.g. while the settings popover is open). */
  keepPeeked(on: boolean): void;
  /**
   * Auto-hide was just turned on: reveal the panel if it must stay revealed. Ticked in the open
   * settings popover, it slid away with the popover in it, as nothing had added `is-peeking`.
   */
  refresh(): void;
}

/**
 * Hover-reveal behavior for the auto-hide mode: pointer over the exposed strip for
 * AUTO_HIDE_SHOW_DELAY slides the panel out; leaving re-hides it after a grace period.
 * Keyboard focus inside the panel also keeps it revealed.
 */
export function initAutoHide($panel: HTMLElement, isActive: () => boolean): AutoHideHandle {
  let showTimer: number | undefined;
  let hideTimer: number | undefined;
  let popoverOpen = false;

  const shouldStayPeeked = () =>
    popoverOpen || $panel.matches(':focus-within') || $panel.classList.contains(DRAGGING_CLASS);

  const scheduleHide = () => {
    window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => {
      if (!shouldStayPeeked() && !$panel.matches(':hover')) {
        $panel.classList.remove(PEEKING_CLASS);
      }
    }, AUTO_HIDE_HIDE_DELAY);
  };

  $panel.addEventListener('pointerenter', () => {
    if (!isActive()) {
      return;
    }

    window.clearTimeout(hideTimer);
    showTimer = window.setTimeout(() => $panel.classList.add(PEEKING_CLASS), AUTO_HIDE_SHOW_DELAY);
  });

  $panel.addEventListener('pointerleave', () => {
    if (!isActive()) {
      return;
    }

    window.clearTimeout(showTimer);
    scheduleHide();
  });

  $panel.addEventListener('focusin', () => {
    if (isActive()) {
      window.clearTimeout(hideTimer);
      $panel.classList.add(PEEKING_CLASS);
    }
  });

  $panel.addEventListener('focusout', () => {
    if (isActive()) {
      scheduleHide();
    }
  });

  return {
    keepPeeked(on: boolean) {
      popoverOpen = on;

      if (!isActive()) {
        return;
      }

      if (on) {
        window.clearTimeout(showTimer);
        window.clearTimeout(hideTimer);
        $panel.classList.add(PEEKING_CLASS);
      } else {
        scheduleHide();
      }
    },
    refresh() {
      if (isActive() && shouldStayPeeked()) {
        window.clearTimeout(showTimer);
        window.clearTimeout(hideTimer);
        $panel.classList.add(PEEKING_CLASS);
      }
    },
  };
}
