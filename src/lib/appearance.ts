export type Appearance = 'light' | 'dark';

const STORAGE_KEY = 'diwan_theme';
const EVENT = 'diwan:appearance';

// Runs in <head> before paint, independently of the launch and session guards.
// Only a literal dark preference opts in. Never interpolate storage into HTML.
export const appearanceBootstrap = `try{if(localStorage.getItem('${STORAGE_KEY}')==='dark')document.documentElement.dataset.diwanTheme='dark'}catch{}`;

export function currentAppearance(): Appearance {
  return document.documentElement.dataset.diwanTheme === 'dark' ? 'dark' : 'light';
}

export function subscribeAppearance(listener: () => void) {
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}

let transition: ViewTransition | undefined;
let desired: Appearance | undefined;

function apply(mode: Appearance) {
  if (mode === 'dark') document.documentElement.dataset.diwanTheme = mode;
  else delete document.documentElement.dataset.diwanTheme;
  window.dispatchEvent(new Event(EVENT));
}

// Storage events are only sent to other windows. Do not write them back.
export function syncAppearance(event: StorageEvent) {
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  try {
    if (event.storageArea !== window.localStorage) return;
    desired = localStorage.getItem(STORAGE_KEY) === 'dark' ? 'dark' : 'light';
    transition?.skipTransition();
    apply(desired);
  } catch {
    // Storage may be blocked. The current document still has a working toggle.
  }
}

export function changeAppearance(button: HTMLElement, target?: Appearance) {
  const root = document.documentElement;
  const from = desired ?? currentAppearance();
  const next = target ?? (from === 'dark' ? 'light' : 'dark');
  if (next === from) return;
  desired = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Keep the in-memory choice even in a restricted browser.
  }

  if (transition) {
    transition.skipTransition();
    apply(next);
    return;
  }
  if (!document.startViewTransition || root.dataset.diwanReducedMotion === 'true' ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    apply(next);
    return;
  }

  const box = button.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  root.style.setProperty('--mode-x', x + 'px');
  root.style.setProperty('--mode-y', y + 'px');
  root.style.setProperty('--mode-radius', Math.ceil(radius + 2) + 'px');
  root.style.setProperty('--mode-spin', next === 'light' ? '55deg' : '-55deg');
  root.dataset.changingAppearance = '';
  button.dataset.appearanceOrigin = '';

  function finish() {
    transition = undefined;
    delete root.dataset.changingAppearance;
    delete button.dataset.appearanceOrigin;
    for (const key of ['x', 'y', 'radius', 'spin']) root.style.removeProperty('--mode-' + key);
    if (desired && currentAppearance() !== desired) apply(desired);
  }

  try {
    transition = document.startViewTransition(() => apply(desired ?? next));
    // Browsers can skip snapshots on navigation or when the document is hidden.
    void transition.ready.catch(() => {});
    void transition.finished.then(finish, finish);
  } catch {
    finish();
  }
}
