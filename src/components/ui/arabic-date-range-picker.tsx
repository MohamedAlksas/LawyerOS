'use client';

import React, { useCallback, useId, useMemo, useRef, useState } from 'react';
import { ArabicCalendarSurface } from '@/components/ui/arabic-calendar-surface';
import { ArabicDateField } from '@/components/ui/arabic-date-picker';
import { isIsoWithinBounds } from '@/lib/arabic-date-input';

export interface ArabicDateRangeFieldProps {
  fromId?: string;
  toId?: string;
  fromLabel?: string;
  toLabel?: string;
  fromTestId?: string;
  toTestId?: string;
  fromValue: string;
  toValue: string;
  onChangeFrom: (nextIso: string) => void;
  onChangeTo: (nextIso: string) => void;
  onChangeRange: (nextFromIso: string, nextToIso: string) => void;
  fromRef?: React.Ref<HTMLInputElement>;
  toRef?: React.Ref<HTMLInputElement>;
  fromAriaInvalid?: boolean;
  toAriaInvalid?: boolean;
  fromAriaDescribedBy?: string;
  toAriaDescribedBy?: string;
  min?: string;
  max?: string;
  clearable?: boolean;
  disabled?: boolean;
  required?: boolean;
  fromError?: string | null;
  toError?: string | null;
  fromShowErrorTrigger?: number;
  toShowErrorTrigger?: number;
  onValidityChange?: (side: 'from' | 'to', isValid: boolean, error: string | null) => void;
  className?: string;
  inputClassName?: string;
  rangeTriggerLabel?: string;
  rangeTriggerTestId?: string;
  labelClassName?: string;
  compact?: boolean;
}

