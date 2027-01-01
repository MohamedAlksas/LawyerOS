'use client';

import { useEffect, useSyncExternalStore } from 'react';
import {
  changeAppearance,
  currentAppearance,
  subscribeAppearance,
  syncAppearance,
} from '@/lib/appearance';

export function AppearanceSync() {
  useEffect(() => {
    window.addEventListener('storage', syncAppearance);
    return () => window.removeEventListener('storage', syncAppearance);
  }, []);
  return null;
}

function useDarkMode() {
  return useSyncExternalStore(subscribeAppearance, currentAppearance, () => 'light') === 'dark';
}

function ModeIcon({ sun }: { sun: boolean }) {
  return (
    <svg aria-hidden="true" width="21" height="21" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {sun ? (
        <>
          <circle cx="12" cy="12" r="5" />
          <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5" />
        </>
      ) : <path d="M20.8 14A9 9 0 0 1 10 3.2 9 9 0 1 0 20.8 14Z" />}
    </svg>
  );
}

export function AppearanceToggle() {
  const dark = useDarkMode();
  const label = dark ? 'التبديل إلى الوضع الفاتح' : 'التبديل إلى الوضع الداكن';
  return (
    <button type="button" className="diwan-mode-toggle print:hidden" data-testid="appearance-toggle"
      aria-label={label} title={label} onClick={event => changeAppearance(event.currentTarget)}>
      <ModeIcon sun={dark} />
    </button>
  );
}

export function AppearanceSetting() {
  const dark = useDarkMode();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-4">
      <div>
        <p id="appearance-label" className="font-semibold">المظهر</p>
        <p className="text-sm text-[#586E68]">يُحفظ الاختيار في هذا المتصفح على الجهاز.</p>
      </div>
      <div className="diwan-mode-options" role="group" aria-labelledby="appearance-label">
        {(['light', 'dark'] as const).map(mode => (
          <button type="button" key={mode} aria-pressed={dark === (mode === 'dark')}
            onClick={event => changeAppearance(event.currentTarget, mode)}>
            <ModeIcon sun={mode === 'light'} />
            {mode === 'light' ? 'فاتح' : 'داكن'}
          </button>
        ))}
      </div>
    </div>
  );
}
