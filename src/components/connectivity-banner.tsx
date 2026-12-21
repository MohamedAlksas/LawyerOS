'use client';

import React, { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function subscribe(callback: () => void) {
  window.addEventListener('online', callback);
  window.addEventListener('offline', callback);
  return () => {
    window.removeEventListener('online', callback);
    window.removeEventListener('offline', callback);
  };
}

function getSnapshot() {
  return typeof navigator !== 'undefined' ? navigator.onLine : true;
}

function getServerSnapshot() {
  return true;
}

export function ConnectivityBanner({ sticky = true }: { sticky?: boolean } = {}) {
  const isOnline = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const bannerRef = useRef<HTMLDivElement>(null);

  useIsomorphicLayoutEffect(() => {
    const rootStyle = document.documentElement.style;
    if (isOnline || !bannerRef.current) {
      rootStyle.removeProperty('--connectivity-banner-height');
      return;
    }

    const banner = bannerRef.current;
    const syncHeight = () => rootStyle.setProperty('--connectivity-banner-height', `${banner.offsetHeight}px`);
    syncHeight();
    const observer = new ResizeObserver(syncHeight);
    observer.observe(banner);
    return () => {
      observer.disconnect();
      rootStyle.removeProperty('--connectivity-banner-height');
    };
  }, [isOnline]);

  if (isOnline) {
    return null;
  }

  return (
    <div
      ref={bannerRef}
      role="status"
      aria-live="polite"
      data-testid="connectivity-banner"
      className={`bg-[#805C24] text-white text-sm font-semibold py-2.5 px-4 text-center ${
        sticky ? 'sticky top-0 z-50' : 'relative z-30'
      } shadow-md flex items-center justify-center gap-2 min-h-[44px]`}
    >
      انقطع الاتصال بالإنترنت. التعديلات غير محفوظة
    </div>
  );
}
