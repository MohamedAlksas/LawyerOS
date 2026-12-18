'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import {
  buildSaturdayMonthGrid,
  formatCairoMonthLabel,
} from './diwan-today-helpers';
import { shiftCairoMonth } from './productivity-ui-types';

interface DiwanMonthNavigatorProps {
  cairoToday: string;
}

const WEEKDAY_HEADERS = ['سبت', 'أحد', 'اثنين', 'ثلاثاء', 'أربعاء', 'خميس', 'جمعة'];

export function DiwanMonthNavigator({ cairoToday }: DiwanMonthNavigatorProps) {
  const [monthAnchor, setMonthAnchor] = useState(cairoToday);
  const [prevCairoToday, setPrevCairoToday] = useState(cairoToday);
  const [userNavigated, setUserNavigated] = useState(false);

  if (prevCairoToday !== cairoToday) {
    setPrevCairoToday(cairoToday);
    if (!userNavigated) {
      setMonthAnchor(cairoToday);
    }
  }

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
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-bold text-[#182E2A]">{grid.monthLabel}</h2>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setUserNavigated(true);
              setMonthAnchor(prevMonthStart);
            }}
            aria-label={`الشهر السابق: ${prevMonthLabel}`}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-[9px] border border-[#E1E5DF] bg-white hover:bg-[#F7F8F5] text-[#182E2A] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </button>
          <button
            type="button"
            onClick={() => {
              setUserNavigated(true);
              setMonthAnchor(nextMonthStart);
            }}
            aria-label={`الشهر التالي: ${nextMonthLabel}`}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-[9px] border border-[#E1E5DF] bg-white hover:bg-[#F7F8F5] text-[#182E2A] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>
        </div>
      </div>

      <div
        role="region"
        aria-label="أيام الشهر"
        tabIndex={0}
        className="overflow-x-auto rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
      >
        <div className="grid grid-cols-7 gap-0.5 min-w-[310px] text-center">
          {WEEKDAY_HEADERS.map((label) => (
            <div key={label} className="text-sm font-semibold text-[#586B65] py-1">
              {label}
            </div>
          ))}
          {grid.days.map((day) => {
            const isToday = day.date === cairoToday;
            return (
              <Link
                key={day.date}
                href={`/agenda?view=day&anchorDate=${day.date}`}
                aria-current={isToday ? 'date' : undefined}
                aria-label={`عرض أجندة ${day.date}`}
                className={`min-h-[44px] min-w-[44px] flex items-center justify-center rounded-[9px] text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
                  isToday
                    ? 'bg-[#15594B] text-white font-bold shadow-xs'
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

      <div className="pt-2 border-t border-[#E1E5DF] flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => {
            setUserNavigated(false);
            setMonthAnchor(cairoToday);
          }}
          className="min-h-[44px] min-w-[44px] px-3 rounded-[9px] text-sm font-bold text-[#15594B] hover:bg-[#E8F2ED] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
        >
          النهارده
        </button>
        <Link
          href="/agenda"
          className="min-h-[44px] min-w-[44px] px-3 rounded-[9px] text-sm font-semibold text-[#586B65] hover:text-[#15594B] hover:bg-[#F7F8F5] inline-flex items-center transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
        >
          الأجندة الكاملة
        </Link>
      </div>
    </section>
  );
}
