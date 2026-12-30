'use client';

import React, { forwardRef, useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArabicCalendarSurface } from '@/components/ui/arabic-calendar-surface';
import {
  formatIsoToArabicDmy,
  parseArabicDateInput,
} from '@/lib/arabic-date-input';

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
  onRequestOpenCalendar?: () => void;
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

    const [rawText, setRawText] = useState<string>(() => formatIsoToArabicDmy(value));
    const [localError, setLocalError] = useState<string | null>(null);
    const [open, setOpen] = useState(false);

    const valueRef = useRef(value);
    const prevValueRef = useRef(value);
    valueRef.current = value;

    const setErrorState = useCallback((nextError: string | null) => {
      localErrorRef.current = nextError;
      setLocalError(nextError);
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

    // Sync display text when external value prop changes, without clobbering active typing
    // if the user's raw text already parses to that exact committed ISO date.
    useEffect(() => {
      const valueChanged = prevValueRef.current !== value;
      prevValueRef.current = value;
      if (isFocusedRef.current && !valueChanged) {
        return;
      }
      if (isFocusedRef.current) {
        const parsedCurrent = parseArabicDateInput(rawText, { min, max });
        if (
          (parsedCurrent.status === 'valid' && parsedCurrent.iso === value) ||
          (parsedCurrent.status === 'empty' && value === '')
        ) {
          return;
        }
      }
      setRawText(formatIsoToArabicDmy(value));
      if (localErrorRef.current !== null) {
        setErrorState(null);
        onValidityChange?.(true, null);
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [value, min, max]);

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
        inputEl.focus();
      };

      const handleReset = () => {
        setRawText(formatIsoToArabicDmy(valueRef.current));
        setErrorState(null);
        onValidityChange?.(true, null);
      };

      form.addEventListener('submit', handleSubmit, true);
      form.addEventListener('reset', handleReset);
      return () => {
        form.removeEventListener('submit', handleSubmit, true);
        form.removeEventListener('reset', handleReset);
      };
    }, [setErrorState, onValidityChange]);

    const isEffectivelyDisabled = useCallback(() => {
      return disabled || readOnly || Boolean(localInputRef.current?.matches(':disabled'));
    }, [disabled, readOnly]);

    const openCalendarFrom = useCallback(
      (opener: HTMLElement | null) => {
        if (isEffectivelyDisabled()) return;
        if (onRequestOpenCalendar) {
          onRequestOpenCalendar();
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
        setRawText(nextRaw);
        const parsed = parseArabicDateInput(nextRaw, { min, max });

        if (parsed.status === 'empty') {
          setErrorState(null);
          onValidityChange?.(true, null);
          if (value !== '') {
            onChange('');
          }
          return;
        }

        if (parsed.status === 'valid') {
          setErrorState(null);
          onValidityChange?.(true, null);
          onChange(parsed.iso);
          return;
        }

        setErrorState(parsed.error);
        onValidityChange?.(false, parsed.error);
      },
      [min, max, value, onChange, onValidityChange, setErrorState]
    );

    const handleFocus = useCallback(() => {
      isFocusedRef.current = true;
    }, []);

    const handleBlur = useCallback(
      (e: React.FocusEvent<HTMLInputElement>) => {
        isFocusedRef.current = false;
        const parsed = parseArabicDateInput(rawText, { min, max });
        if (parsed.status === 'valid') {
          setRawText(formatIsoToArabicDmy(parsed.iso));
          if (localErrorRef.current !== null) {
            setErrorState(null);
            onValidityChange?.(true, null);
          }
        } else if (parsed.status === 'empty') {
          setRawText('');
          if (localErrorRef.current !== null) {
            setErrorState(null);
            onValidityChange?.(true, null);
          }
        } else {
          setErrorState(parsed.error);
          onValidityChange?.(false, parsed.error);
        }
        onBlur?.(e);
      },
      [rawText, min, max, setErrorState, onValidityChange, onBlur]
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
        setErrorState(null);
        onValidityChange?.(true, null);
        onChange(nextIso);
      },
      [onChange, onValidityChange, setErrorState]
    );

    const handleClear = useCallback(() => {
      setRawText('');
      setErrorState(null);
      onValidityChange?.(true, null);
      onChange('');
    }, [onChange, onValidityChange, setErrorState]);

    const describedByParts = [
      ariaDescribedBy,
      hintId,
      localError ? errorId : undefined,
    ].filter(Boolean);
    const describedBy = describedByParts.length > 0 ? describedByParts.join(' ') : undefined;
    const effectiveInvalid = Boolean(localError) || Boolean(ariaInvalid);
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
            placeholder={placeholder ?? 'يوم/شهر/سنة'}
            title={compact ? 'صيغة التاريخ: يوم/شهر/سنة مثل ٢٥/١٢/٢٠٢٦' : undefined}
            aria-label={ariaLabel}
            aria-invalid={effectiveInvalid || undefined}
            aria-describedby={describedBy}
            data-testid={dataTestId}
            data-iso-value={isoTransportValue}
            className={`min-h-[44px] min-w-0 flex-1 rounded-[9px] border bg-white px-3 py-2 text-right text-base text-[#162E2A] placeholder:text-[#74877E] transition-colors focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:bg-[#F5F6F2] disabled:text-[#586E68] ${
              effectiveInvalid ? 'border-[#A83828] bg-[#FCECE8]/40' : 'border-[#B6C7BF]'
            } ${inputClassName ?? ''}`}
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
              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[9px] border border-[#B6C7BF] bg-white text-[#15594B] transition-colors hover:bg-[#E9F3ED] disabled:cursor-not-allowed disabled:opacity-50 print:hidden"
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
              : 'mt-0.5 block text-[0.75rem] leading-snug text-[#586E68] print:hidden'
          }
        >
          صيغة التاريخ: يوم/شهر/سنة
        </span>

        {localError && (
          <p
            id={errorId}
            role="alert"
            className={
              compact
                ? 'absolute right-0 top-full z-30 mt-1 w-[min(18rem,calc(100vw-2rem))] rounded-[9px] border border-[#E7C6BF] bg-[#FCECE8] px-2.5 py-1.5 text-xs font-medium text-[#A83828] shadow-md print:hidden'
                : 'mt-1 text-xs font-medium text-[#A83828] print:hidden'
            }
          >
            {localError}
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
