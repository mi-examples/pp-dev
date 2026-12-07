// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { initAutoHide, initDrag } from '../../../src/client/panel-position.js';

/** A pointer event as the handle gets it (jsdom has no PointerEvent constructor of its own). */
function pointer(type: string, clientX: number, clientY: number): Event {
  return Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    clientX,
    clientY,
    button: 0,
    pointerId: 1,
    pointerType: 'mouse',
  });
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('initDrag', () => {
  const setup = () => {
    const $panel = document.createElement('div');
    const $handle = document.createElement('div');

    $panel.appendChild($handle);
    document.body.appendChild($panel);
    Object.assign($handle, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
    // A wide panel in the bottom-right corner: its handle, at its left end, is in the left half.
    vi.spyOn($panel, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 736,
      width: 800,
      height: 32,
    } as DOMRect);
    Object.assign(window, { innerWidth: 1000, innerHeight: 768 });

    const onSnap = vi.fn();

    initDrag($panel, $handle, onSnap);

    return { $handle, onSnap };
  };

  it('leaves the panel in its corner on a click of the handle', () => {
    const { $handle, onSnap } = setup();

    $handle.dispatchEvent(pointer('pointerdown', 120, 750));
    $handle.dispatchEvent(pointer('pointermove', 121, 751));
    $handle.dispatchEvent(pointer('pointerup', 121, 751));

    expect(onSnap).not.toHaveBeenCalled();
  });

  it("snaps by the panel's centre, not by the pointer", () => {
    const { $handle, onSnap } = setup();

    // 10px to the right: the pointer stays in the left half, the panel's centre in the right one.
    $handle.dispatchEvent(pointer('pointerdown', 120, 750));
    $handle.dispatchEvent(pointer('pointermove', 130, 750));
    $handle.dispatchEvent(pointer('pointerup', 130, 750));

    expect(onSnap).toHaveBeenCalledWith('bottom-right');
  });

  it('snaps to the corner the panel is dragged to', () => {
    const { $handle, onSnap } = setup();

    $handle.dispatchEvent(pointer('pointerdown', 120, 750));
    $handle.dispatchEvent(pointer('pointermove', 20, 10));
    $handle.dispatchEvent(pointer('pointerup', 20, 10));

    expect(onSnap).toHaveBeenCalledWith('top-left');
  });
});

describe('initAutoHide', () => {
  it('keeps the panel out when auto-hide is turned on with a popover open in it', () => {
    const $panel = document.createElement('div');
    let active = false;

    document.body.appendChild($panel);

    const autoHide = initAutoHide($panel, () => active);

    // The settings popover opens while auto-hide is off; its checkbox then turns it on.
    autoHide.keepPeeked(true);
    active = true;
    autoHide.refresh();

    expect($panel.classList.contains('is-peeking')).toBe(true);
  });

  it('lets the panel hide when auto-hide is turned on with nothing keeping it out', () => {
    const $panel = document.createElement('div');

    document.body.appendChild($panel);

    const autoHide = initAutoHide($panel, () => true);

    autoHide.refresh();

    expect($panel.classList.contains('is-peeking')).toBe(false);
  });
});
