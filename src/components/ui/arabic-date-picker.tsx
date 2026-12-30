'use client';

import React, { forwardRef, useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArabicCalendarSurface } from '@/components/ui/arabic-calendar-surface';
import {
  formatIsoToArabicDmy,
  normalizeToAsciiDigits,
  parseArabicDateInput,
  stripDirectionalMarks,
} from '@/lib/arabic-date-input';

const DMY_PREFIX_RE = /^\s*\d{1,2}(?:([/.-])\s*\d{0,2}(?:\1\s*\d{0,3})?)?\s*$/;
const ISO_PREFIX_RE = /^\s*\d{3,4}(?:([/.-])\s*\d{0,2}(?:\1\s*0?)?)?\s*$/;

function isDateInputPrefix(raw: string): boolean {
  const cleaned = normalizeToAsciiDigits(stripDirectionalMarks(raw)).trim();
  if (!cleaned) return false;
  return /^\d{1,7}$/.test(cleaned) || DMY_PREFIX_RE.test(cleaned) || ISO_PREFIX_RE.test(cleaned);
}

export interface ArabicDateFieldProps {
  id?: string;
  name?: string;
  value: string;
  onChange: (nextIso: string) => void;
  min?: string;
  max?: string;
  required?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  clearable?: boolean;
  compact?: boolean;
  ariaLabel?: string;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  dataTestId?: string;
  className?: string;
  inputClassName?: string;
  placeholder?: string;
  onValidityChange?: (isValid: boolean, error: string | null) => void;
  onBlur?: (e: React.FocusEvent<HTMLInputElement>) => void;
  hideTrigger?: boolean;
  onRequestOpenCalendar?: (opener: HTMLElement | null) => void;
  showErrorTrigger?: number;
  syncVersion?: number;
}