export function ArabicDateRangeField({
  fromId,
  toId,
  fromLabel = 'من تاريخ',
  toLabel = 'إلى تاريخ',
  fromTestId,
  toTestId,
  fromValue,
  toValue,
  onChangeFrom,
  onChangeTo,
  onChangeRange,
  fromRef,
  toRef,
  fromAriaInvalid,
  toAriaInvalid,
  fromAriaDescribedBy,
  toAriaDescribedBy,
  min,
  max,
  clearable = true,
  disabled = false,
  required = false,
  fromError,
  toError,
  fromShowErrorTrigger = 0,
  toShowErrorTrigger = 0,
  onValidityChange,
  className,
  inputClassName,
  rangeTriggerLabel = 'اختيار الفترة من التقويم',
  rangeTriggerTestId,
  labelClassName,
  compact = false,
}: ArabicDateRangeFieldProps) {
  const reactId = useId();
  const calendarId = `${fromId ?? reactId}-range-calendar`;
  const resolvedFromId = fromId ?? `${reactId}-from`;
  const resolvedToId = toId ?? `${reactId}-to`;
  const fromCallerErrorId = `${resolvedFromId}-caller-error`;
  const toCallerErrorId = `${resolvedToId}-caller-error`;

  const anchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const [draftFrom, setDraftFrom] = useState('');
  const [draftTo, setDraftTo] = useState('');
  const [syncVersion, setSyncVersion] = useState(0);

  const handleOpen = useCallback(
    (opener: HTMLElement | null) => {
      if (disabled) return;
      openerRef.current = opener ?? triggerRef.current;
      setDraftFrom(fromValue);
      setDraftTo(toValue);
      setOpen(true);
    },
    [disabled, fromValue, toValue]
  );

  const handleToggle = useCallback(() => {
    if (disabled) return;
    if (open) {
      setOpen(false);
      return;
    }
    handleOpen(triggerRef.current);
  }, [disabled, open, handleOpen]);

  const handleCancel = useCallback(() => {
    setDraftFrom(fromValue);
    setDraftTo(toValue);
  }, [fromValue, toValue]);

  const draftError = useMemo(() => {
    if (draftFrom && !isIsoWithinBounds(draftFrom, { min, max })) {
      return 'تاريخ البداية خارج النطاق المسموح به.';
    }
    if (draftTo && !isIsoWithinBounds(draftTo, { min, max })) {
      return 'تاريخ النهاية خارج النطاق المسموح به.';
    }
    if (draftFrom && draftTo && draftFrom > draftTo) {
      return 'تاريخ البداية يجب ألا يكون بعد تاريخ النهاية.';
    }
    return null;
  }, [draftFrom, draftTo, min, max]);

  const handleApply = useCallback(() => {
    if (draftError) return;
    let nextFrom = draftFrom;
    let nextTo = draftTo;
    if (nextFrom && !nextTo) {
      nextTo = nextFrom;
    } else if (!nextFrom && nextTo) {
      nextFrom = nextTo;
    }
    setSyncVersion((v) => v + 1);
    onChangeRange(nextFrom, nextTo);
  }, [draftError, draftFrom, draftTo, onChangeRange]);

  const defaultLabelClass =
    labelClassName ?? 'block text-[0.875rem] font-medium text-[#586E68] mb-1';
  const resolvedFromDescribedBy = [fromAriaDescribedBy, fromError ? fromCallerErrorId : undefined]
    .filter(Boolean)
    .join(' ') || undefined;
  const resolvedToDescribedBy = [toAriaDescribedBy, toError ? toCallerErrorId : undefined]
    .filter(Boolean)
    .join(' ') || undefined;

  return (
    <div ref={anchorRef} className={`flex flex-wrap items-end gap-2 min-w-0 ${className ?? ''}`}>
      <div className="w-full min-w-0 sm:w-auto sm:min-w-[9.5rem] flex-1">
        <label htmlFor={resolvedFromId} className={defaultLabelClass}>
          {fromLabel}
        </label>
        <ArabicDateField
          ref={fromRef}
          id={resolvedFromId}
          value={fromValue}
          onChange={onChangeFrom}
          min={min}
          max={max}
          required={required}
          disabled={disabled}
          clearable={clearable}
          compact={compact}
          hideTrigger
          onRequestOpenCalendar={handleOpen}
          ariaInvalid={fromAriaInvalid}
          ariaDescribedBy={resolvedFromDescribedBy}
          dataTestId={fromTestId}
          inputClassName={inputClassName}
          showErrorTrigger={fromShowErrorTrigger}
          syncVersion={syncVersion}
          onValidityChange={(isValid, err) => onValidityChange?.('from', isValid, err)}
        />
        {fromError && (
          <p id={fromCallerErrorId} className="mt-1 text-[0.875rem] font-medium text-[#A83828]" role="alert">
            {fromError}
          </p>
        )}
      </div>

      <div className="w-full min-w-0 sm:w-auto sm:min-w-[9.5rem] flex-1">
        <label htmlFor={resolvedToId} className={defaultLabelClass}>
          {toLabel}
        </label>
        <ArabicDateField
          ref={toRef}
          id={resolvedToId}
          value={toValue}
          onChange={onChangeTo}
          min={min}
          max={max}
          required={required}
          disabled={disabled}
          clearable={clearable}
          compact={compact}
          hideTrigger
          onRequestOpenCalendar={handleOpen}
          ariaInvalid={toAriaInvalid}
          ariaDescribedBy={resolvedToDescribedBy}
          dataTestId={toTestId}
          inputClassName={inputClassName}
          showErrorTrigger={toShowErrorTrigger}
          syncVersion={syncVersion}
          onValidityChange={(isValid, err) => onValidityChange?.('to', isValid, err)}
        />
        {toError && (
          <p id={toCallerErrorId} className="mt-1 text-[0.875rem] font-medium text-[#A83828]" role="alert">
            {toError}
          </p>
        )}
      </div>

      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={rangeTriggerLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? calendarId : undefined}
        data-testid={rangeTriggerTestId}
        onClick={handleToggle}
        className={`inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1.5 rounded-[9px] border border-[#74877E] bg-white px-3 text-sm font-medium text-[#15594B] transition-colors hover:bg-[#E9F3ED] disabled:cursor-not-allowed disabled:opacity-50 print:hidden ${
          compact ? '' : 'mb-[1.45rem]'
        }`}
      >
        <svg
          aria-hidden="true"
          width={18}
          height={18}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
          <line x1="16" y1="2" x2="16" y2="6" />
          <line x1="8" y1="2" x2="8" y2="6" />
          <line x1="3" y1="10" x2="21" y2="10" />
        </svg>
        <span className="hidden sm:inline">{rangeTriggerLabel}</span>
      </button>

      <ArabicCalendarSurface
        id={calendarId}
        mode="range"
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        restoreFocusRef={openerRef}
        rangeFromIso={draftFrom}
        rangeToIso={draftTo}
        onSelectRangeDraft={(nextFrom, nextTo) => {
          setDraftFrom(nextFrom);
          setDraftTo(nextTo);
        }}
        onApplyRange={handleApply}
        onCancelRange={handleCancel}
        rangeError={draftError}
        min={min}
        max={max}
        clearable={clearable}
        title="اختر الفترة"
      />
    </div>
  );
}
