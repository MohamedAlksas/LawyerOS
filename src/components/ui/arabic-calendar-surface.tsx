'use client';

import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Popover from '@radix-ui/react-popover';
import {
  DayFlag,
  DayPicker,
  SelectionState,
  TZDate,
  UI,
  type ChevronProps,
  type DateRange,
  type DayButtonProps,
  type Matcher,
} from 'react-day-picker';
import { arEG } from 'react-day-picker/locale/ar-EG';
import {
  CAIRO_TIMEZONE,
  EGYPTIAN_MONTHS_AR,
  EGYPTIAN_WEEKDAYS_SHORT_SAT_FIRST,
  dateToCairoIso,
  formatCairoAccessibleDayLabel,
  formatIsoMonthYearArabic,
  formatIsoToArabicDmy,
  getCairoTodayAndTomorrow,
  isIsoWithinBounds,
  toArabicIndicDigits,
  validateStrictCalendarDate,
} from '@/lib/arabic-date-input';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function isoToCairoNoonTzDate(iso: string): TZDate | null {
  const trimmed = iso.trim();
  if (!trimmed || !validateStrictCalendarDate(trimmed)) {
    return null;
  }
  const [yStr, mStr, dStr] = trimmed.split('-');
  return new TZDate(
    parseInt(yStr, 10),
    parseInt(mStr, 10) - 1,
    parseInt(dStr, 10),
    12,
    0,
    0,
    CAIRO_TIMEZONE
  );
}

function getIsoYear(iso: string | undefined): number | null {
  if (!iso) return null;
  const trimmed = iso.trim();
  if (!validateStrictCalendarDate(trimmed)) return null;
  return parseInt(trimmed.slice(0, 4), 10);
}

function getIsoYearMonthIndex(d: Date): number {
  const iso = dateToCairoIso(d);
  return parseInt(iso.slice(0, 4), 10) * 12 + parseInt(iso.slice(5, 7), 10);
}

function isoToMonthStartTzDate(iso: string): TZDate | null {
  const trimmed = iso.trim();
  if (!trimmed || !validateStrictCalendarDate(trimmed)) {
    return null;
  }
  return new TZDate(
    parseInt(trimmed.slice(0, 4), 10),
    parseInt(trimmed.slice(5, 7), 10) - 1,
    1,
    12,
    0,
    0,
    CAIRO_TIMEZONE
  );
}

// Distinguish Sunday, Monday and Wednesday, which all start with an alif.
const narrowWeekdays: Record<string, string> = {
  سبت: 'س', أحد: 'ح', اثن: 'ن', ثلاث: 'ث', أرب: 'ر', خميس: 'خ', جمعة: 'ج',
};

function CalendarWeekday({ children, ...props }: React.ComponentPropsWithoutRef<'th'>) {
  const label = String(children);
  return (
    <th
      {...props}
      abbr={label.slice(0, 2)}
      data-narrow={narrowWeekdays[label] ?? label}
      aria-label={props['aria-label'] ?? label}
    >
      <span>{children}</span>
    </th>
  );
}

function getWeekdayIndexSatFirstFromDate(date: Date): number {
  const iso = dateToCairoIso(date);
  const [yStr, mStr, dStr] = iso.split('-');
  const utcDay = new Date(
    Date.UTC(parseInt(yStr, 10), parseInt(mStr, 10) - 1, parseInt(dStr, 10))
  ).getUTCDay();
  return utcDay === 6 ? 0 : utcDay + 1;
}

export function useIsMobileCalendarViewport(): boolean {
  const [isMobile, setIsMobile] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(max-width: 739px)');
    const sync = () => setIsMobile(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  return isMobile;
}

function DiwanDayButton(props: DayButtonProps) {
  const { day, modifiers, children, ...buttonProps } = props;
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (modifiers.focused) {
      ref.current?.focus();
    }
  }, [modifiers.focused]);

  return (
    <button
      ref={ref}
      {...buttonProps}
      aria-current={modifiers.today ? 'date' : undefined}
      data-day-iso={dateToCairoIso(day.date)}
    >
      <span className="diwan-rdp-day-num">{children}</span>
      {modifiers.today ? <span aria-hidden="true" className="diwan-rdp-today-dot" /> : null}
    </button>
  );
}

