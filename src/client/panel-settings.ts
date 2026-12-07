import type { Corner, PanelStateController } from './panel-state.js';
import { CORNERS } from './panel-state.js';
import { getStoredTheme, setTheme, type ThemeChoice } from './theme.js';
import { initPopoverButton, popoverOpened, removePopover } from './popover-focus.js';

const CORNER_TITLES: Record<Corner, string> = {
  'top-left': 'Top left',
  'top-right': 'Top right',
  'bottom-left': 'Bottom left',
  'bottom-right': 'Bottom right',
};

const THEME_CHOICES: ThemeChoice[] = ['auto', 'dark', 'light'];
const THEME_LABELS: Record<ThemeChoice, string> = { auto: 'Auto', dark: 'Dark', light: 'Light' };

function buildPopover(controller: PanelStateController, showPageVariablesGroup: boolean): HTMLDivElement {
  const state = controller.getState();
  const $popover = document.createElement('div');

  $popover.classList.add('pp-dev-info__settings');

  const cornerButtons = CORNERS.map((corner) => {
    const active = corner === state.position ? ' active' : '';

    return `<button type="button" class="pp-dev-info__corner-btn pp-dev-info__corner-btn--${corner}${active}" data-corner="${corner}" title="${CORNER_TITLES[corner]}" aria-pressed="${corner === state.position}"></button>`;
  }).join('');

  const currentTheme = getStoredTheme();
  const themeButtons = THEME_CHOICES.map((choice) => {
    const active = choice === currentTheme ? ' active' : '';

    return `<button type="button" class="pp-dev-info__theme-btn${active}" data-theme-choice="${choice}" aria-pressed="${choice === currentTheme}">${THEME_LABELS[choice]}</button>`;
  }).join('');

  const pageVariablesRow = showPageVariablesGroup
    ? `
    <div class="pp-dev-info__settings-group">
      <span class="pp-dev-info__settings-label">Page variables</span>
      <div class="pp-dev-info__vars-buttons" role="group" aria-label="Page variables">
        <button type="button" class="pp-dev-info__vars-btn pp-dev-info__reload-vars-btn" title="Refetch live values from MI now, then reload the page">Reload variables</button>
        <button type="button" class="pp-dev-info__vars-btn pp-dev-info__open-editor-btn">Open variables editor…</button>
      </div>
    </div>`
    : '';

  $popover.innerHTML = `
    <div class="pp-dev-info__settings-title">Panel settings</div>
    <div class="pp-dev-info__settings-row">
      <span class="pp-dev-info__settings-label">Position</span>
      <div class="pp-dev-info__corner-grid">${cornerButtons}</div>
    </div>
    <div class="pp-dev-info__settings-row">
      <label class="pp-dev-info__settings-label" for="pp-dev-auto-hide-toggle">Auto-hide</label>
      <input
        type="checkbox"
        id="pp-dev-auto-hide-toggle"
        class="pp-dev-info__settings-toggle"
        ${state.autoHide ? 'checked' : ''}
      />
    </div>
    <div class="pp-dev-info__settings-row">
      <span class="pp-dev-info__settings-label">Theme</span>
      <div class="pp-dev-info__theme-grid" role="group" aria-label="Theme">${themeButtons}</div>
    </div>
    ${pageVariablesRow}
    <div class="pp-dev-info__settings-group">
      <span class="pp-dev-info__settings-label">Dev tools</span>
      <div class="pp-dev-info__vars-buttons" role="group" aria-label="Dev tools">
        <button type="button" class="pp-dev-info__vars-btn pp-dev-info__open-inspector-btn">Open request inspector…</button>
      </div>
    </div>
    <button type="button" class="pp-dev-info__settings-hide-btn">Hide panel</button>
    <div class="pp-dev-info__settings-hint">Restore with <code>?pp-dev-panel=show</code> in the URL</div>
    <span class="pp-dev-info__settings-reset" role="button" tabindex="0">Reset to config defaults</span>
  `;

  return $popover;
}

