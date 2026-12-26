'use client';

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  buildSaturdayMonthGrid,
  formatCairoMonthLabel,
} from './diwan-today-helpers';
import { shiftCairoMonth } from './productivity-ui-types';
import { useDiwanPreferences } from '../diwan-preferences';
import { DIWAN_EASE } from '../diwan-motion';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

interface DiwanMonthNavigatorProps {
  currentCairoDate: string;
  snapshotCairoDate?: string;
}

const WEEKDAY_HEADERS = ['سبت', 'أحد', 'اثنين', 'ثلاثاء', 'أربعاء', 'خميس', 'جمعة'];

export function DiwanMonthNavigator({
  currentCairoDate,
  snapshotCairoDate,
}: DiwanMonthNavigatorProps) {
  const [monthAnchor, setMonthAnchor] = useState(currentCairoDate);
  const [prevCurrentCairoDate, setPrevCurrentCairoDate] = useState(currentCairoDate);
  const [userNavigated, setUserNavigated] = useState(false);
  const [revealTodayNonce, setRevealTodayNonce] = useState(0);
  const [slideState, setSlideState] = useState<{ dir: 'next' | 'prev' | null; seq: number }>({
    dir: null,
    seq: 0,
  });
  const { isReducedMotion } = useDiwanPreferences();
  const scrollRegionRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const slideAnimRef = useRef<Animation | null>(null);

  useIsomorphicLayoutEffect(() => {
    const el = gridRef.current;
    if (slideAnimRef.current) {
      slideAnimRef.current.cancel();
      slideAnimRef.current = null;
    }
    if (!el || !slideState.dir || isReducedMotion || typeof el.animate !== 'function') {
      return;
    }
    const isRtl = getComputedStyle(el).direction === 'rtl';
    const off = slideState.dir === 'next' ? (isRtl ? -16 : 16) : (isRtl ? 16 : -16);
    const anim = el.animate(
      [
        { opacity: '0.4', transform: `translateX(${off}px)` },
        { opacity: '1', transform: 'translateX(0px)' },
      ],
      { duration: 240, easing: DIWAN_EASE }
    );
    slideAnimRef.current = anim;
    const onDone = () => {
      if (slideAnimRef.current === anim) {
        slideAnimRef.current = null;
      }
    };
    anim.addEventListener('finish', onDone, { once: true });
    anim.addEventListener('cancel', onDone, { once: true });
    return () => {
      anim.cancel();
      if (slideAnimRef.current === anim) {
        slideAnimRef.current = null;
      }
    };
  }, [slideState, isReducedMotion]);

  if (prevCurrentCairoDate !== currentCairoDate) {
    setPrevCurrentCairoDate(currentCairoDate);
    if (!userNavigated) {
      setMonthAnchor(currentCairoDate);
    }
  }

  useIsomorphicLayoutEffect(() => {
    if (revealTodayNonce === 0) return;
    const scroller = scrollRegionRef.current;
    if (!scroller) return;
    const todayCell = scroller.querySelector<HTMLElement>('[aria-current="date"]');
    if (!todayCell) return;

    const scrollerRect = scroller.getBoundingClientRect();
    const cellRect = todayCell.getBoundingClientRect();
    const margin = 8;
    let delta = 0;
    if (cellRect.left - margin < scrollerRect.left) {
      delta = cellRect.left - margin - scrollerRect.left;
    } else if (cellRect.right + margin > scrollerRect.right) {
      delta = cellRect.right + margin - scrollerRect.right;
    }
    if (delta !== 0) {
      scroller.scrollBy({ left: delta, top: 0, behavior: 'auto' });
    }
    const updatedRect = todayCell.getBoundingClientRect();
    const header = document.querySelector<HTMLElement>('[data-testid="app-header"]');
    const headerRect = header?.getBoundingClientRect();
    const stickyTop =
      headerRect && headerRect.top <= 1 && headerRect.bottom > 0 && headerRect.bottom < window.innerHeight - 120
        ? headerRect.bottom
        : 0;
    if (stickyTop > 0 && updatedRect.top < stickyTop + 8) {
      window.scrollBy({ top: updatedRect.top - (stickyTop + 16), left: 0, behavior: 'auto' });
    }
  }, [revealTodayNonce, monthAnchor]);

  const grid = buildSaturdayMonthGrid(monthAnchor);
  const prevMonthStart = shiftCairoMonth(grid.monthStart, -1);
  const nextMonthStart = shiftCairoMonth(grid.monthStart, 1);
  const prevMonthLabel = formatCairoMonthLabel(prevMonthStart);
  const nextMonthLabel = formatCairoMonthLabel(nextMonthStart);

  return (
    <section
      aria-label="التقويم الشهري"
      data-testid="diwan-month-navigator"
      className="bg-white border border-[#E1E5DF] rounded-[15px] p-3 sm:p-4 shadow-xs space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-bold text-[#182E2A]">{grid.monthLabel}</h2>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setUserNavigated(true);
              setSlideState((prev) => ({ dir: 'prev', seq: prev.seq + 1 }));
              setMonthAnchor(prevMonthStart);
            }}
            aria-label={`الشهر السابق: ${prevMonthLabel}`}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-[9px] border border-[#E1E5DF] bg-white hover:bg-[#F7F8F5] text-[#182E2A] transition-colors diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </button>
          <button
            type="button"
            onClick={() => {
              setUserNavigated(true);
              setSlideState((prev) => ({ dir: 'next', seq: prev.seq + 1 }));
              setMonthAnchor(nextMonthStart);
            }}
            aria-label={`الشهر التالي: ${nextMonthLabel}`}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-[9px] border border-[#E1E5DF] bg-white hover:bg-[#F7F8F5] text-[#182E2A] transition-colors diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>
        </div>
      </div>

      <div
        ref={scrollRegionRef}
        role="region"
        aria-label="أيام الشهر"
        tabIndex={0}
        className="overflow-x-auto rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
      >
        <div
          ref={gridRef}
          className="grid grid-cols-[repeat(7,minmax(max(44px,3rem),1fr))] w-max min-w-full gap-1 p-1 text-center"
        >
          {WEEKDAY_HEADERS.map((label) => (
            <div key={label} className="whitespace-nowrap px-1 text-sm font-semibold text-[#586B65] py-1">
              {label}
            </div>
          ))}
          {grid.days.map((day) => {
            const isCurrentToday = day.date === currentCairoDate;
            const isLoadedSnapshot = Boolean(
              snapshotCairoDate &&
                snapshotCairoDate !== currentCairoDate &&
                day.date === snapshotCairoDate,
            );
            const dayAriaLabel = isCurrentToday
              ? `اليوم الحالي بتوقيت القاهرة — عرض أجندة ${day.date}`
              : isLoadedSnapshot
                ? `تاريخ البيانات المحمّلة — عرض أجندة ${day.date}`
                : `عرض أجندة ${day.date}`;

            return (
              <Link
                key={day.date}
                href={`/agenda?view=day&anchorDate=${day.date}`}
                aria-current={isCurrentToday ? 'date' : undefined}
                data-snapshot-date={isLoadedSnapshot ? 'true' : undefined}
                aria-label={dayAriaLabel}
                className={`min-h-[44px] min-w-[44px] scroll-mx-2 flex items-center justify-center rounded-[9px] text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
                  isCurrentToday
                    ? 'bg-[#15594B] text-white font-bold shadow-xs'
                    : isLoadedSnapshot
                      ? 'border-2 border-dashed border-[#A4262C] bg-[#FFF4F4] text-[#A4262C] font-bold'
                      : day.inMonth
                        ? 'text-[#182E2A] hover:bg-[#E8F2ED] hover:text-[#15594B]'
                        : 'text-[#586B65]/75 hover:bg-[#F7F8F5]'
                }`}
              >
                <bdi dir="ltr">{day.dayNumber}</bdi>
              </Link>
            );
          })}
        </div>
      </div>

      <div className="pt-2 border-t border-[#E1E5DF] flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => {
            setUserNavigated(false);
            setSlideState({ dir: null, seq: 0 });
            setMonthAnchor(currentCairoDate);
            setRevealTodayNonce((n) => n + 1);
          }}
          className="min-h-[44px] min-w-[44px] shrink-0 max-w-full inline-flex items-center justify-center text-center leading-snug py-1.5 px-3 rounded-[9px] text-sm font-bold text-[#15594B] hover:bg-[#E8F2ED] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
        >
          النهارده
        </button>
        <Link
          href="/agenda"
          className="min-h-[44px] min-w-[44px] shrink-0 max-w-full inline-flex items-center justify-center text-center leading-snug py-1.5 px-3 rounded-[9px] text-sm font-semibold text-[#586B65] hover:text-[#15594B] hover:bg-[#F7F8F5] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
        >
          الأجندة الكاملة
        </Link>
      </div>
    </section>
  );
}