function DiwanChevron(props: ChevronProps) {
  const { orientation = 'left', className } = props;
  const rotation =
    orientation === 'right'
      ? 'rotate(0deg)'
      : orientation === 'left'
        ? 'rotate(180deg)'
        : orientation === 'down'
          ? 'rotate(90deg)'
          : 'rotate(-90deg)';

  return (
    <svg
      aria-hidden="true"
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={{ transform: rotation, flexShrink: 0 }}
    >
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}

type CommonProps = {
  id?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchorRef: React.RefObject<HTMLElement | null>;
  fieldContainerRef?: React.RefObject<HTMLElement | null>;
  restoreFocusRef?: React.RefObject<HTMLElement | null>;
  min?: string;
  max?: string;
  clearable?: boolean;
  title: string;
};

type SingleSurfaceProps = CommonProps & {
  mode: 'single';
  selectedIso: string;
  onSelectSingle: (iso: string) => void;
  onClear?: () => void;
};

type RangeSurfaceProps = CommonProps & {
  mode: 'range';
  rangeFromIso: string;
  rangeToIso: string;
  onSelectRangeDraft: (fromIso: string, toIso: string) => void;
  onApplyRange: () => void;
  onCancelRange: () => void;
  rangeError?: string | null;
};

export type ArabicCalendarSurfaceProps = SingleSurfaceProps | RangeSurfaceProps;

export function ArabicCalendarSurface(props: ArabicCalendarSurfaceProps) {
  const {
    id,
    open,
    onOpenChange,
    anchorRef,
    fieldContainerRef,
    restoreFocusRef,
    min,
    max,
    clearable = false,
    title,
  } = props;

  const reactId = useId();
  const descriptionId = `${id ?? reactId}-calendar-desc`;
  const isMobile = useIsMobileCalendarViewport();
  const [mountedRoot, setMountedRoot] = useState<HTMLElement | null>(null);
  const [insideDialog, setInsideDialog] = useState(false);
  const calendarHostRef = useRef<HTMLDivElement | null>(null);
  const prevOpenRef = useRef(false);
  const restoreOnCloseRef = useRef(true);

  const { today: cairoToday, tomorrow: cairoTomorrow } = useMemo(
    () => getCairoTodayAndTomorrow(),
    // Re-evaluate Cairo today whenever calendar opens across midnight boundaries.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [open]
  );

  const todayTz = useMemo(() => isoToCairoNoonTzDate(cairoToday) ?? undefined, [cairoToday]);
  const canPickToday = useMemo(() => isIsoWithinBounds(cairoToday, { min, max }), [cairoToday, min, max]);
  const canPickTomorrow = useMemo(
    () => isIsoWithinBounds(cairoTomorrow, { min, max }),
    [cairoTomorrow, min, max]
  );

  const selectedIso = props.mode === 'single' ? props.selectedIso : '';
  const rangeFromIso = props.mode === 'range' ? props.rangeFromIso : '';
  const rangeToIso = props.mode === 'range' ? props.rangeToIso : '';

  const { startMonth, endMonth } = useMemo(() => {
    const years: number[] = [];
    for (const c of [cairoToday, selectedIso, rangeFromIso, rangeToIso, min, max]) {
      const y = getIsoYear(c);
      if (y !== null) years.push(y);
    }
    const minYear = Math.min(1950, ...years);
    const maxYear = Math.max(2100, ...years);
    return {
      startMonth: new TZDate(minYear, 0, 1, 12, 0, 0, CAIRO_TIMEZONE),
      endMonth: new TZDate(maxYear, 11, 1, 12, 0, 0, CAIRO_TIMEZONE),
    };
  }, [cairoToday, selectedIso, rangeFromIso, rangeToIso, min, max]);

  const computeInitialMonth = useCallback((): TZDate => {
    const anchorIso =
      props.mode === 'single'
        ? selectedIso || cairoToday
        : rangeFromIso || rangeToIso || cairoToday;
    const candidate =
      isoToMonthStartTzDate(anchorIso) ?? isoToMonthStartTzDate(cairoToday) ?? startMonth;
    const candidateYm = getIsoYearMonthIndex(candidate);
    if (candidateYm < getIsoYearMonthIndex(startMonth)) return startMonth;
    if (candidateYm > getIsoYearMonthIndex(endMonth)) return endMonth;
    return candidate;
  }, [props.mode, selectedIso, rangeFromIso, rangeToIso, cairoToday, startMonth, endMonth]);

  const [displayedMonth, setDisplayedMonth] = useState<TZDate>(() => computeInitialMonth());
  const prevMonthYmRef = useRef<number>(getIsoYearMonthIndex(displayedMonth));

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    setMountedRoot(document.getElementById('app-shell-modal-root') ?? document.body);
    setInsideDialog(Boolean(anchorRef.current?.closest('[role="dialog"]')));
  }, [open, anchorRef]);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!wasOpen && open) {
      restoreOnCloseRef.current = true;
      const initial = computeInitialMonth();
      setDisplayedMonth(initial);
      prevMonthYmRef.current = getIsoYearMonthIndex(initial);
    }
  }, [open, computeInitialMonth]);

  const triggerMonthSlide = useCallback((direction: 'next' | 'prev') => {
    const grid = calendarHostRef.current?.querySelector('.diwan-rdp-month-grid');
    if (!(grid instanceof HTMLElement)) return;
    grid.classList.remove('diwan-month-slide-next', 'diwan-month-slide-prev');
    void grid.offsetWidth;
    grid.classList.add(direction === 'next' ? 'diwan-month-slide-next' : 'diwan-month-slide-prev');
  }, []);

  const handleMonthChange = useCallback(
    (nextMonth: Date) => {
      const nextTz = isoToMonthStartTzDate(dateToCairoIso(nextMonth));
      if (!nextTz) return;
      const nextYm = getIsoYearMonthIndex(nextTz);
      const prevYm = prevMonthYmRef.current;
      prevMonthYmRef.current = nextYm;
      setDisplayedMonth(nextTz);
      if (nextYm !== prevYm) {
        triggerMonthSlide(nextYm > prevYm ? 'next' : 'prev');
      }
    },
    [triggerMonthSlide]
  );

  const disabledMatchers = useMemo<Matcher[]>(() => {
    const matchers: Matcher[] = [];
    const minTz = min ? isoToCairoNoonTzDate(min) : null;
    const maxTz = max ? isoToCairoNoonTzDate(max) : null;
    if (minTz) matchers.push({ before: minTz });
    if (maxTz) matchers.push({ after: maxTz });
    return matchers;
  }, [min, max]);

  const classNames = useMemo(
    () => ({
      [UI.Root]: 'diwan-rdp',
      [UI.Months]: 'diwan-rdp-months',
      [UI.Month]: 'diwan-rdp-month',
      [UI.MonthCaption]: 'diwan-rdp-month-caption',
      [UI.Dropdowns]: 'diwan-rdp-dropdowns',
      [UI.DropdownRoot]: 'diwan-rdp-dropdown-root',
      [UI.Dropdown]: 'diwan-rdp-dropdown',
      [UI.CaptionLabel]: 'diwan-rdp-caption-label',
      [UI.MonthsDropdown]: 'diwan-rdp-months-dropdown',
      [UI.YearsDropdown]: 'diwan-rdp-years-dropdown',
      [UI.PreviousMonthButton]: 'diwan-rdp-nav-btn diwan-rdp-prev',
      [UI.NextMonthButton]: 'diwan-rdp-nav-btn diwan-rdp-next',
      [UI.Chevron]: 'diwan-rdp-chevron',
      [UI.MonthGrid]: 'diwan-rdp-month-grid',
      [UI.Weekdays]: 'diwan-rdp-weekdays',
      [UI.Weekday]: 'diwan-rdp-weekday',
      [UI.Weeks]: 'diwan-rdp-weeks',
      [UI.Week]: 'diwan-rdp-week',
      [UI.Day]: 'diwan-rdp-day',
      [UI.DayButton]: 'diwan-rdp-day-btn',
      [DayFlag.today]: 'diwan-rdp-today',
      [DayFlag.outside]: 'diwan-rdp-outside',
      [DayFlag.disabled]: 'diwan-rdp-disabled',
      [DayFlag.hidden]: 'diwan-rdp-hidden',
      [DayFlag.focused]: 'diwan-rdp-focused',
      [SelectionState.selected]: 'diwan-rdp-selected',
      [SelectionState.range_start]: 'diwan-rdp-range-start',
      [SelectionState.range_end]: 'diwan-rdp-range-end',
      [SelectionState.range_middle]: 'diwan-rdp-range-middle',
    }),
    []
  );

  const formatters = useMemo(
    () => ({
      formatWeekdayName: (weekday: Date) =>
        EGYPTIAN_WEEKDAYS_SHORT_SAT_FIRST[getWeekdayIndexSatFirstFromDate(weekday)] ?? '',
      formatMonthDropdown: (month: Date) => {
        const idx = parseInt(dateToCairoIso(month).slice(5, 7), 10) - 1;
        return EGYPTIAN_MONTHS_AR[idx] ?? '';
      },
      formatDay: (date: Date) =>
        toArabicIndicDigits(parseInt(dateToCairoIso(date).slice(8, 10), 10)),
      formatYearDropdown: (year: Date) =>
        toArabicIndicDigits(dateToCairoIso(year).slice(0, 4)),
    }),
    []
  );

  const labels = useMemo(
    () => ({
      labelDayButton: (date: Date, modifiers: Record<string, boolean>) =>
        formatCairoAccessibleDayLabel(dateToCairoIso(date), {
          today: Boolean(modifiers.today),
          selected: Boolean(modifiers.selected),
          rangeStart: Boolean(modifiers.range_start),
          rangeEnd: Boolean(modifiers.range_end),
          rangeMiddle: Boolean(modifiers.range_middle),
          disabled: Boolean(modifiers.disabled),
        }),
      labelPrevious: (month: Date | undefined) =>
        month
          ? `الشهر السابق، ${formatIsoMonthYearArabic(dateToCairoIso(month))}`
          : 'الشهر السابق',
      labelNext: (month: Date | undefined) =>
        month
          ? `الشهر التالي، ${formatIsoMonthYearArabic(dateToCairoIso(month))}`
          : 'الشهر التالي',
      labelMonthDropdown: () => 'اختر الشهر',
      labelYearDropdown: () => 'اختر السنة',
      labelGrid: (month: Date) =>
        `تقويم ${formatIsoMonthYearArabic(dateToCairoIso(month))}`,
    }),
    []
  );

  const components = useMemo(
    () => ({
      Weekday: CalendarWeekday,
      DayButton: DiwanDayButton,
      Chevron: DiwanChevron,
    }),
    []
  );

  const singleSelectedTz = useMemo(
    () => (props.mode === 'single' ? (isoToCairoNoonTzDate(selectedIso) ?? undefined) : undefined),
    [props.mode, selectedIso]
  );

  const rangeSelectedTz = useMemo<DateRange | undefined>(() => {
    if (props.mode !== 'range') return undefined;
    const from = rangeFromIso ? (isoToCairoNoonTzDate(rangeFromIso) ?? undefined) : undefined;
    const to = rangeToIso ? (isoToCairoNoonTzDate(rangeToIso) ?? undefined) : undefined;
    if (!from && !to) return undefined;
    return { from, to };
  }, [props.mode, rangeFromIso, rangeToIso]);

  const restoreFocus = useCallback(() => {
    const target = restoreFocusRef?.current;
    if (target && target.isConnected && !target.closest('[inert]') && typeof target.focus === 'function') {
      target.focus();
    }
  }, [restoreFocusRef]);

  const closeOverlay = useCallback(
    (shouldRestoreFocus: boolean) => {
      restoreOnCloseRef.current = shouldRestoreFocus;
      if (props.mode === 'range') {
        props.onCancelRange();
      }
      onOpenChange(false);
    },
    [onOpenChange, props]
  );

  // The parent dialog can still own Radix's document-level Escape listener
  // during the first paint of the portal. Protect the draft from that first key.
  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    const parent = anchorRef.current?.closest('[role="dialog"]');
    if (!parent) return;
    const onNestedEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (parent.closest('[inert]')) return;
      const surface = calendarHostRef.current?.closest('[role="dialog"]');
      const target = event.target;
      if (!surface || !(target instanceof Node)) return;
      if (target !== document.body && !parent.contains(target) && !surface.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      closeOverlay(true);
    };
    window.addEventListener('keydown', onNestedEscape, true);
    return () => window.removeEventListener('keydown', onNestedEscape, true);
  }, [open, anchorRef, closeOverlay]);

  const handleCloseAutoFocus = useCallback(
    (e: Event) => {
      if (!restoreOnCloseRef.current) return;
      const target = restoreFocusRef?.current;
      if (target && target.isConnected && !target.closest('[inert]')) {
        e.preventDefault();
        target.focus();
      }
    },
    [restoreFocusRef]
  );

  const handleSinglePick = useCallback(
    (iso: string) => {
      if (props.mode !== 'single') return;
      props.onSelectSingle(iso);
      restoreOnCloseRef.current = true;
      onOpenChange(false);
      requestAnimationFrame(() => restoreFocus());
    },
    [props, onOpenChange, restoreFocus]
  );

  const handleRangeDayClick = useCallback(
    (date: Date, modifiers: Record<string, boolean>) => {
      if (props.mode !== 'range' || modifiers.disabled) return;
      const clickedIso = dateToCairoIso(date);
      if (!rangeFromIso || (rangeFromIso && rangeToIso)) {
        props.onSelectRangeDraft(clickedIso, '');
      } else if (clickedIso < rangeFromIso) {
        props.onSelectRangeDraft(clickedIso, rangeFromIso);
      } else {
        props.onSelectRangeDraft(rangeFromIso, clickedIso);
      }
    },
    [props, rangeFromIso, rangeToIso]
  );

  const renderBody = () => (
    <div ref={calendarHostRef} dir="rtl" lang="ar-EG" className="space-y-2.5">
      {props.mode === 'single' ? (
        <DayPicker
          mode="single"
          required
          selected={singleSelectedTz}
          onSelect={(date: Date) => {
            handleSinglePick(dateToCairoIso(date));
          }}
          locale={arEG}
          dir="rtl"
          weekStartsOn={6}
          numerals="arab"
          timeZone={CAIRO_TIMEZONE}
          today={todayTz}
          month={displayedMonth}
          onMonthChange={handleMonthChange}
          startMonth={startMonth}
          endMonth={endMonth}
          captionLayout="dropdown"
          navLayout="around"
          showOutsideDays
          disabled={disabledMatchers}
          classNames={classNames}
          formatters={formatters}
          labels={labels}
          components={components}
        />
      ) : (
        <DayPicker
          mode="range"
          selected={rangeSelectedTz}
          onSelect={() => {
            // Driven deterministically via onDayClick to keep draft isolated and predictable.
          }}
          onDayClick={handleRangeDayClick}
          locale={arEG}
          dir="rtl"
          weekStartsOn={6}
          numerals="arab"
          timeZone={CAIRO_TIMEZONE}
          today={todayTz}
          month={displayedMonth}
          onMonthChange={handleMonthChange}
          startMonth={startMonth}
          endMonth={endMonth}
          captionLayout="dropdown"
          navLayout="around"
          showOutsideDays
          disabled={disabledMatchers}
          classNames={classNames}
          formatters={formatters}
          labels={labels}
          components={components}
        />
      )}

      {props.mode === 'single' ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#DFE6DF] pt-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {canPickToday && (
              <button
                type="button"
                onClick={() => handleSinglePick(cairoToday)}
                className="min-h-[44px] rounded-[10px] border border-[#CADBD2] bg-[#E9F3ED] px-3 py-1.5 text-sm font-semibold text-[#15594B] transition-colors hover:bg-[#DCECE3]"
              >
                اليوم
              </button>
            )}
            {canPickTomorrow && (
              <button
                type="button"
                onClick={() => handleSinglePick(cairoTomorrow)}
                className="min-h-[44px] rounded-[10px] border border-[#DFE6DF] bg-[#F5F6F2] px-3 py-1.5 text-sm font-medium text-[#162E2A] transition-colors hover:bg-[#E9F3ED]"
              >
                غدًا
              </button>
            )}
          </div>
          {clearable && selectedIso && (
            <button
              type="button"
              onClick={() => {
                props.onClear?.();
                restoreOnCloseRef.current = true;
                onOpenChange(false);
                requestAnimationFrame(() => restoreFocus());
              }}
              className="min-h-[44px] rounded-[10px] border border-[#E7C6BF] bg-[#FCECE8] px-3 py-1.5 text-sm font-medium text-[#A83828] transition-colors hover:bg-[#F9DDD6]"
            >
              مسح
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-2.5 border-t border-[#DFE6DF] pt-2.5">
          <p className="text-sm text-[#586E68]" aria-live="polite">
            {rangeFromIso && rangeToIso
              ? `الفترة: من ${formatIsoToArabicDmy(rangeFromIso)} إلى ${formatIsoToArabicDmy(rangeToIso)}`
              : rangeFromIso
                ? `يوم واحد: ${formatIsoToArabicDmy(rangeFromIso)} (اختر يومًا آخر أو طبّق يومًا واحدًا)`
                : 'اختر تاريخ البداية والنهاية'}
          </p>
          {props.rangeError && (
            <p role="alert" className="text-sm font-medium text-[#A83828]">
              {props.rangeError}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {canPickToday && (
                <button
                  type="button"
                  onClick={() => props.onSelectRangeDraft(cairoToday, cairoToday)}
                  className="min-h-[44px] rounded-[10px] border border-[#CADBD2] bg-[#E9F3ED] px-3 py-1.5 text-sm font-semibold text-[#15594B] transition-colors hover:bg-[#DCECE3]"
                >
                  اليوم
                </button>
              )}
              {canPickTomorrow && (
                <button
                  type="button"
                  onClick={() => props.onSelectRangeDraft(cairoTomorrow, cairoTomorrow)}
                  className="min-h-[44px] rounded-[10px] border border-[#DFE6DF] bg-[#F5F6F2] px-3 py-1.5 text-sm font-medium text-[#162E2A] transition-colors hover:bg-[#E9F3ED]"
                >
                  غدًا
                </button>
              )}
              {clearable && (rangeFromIso || rangeToIso) && (
                <button
                  type="button"
                  onClick={() => props.onSelectRangeDraft('', '')}
                  className="min-h-[44px] rounded-[10px] border border-[#E7C6BF] bg-[#FCECE8] px-3 py-1.5 text-sm font-medium text-[#A83828] transition-colors hover:bg-[#F9DDD6]"
                >
                  مسح
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => closeOverlay(true)}
                className="min-h-[44px] rounded-[10px] border border-[#DFE6DF] bg-white px-3.5 py-1.5 text-sm font-medium text-[#162E2A] transition-colors hover:bg-[#F5F6F2]"
              >
                إلغاء
              </button>
              <button
                type="button"
                disabled={Boolean(props.rangeError) || (!clearable && !rangeFromIso)}
                onClick={() => {
                  props.onApplyRange();
                  restoreOnCloseRef.current = true;
                  onOpenChange(false);
                  requestAnimationFrame(() => restoreFocus());
                }}
                className="min-h-[44px] rounded-[10px] bg-[#15594B] px-4 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-[#0D473B] disabled:cursor-not-allowed disabled:opacity-50"
              >
                تطبيق النطاق
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  if (isMobile) {
    return (
      <Dialog.Root
        open={open}
        modal={true}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            closeOverlay(true);
          } else {
            onOpenChange(true);
          }
        }}
      >
        {mountedRoot && open && (
          <Dialog.Portal container={mountedRoot}>
            <Dialog.Overlay
              className="diwan-date-backdrop diwan-backdrop-in fixed inset-0 z-[60] bg-black/50 backdrop-blur-xs print:hidden"
              style={{ pointerEvents: 'auto' }}
            />
            <Dialog.Content
              id={id}
              dir="rtl"
              lang="ar-EG"
              aria-modal="true"
              style={{ pointerEvents: 'auto' }}
              onEscapeKeyDown={(e) => {
                e.stopPropagation();
                restoreOnCloseRef.current = true;
              }}
              onPointerDownOutside={() => {
                restoreOnCloseRef.current = false;
              }}
              onCloseAutoFocus={handleCloseAutoFocus}
              className="diwan-date-sheet diwan-sheet-in fixed inset-x-0 bottom-0 z-[61] max-h-[85dvh] overflow-y-auto rounded-t-[20px] border-t border-[#DFE6DF] bg-white px-3 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))] text-[#162E2A] shadow-2xl outline-none print:hidden"
            >
              <div
                aria-hidden="true"
                className="mx-auto mb-2 h-1.5 w-11 rounded-full bg-[#CBD5CE]"
              />
              <div className="mb-2 flex items-center justify-between gap-2 border-b border-[#DFE6DF] pb-2">
                <Dialog.Title className="text-base font-bold text-[#162E2A]">
                  {title}
                </Dialog.Title>
                <Dialog.Description className="sr-only">
                  استخدم أزرار الأسهم للتنقل بين الأيام، PageUp وPageDown للتنقل بين الشهور، Enter للاختيار، وEscape للإغلاق.
                </Dialog.Description>
                <button
                  type="button"
                  aria-label="إغلاق التقويم"
                  onClick={() => closeOverlay(true)}
                  className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[10px] border border-[#DFE6DF] bg-[#F5F6F2] text-[#162E2A] transition-colors hover:bg-[#E9F3ED]"
                >
                  <svg
                    aria-hidden="true"
                    width={18}
                    height={18}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2.2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
              </div>
              {renderBody()}
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </Dialog.Root>
    );
  }

  return (
    <Popover.Root
      open={open}
      modal={insideDialog}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          closeOverlay(restoreOnCloseRef.current);
        } else {
          onOpenChange(true);
        }
      }}
    >
      <Popover.Anchor virtualRef={anchorRef} />
      {mountedRoot && open && (
        <Popover.Portal container={mountedRoot}>
          <Popover.Content
            id={id}
            dir="rtl"
            lang="ar-EG"
            side="bottom"
            align="start"
            sideOffset={6}
            collisionPadding={12}
            avoidCollisions={true}
            aria-label={title}
            aria-describedby={descriptionId}
            style={{ pointerEvents: 'auto' }}
            onEscapeKeyDown={(e) => {
              e.stopPropagation();
              restoreOnCloseRef.current = true;
            }}
            onPointerDownOutside={(e) => {
              const target = e.target as Node | null;
              if (!insideDialog && target && fieldContainerRef?.current?.contains(target)) {
                e.preventDefault();
                return;
              }
              restoreOnCloseRef.current = false;
            }}
            onInteractOutside={(e) => {
              const target = e.target as Node | null;
              if (!insideDialog && target && fieldContainerRef?.current?.contains(target)) {
                e.preventDefault();
                return;
              }
              restoreOnCloseRef.current = false;
            }}
            onCloseAutoFocus={handleCloseAutoFocus}
            className="diwan-date-popover z-[62] w-[min(22rem,calc(100vw-1.5rem))] max-h-[min(calc(100dvh-1.5rem),var(--radix-popover-content-available-height,calc(100dvh-1.5rem)))] overflow-y-auto overscroll-contain rounded-[16px] border border-[#DFE6DF] bg-white p-3 text-[#162E2A] shadow-xl outline-none print:hidden"
          >
            <p id={descriptionId} className="sr-only">
              استخدم أزرار الأسهم للتنقل بين الأيام، PageUp وPageDown للتنقل بين الشهور، Enter للاختيار، وEscape للإغلاق.
            </p>
            {renderBody()}
          </Popover.Content>
        </Popover.Portal>
      )}
    </Popover.Root>
  );
}