function syncPopover($popover: HTMLDivElement, controller: PanelStateController): void {
  const state = controller.getState();

  $popover.querySelectorAll<HTMLButtonElement>('.pp-dev-info__corner-btn').forEach(($btn) => {
    const active = $btn.dataset.corner === state.position;

    $btn.classList.toggle('active', active);
    $btn.setAttribute('aria-pressed', String(active));
  });

  const $toggle = $popover.querySelector<HTMLInputElement>('.pp-dev-info__settings-toggle');

  if ($toggle) {
    $toggle.checked = state.autoHide;
  }
}

export interface PanelSettingsHooks {
  onOpenChange?: (open: boolean) => void;
  onOpenVariablesEditorClick?: () => void;
  onOpenInspectorClick?: () => void;
  onReloadVariablesClick?: () => void;
}

/** Settings popover: corner picker, auto-hide toggle, hide button, reset. */
export function initPanelSettings(
  $panel: HTMLElement,
  controller: PanelStateController,
  hooks?: PanelSettingsHooks,
): void {
  const $btn = $panel.querySelector<HTMLButtonElement>('.pp-dev-info__settings-btn');

  if (!$btn) {
    return;
  }

  let $popover: HTMLDivElement | null = null;

  initPopoverButton($btn);

  const onDocClick = (ev: MouseEvent) => {
    const target = ev.target as Node;

    if ($popover && !$popover.contains(target) && !$btn.contains(target)) {
      close();
    }
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      close();
    }
  };

  const close = () => {
    if (!$popover) {
      return;
    }

    removePopover($btn, $popover);
    $popover = null;
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
    hooks?.onOpenChange?.(false);
  };

  const open = () => {
    const showPageVariablesGroup = $panel.dataset.templateLess !== 'true';

    $popover = buildPopover(controller, showPageVariablesGroup);

    $popover.querySelectorAll<HTMLButtonElement>('.pp-dev-info__corner-btn').forEach(($cornerBtn) => {
      $cornerBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        controller.setPosition($cornerBtn.dataset.corner as Corner);
      });
    });

    $popover.querySelector<HTMLInputElement>('.pp-dev-info__settings-toggle')?.addEventListener('change', (ev) => {
      controller.setAutoHide((ev.target as HTMLInputElement).checked);
    });

    $popover.querySelectorAll<HTMLButtonElement>('.pp-dev-info__theme-btn').forEach(($themeBtn) => {
      $themeBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        setTheme($themeBtn.dataset.themeChoice as ThemeChoice);

        $popover!.querySelectorAll<HTMLButtonElement>('.pp-dev-info__theme-btn').forEach(($btn) => {
          const active = $btn === $themeBtn;

          $btn.classList.toggle('active', active);
          $btn.setAttribute('aria-pressed', String(active));
        });
      });
    });

    $popover.querySelector<HTMLButtonElement>('.pp-dev-info__settings-hide-btn')?.addEventListener('click', (ev) => {
      ev.preventDefault();
      close();
      controller.setHidden(true);
    });

    const actions: [string, (() => void) | undefined][] = [
      ['.pp-dev-info__open-editor-btn', hooks?.onOpenVariablesEditorClick],
      ['.pp-dev-info__reload-vars-btn', hooks?.onReloadVariablesClick],
      ['.pp-dev-info__open-inspector-btn', hooks?.onOpenInspectorClick],
    ];

    actions.forEach(([selector, hook]) => {
      $popover!.querySelector<HTMLButtonElement>(selector)?.addEventListener('click', (ev) => {
        ev.preventDefault();
        close();
        hook?.();
      });
    });

    const $reset = $popover.querySelector<HTMLElement>('.pp-dev-info__settings-reset');

    $reset?.addEventListener('click', (ev) => {
      ev.preventDefault();
      controller.reset();
    });
    $reset?.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        controller.reset();
      }
    });

    $panel.appendChild($popover);
    popoverOpened($btn, $popover, 'Panel settings');
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    hooks?.onOpenChange?.(true);
  };

  $btn.addEventListener('click', (ev) => {
    ev.preventDefault();

    if ($popover) {
      close();
    } else {
      open();
    }
  });

  controller.onChange(() => {
    if ($popover) {
      syncPopover($popover, controller);
    }
  });
}