export const ArabicDateField = forwardRef<HTMLInputElement, ArabicDateFieldProps>(
  function ArabicDateField(
    {
      id,
      name,
      value,
      onChange,
      min,
      max,
      required = false,
      disabled = false,
      readOnly = false,
      clearable,
      compact = false,
      ariaLabel,
      ariaInvalid,
      ariaDescribedBy,
      dataTestId,
      className,
      inputClassName,
      placeholder,
      onValidityChange,
      onBlur,
      hideTrigger = false,
      onRequestOpenCalendar,
      showErrorTrigger = 0,
      syncVersion = 0,
    },
    forwardedRef
  ) {
    const reactId = useId();
    const hintId = `${id ?? reactId}-date-hint`;
    const errorId = `${id ?? reactId}-date-error`;
    const calendarId = `${id ?? reactId}-calendar`;

    const resolvedClearable = clearable ?? !required;
    const localInputRef = useRef<HTMLInputElement | null>(null);
    const fieldContainerRef = useRef<HTMLDivElement | null>(null);
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const openerRef = useRef<HTMLElement | null>(null);
    const isFocusedRef = useRef(false);
    const localErrorRef = useRef<string | null>(null);
    const onValidityChangeRef = useRef(onValidityChange);
    onValidityChangeRef.current = onValidityChange;

    const [rawText, setRawText] = useState<string>(() => formatIsoToArabicDmy(value));
    const [localError, setLocalError] = useState<string | null>(null);
    const [errorVisible, setErrorVisible] = useState(false);
    const [open, setOpen] = useState(false);

    const valueRef = useRef(value);
    const rawTextRef = useRef(rawText);
    const prevValueRef = useRef(value);
    const prevMinRef = useRef(min);
    const prevMaxRef = useRef(max);
    const prevSyncVersionRef = useRef(syncVersion);
    const prevShowErrorTriggerRef = useRef(showErrorTrigger);
    valueRef.current = value;
    rawTextRef.current = rawText;

    const setErrorState = useCallback((nextError: string | null, visible: boolean) => {
      localErrorRef.current = nextError;
      setLocalError(nextError);
      setErrorVisible(Boolean(nextError) && visible);
      const inputEl = localInputRef.current;
      if (inputEl) {
        inputEl.setCustomValidity(nextError ?? '');
      }
    }, []);

    const setMergedInputRef = useCallback(
      (node: HTMLInputElement | null) => {
        localInputRef.current = node;
        if (typeof forwardedRef === 'function') {
          forwardedRef(node);
        } else if (forwardedRef) {
          forwardedRef.current = node;
        }
      },
      [forwardedRef]
    );

    // Synchronize external value / syncVersion changes, and re-validate on min/max changes
    // without wiping an unfocused invalid draft.
    useEffect(() => {
      const valueChanged = prevValueRef.current !== value;
      const boundsChanged = prevMinRef.current !== min || prevMaxRef.current !== max;
      const syncChanged = prevSyncVersionRef.current !== syncVersion;
      prevValueRef.current = value;
      prevMinRef.current = min;
      prevMaxRef.current = max;
      prevSyncVersionRef.current = syncVersion;

      if (syncChanged) {
        setRawText(formatIsoToArabicDmy(value));
        if (localErrorRef.current !== null) {
          setErrorState(null, false);
          onValidityChangeRef.current?.(true, null);
        }
        return;
      }

      if (valueChanged) {
        if (isFocusedRef.current) {
          const parsedCurrent = parseArabicDateInput(rawTextRef.current, { min, max });
          if (
            (parsedCurrent.status === 'valid' && parsedCurrent.iso === value) ||
            (parsedCurrent.status === 'empty' && value === '')
          ) {
            return;
          }
        }
        setRawText(formatIsoToArabicDmy(value));
        if (localErrorRef.current !== null) {
          setErrorState(null, false);
          onValidityChangeRef.current?.(true, null);
        }
        return;
      }

      if (boundsChanged && rawTextRef.current.trim()) {
        const reparsed = parseArabicDateInput(rawTextRef.current, { min, max });
        if (reparsed.status === 'valid' || reparsed.status === 'empty') {
          if (localErrorRef.current !== null) {
            setErrorState(null, false);
            onValidityChangeRef.current?.(true, null);
          }
        } else {
          const showNow =
            reparsed.status === 'out_of_bounds' ||
            !isFocusedRef.current ||
            !isDateInputPrefix(rawTextRef.current);
          setErrorState(reparsed.error, showNow);
          onValidityChangeRef.current?.(false, reparsed.error);
        }
      }
    }, [value, min, max, syncVersion, setErrorState]);

    // Allow non-form callers to force revealing a suppressed partial-prefix error on Save/Confirm/Approve.
    useEffect(() => {
      if (prevShowErrorTriggerRef.current === showErrorTrigger) return;
      prevShowErrorTriggerRef.current = showErrorTrigger;
      if (localErrorRef.current) {
        setErrorVisible(true);
      }
    }, [showErrorTrigger]);

    // Capture-phase submit blocking (works even on <form noValidate>) + form reset handling.
    useEffect(() => {
      const inputEl = localInputRef.current;
      const form = inputEl?.form;
      if (!form || !inputEl) return;

      const handleSubmit = (e: Event) => {
        if (!localErrorRef.current) return;
        if (inputEl.disabled || inputEl.matches(':disabled')) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        setErrorVisible(true);
        inputEl.focus();
      };

      const handleReset = () => {
        setRawText(formatIsoToArabicDmy(valueRef.current));
        setErrorState(null, false);
        onValidityChangeRef.current?.(true, null);
      };

      form.addEventListener('submit', handleSubmit, true);
      form.addEventListener('reset', handleReset);
      return () => {
        form.removeEventListener('submit', handleSubmit, true);
        form.removeEventListener('reset', handleReset);
      };
    }, [setErrorState]);

    const isEffectivelyDisabled = useCallback(() => {
      return disabled || readOnly || Boolean(localInputRef.current?.matches(':disabled'));
    }, [disabled, readOnly]);

    const openCalendarFrom = useCallback(
      (opener: HTMLElement | null) => {
        if (isEffectivelyDisabled()) return;
        if (onRequestOpenCalendar) {
          onRequestOpenCalendar(opener);
          return;
        }
        openerRef.current = opener;
        setOpen((prev) => (opener === triggerRef.current ? !prev : true));
      },
      [isEffectivelyDisabled, onRequestOpenCalendar]
    );

    const handleInputChange = useCallback(
      (e: React.ChangeEvent<HTMLInputElement>) => {
        const nextRaw = e.target.value;
        const parsed = parseArabicDateInput(nextRaw, { min, max });
        const digits = normalizeToAsciiDigits(stripDirectionalMarks(nextRaw)).trim();
        // Leave partial edits and separated input alone, including pasted ISO dates.
        setRawText(parsed.status === 'valid' && /^\d{8}$/.test(digits)
          ? formatIsoToArabicDmy(parsed.iso)
          : nextRaw);

        if (parsed.status === 'empty') {
          setErrorState(null, false);
          onValidityChangeRef.current?.(true, null);
          // Explicitly non-clearable filters may be blank while being edited.
          // Required form fields must still propagate deletion for validation.
          if (clearable !== false && value !== '') {
            onChange('');
          }
          return;
        }

        if (parsed.status === 'valid') {
          setErrorState(null, false);
          onValidityChangeRef.current?.(true, null);
          onChange(parsed.iso);
          return;
        }

        // Suppress assertive role="alert" while actively typing a valid incomplete prefix.
        const shouldShowAlert =
          parsed.status === 'out_of_bounds' ||
          !isFocusedRef.current ||
          !isDateInputPrefix(nextRaw);
        setErrorState(parsed.error, shouldShowAlert);
        onValidityChangeRef.current?.(false, parsed.error);
      },
      [min, max, value, clearable, onChange, setErrorState]
    );

    const handleFocus = useCallback(() => {
      isFocusedRef.current = true;
    }, []);

    const handleBlur = useCallback(
      (e: React.FocusEvent<HTMLInputElement>) => {
        isFocusedRef.current = false;
        const parsed = parseArabicDateInput(rawTextRef.current, { min, max });
        if (parsed.status === 'valid') {
          setRawText(formatIsoToArabicDmy(parsed.iso));
          if (localErrorRef.current !== null) {
            setErrorState(null, false);
            onValidityChangeRef.current?.(true, null);
          }
        } else if (parsed.status === 'empty') {
          setRawText(clearable === false ? formatIsoToArabicDmy(value) : '');
          if (localErrorRef.current !== null) {
            setErrorState(null, false);
            onValidityChangeRef.current?.(true, null);
          }
        } else {
          setErrorState(parsed.error, true);
          onValidityChangeRef.current?.(false, parsed.error);
        }
        onBlur?.(e);
      },
      [min, max, clearable, value, setErrorState, onBlur]
    );

    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLInputElement>) => {
        if ((e.altKey && e.key === 'ArrowDown') || e.key === 'F4') {
          if (!isEffectivelyDisabled()) {
            e.preventDefault();
            openCalendarFrom(e.currentTarget);
          }
        }
      },
      [isEffectivelyDisabled, openCalendarFrom]
    );

    const handleSelectSingle = useCallback(
      (nextIso: string) => {
        setRawText(formatIsoToArabicDmy(nextIso));
        setErrorState(null, false);
        onValidityChangeRef.current?.(true, null);
        onChange(nextIso);
      },
      [onChange, setErrorState]
    );

    const handleClear = useCallback(() => {
      setRawText('');
      setErrorState(null, false);
      onValidityChangeRef.current?.(true, null);
      onChange('');
    }, [onChange, setErrorState]);

    const visibleLocalError = errorVisible ? localError : null;
    const describedByParts = [
      ariaDescribedBy,
      hintId,
      visibleLocalError ? errorId : undefined,
    ].filter(Boolean);
    const describedBy = describedByParts.length > 0 ? describedByParts.join(' ') : undefined;
    const effectiveInvalid = Boolean(visibleLocalError) || Boolean(ariaInvalid);
    const isoTransportValue = localError ? '' : value;

    return (
      <div className={`relative min-w-0 ${className ?? ''}`}>
        <div ref={fieldContainerRef} className="relative flex items-center gap-1 min-w-0">
          <input
            ref={setMergedInputRef}
            id={id}
            type="text"
            inputMode="numeric"
            dir="ltr"
            autoComplete="off"
            value={rawText}
            onChange={handleInputChange}
            onFocus={handleFocus}
            onBlur={handleBlur}
            onKeyDown={handleKeyDown}
            required={required}
            disabled={disabled}
            readOnly={readOnly}
            placeholder={placeholder ?? '٢٥/١٢/٢٠٢٦'}
            title={compact ? 'مثال: ٢٥/١٢/٢٠٢٦ (يوم ثم شهر ثم سنة)' : undefined}
            aria-label={ariaLabel}
            aria-invalid={effectiveInvalid || undefined}
            aria-describedby={describedBy}
            data-testid={dataTestId}
            data-iso-value={isoTransportValue}
            className={`min-h-[44px] min-w-0 flex-1 rounded-[9px] border border-[#74877E] bg-white px-3 py-2 text-right text-base text-[#162E2A] placeholder:text-[#586E68] transition-colors focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:bg-[#F5F6F2] disabled:text-[#586E68] ${
              inputClassName ?? ''
            } ${effectiveInvalid ? 'border-[#A83828]! bg-[#FCECE8]/40' : ''}`}
          />
          {!hideTrigger && (
            <button
              ref={triggerRef}
              type="button"
              disabled={disabled || readOnly}
              aria-label="فتح التقويم"
              aria-expanded={open}
              aria-haspopup="dialog"
              aria-controls={open ? calendarId : undefined}
              onClick={() => openCalendarFrom(triggerRef.current)}
              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[9px] border border-[#74877E] bg-white text-[#15594B] transition-colors hover:bg-[#E9F3ED] disabled:cursor-not-allowed disabled:opacity-50 print:hidden"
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
            </button>
          )}
        </div>

        {name ? (
          <input type="hidden" name={name} value={isoTransportValue} disabled={disabled} />
        ) : null}

        <span
          id={hintId}
          className={
            compact
              ? 'sr-only'
              : 'mt-0.5 block text-[0.875rem] leading-snug text-[#586E68] print:hidden'
          }
        >
          مثال: <bdi dir="ltr">٢٥/١٢/٢٠٢٦</bdi> (يوم ثم شهر ثم سنة)
        </span>

        {visibleLocalError && (
          <p
            id={errorId}
            role="alert"
            className={
              compact
                ? 'absolute right-0 top-full z-40 mt-1 w-[min(18rem,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] rounded-[9px] border border-[#E7C6BF] bg-[#FCECE8] px-2.5 py-1.5 text-[0.875rem] font-medium text-[#A83828] shadow-md print:hidden'
                : 'mt-1 text-[0.875rem] font-medium text-[#A83828] print:hidden'
            }
          >
            {visibleLocalError}
          </p>
        )}

        {!hideTrigger && (
          <ArabicCalendarSurface
            id={calendarId}
            mode="single"
            open={open}
            onOpenChange={setOpen}
            anchorRef={fieldContainerRef}
            fieldContainerRef={fieldContainerRef}
            restoreFocusRef={openerRef}
            selectedIso={localError ? '' : value}
            onSelectSingle={handleSelectSingle}
            onClear={handleClear}
            min={min}
            max={max}
            clearable={resolvedClearable}
            title="اختر التاريخ"
          />
        )}
      </div>
    );
  }
);
