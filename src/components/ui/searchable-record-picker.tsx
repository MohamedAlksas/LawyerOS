'use client';

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { isAuthFailureResponse } from '@/components/matters/matter-ui-types';
import {
  applyPickerError,
  applyPickerSuccess,
  createInitialPickerState,
  mergePinnedOptions,
  moveActiveOptionIndex,
  startPickerRequest,
  type PickerFetchState,
  type PickerOptionRecord,
  type PickerPagePayload,
} from './searchable-record-picker-state';

export type { PickerOptionRecord, PickerFetchState, PickerPagePayload };

const DEFAULT_DEBOUNCE_MS = 200;
const SESSION_EXPIRED_AR = 'انتهت صلاحية الجلسة. يرجى تسجيل الدخول مرة أخرى ثم إعادة المحاولة.';

function toRelativeUrl(endpoint: string, mutate: (params: URLSearchParams) => void): string {
  const qIdx = endpoint.indexOf('?');
  const path = qIdx >= 0 ? endpoint.slice(0, qIdx) : endpoint;
  const params = new URLSearchParams(qIdx >= 0 ? endpoint.slice(qIdx + 1) : '');
  mutate(params);
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export function buildPickerListUrl(
  endpoint: string,
  params: { q: string; page: number; limit: number }
): string {
  return toRelativeUrl(endpoint, (sp) => {
    sp.delete('id');
    const trimmedQ = params.q.trim();
    if (trimmedQ) {
      sp.set('q', trimmedQ);
    } else {
      sp.delete('q');
    }
    sp.set('page', String(params.page >= 1 ? Math.floor(params.page) : 1));
    sp.set('limit', String(params.limit >= 1 ? Math.floor(params.limit) : 25));
  });
}

export function buildPickerResolveUrl(
  endpoint: string,
  id: string,
  options?: { includeArchived?: boolean }
): string {
  return toRelativeUrl(endpoint, (sp) => {
    sp.delete('q');
    sp.delete('page');
    sp.delete('limit');
    if (options?.includeArchived) {
      sp.set('includeArchived', 'true');
    }
    sp.set('id', id);
  });
}

export async function fetchPickerRecordById<T>(
  endpoint: string,
  id: string,
  signal?: AbortSignal,
  options?: { includeArchived?: boolean }
): Promise<
  | { ok: true; item: T | null }
  | { ok: false; aborted?: boolean; authExpired: boolean; error: string }
> {
  try {
    const url = buildPickerResolveUrl(endpoint, id, options);
    const res = await fetch(url, { method: 'GET', cache: 'no-store', signal });
    const body = (await res.json().catch(() => null)) as
      | { success: true; data: { item: T | null } }
      | { success: false; code?: string; error?: string }
      | null;
    if (signal?.aborted) {
      return { ok: false, aborted: true, authExpired: false, error: '' };
    }
    if (isAuthFailureResponse(res, body && !body.success ? body.code : undefined)) {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
      }
      return { ok: false, authExpired: true, error: SESSION_EXPIRED_AR };
    }
    if (res.status === 404 || (body && !body.success && body.code === 'NOT_FOUND')) {
      return { ok: true, item: null };
    }
    if (!res.ok || !body || !body.success) {
      return {
        ok: false,
        authExpired: false,
        error: (body && !body.success && body.error) || 'تعذر التحقق من السجل المطلوب.',
      };
    }
    return { ok: true, item: body.data.item ?? null };
  } catch (err) {
    if (signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') {
      return { ok: false, aborted: true, authExpired: false, error: '' };
    }
    return { ok: false, authExpired: false, error: 'تعذر الاتصال بالخادم للتحقق من السجل.' };
  }
}

export interface SearchableRecordPickerProps<T> {
  id: string;
  name?: string;
  testId: string;
  endpoint: string;
  value: string;
  options: T[];
  initialTotal?: number;
  pageSize?: number;
  allowEmpty?: boolean;
  emptyLabel?: string;
  label: string;
  ariaLabel?: string;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  required?: boolean;
  disabled?: boolean;
  searchDisabled?: boolean;
  selectClassName?: string;
  searchPlaceholder?: string;
  renderOptionLabel: (item: T) => string;
  mapItem: (item: T) => PickerOptionRecord;
  onChangeValue: (nextId: string) => void;
  onSelect: (item: T | null) => boolean | void;
  onAuthError?: () => void;
}

export function SearchableRecordPicker<T>({
  id,
  name,
  testId,
  endpoint,
  value,
  options,
  initialTotal,
  pageSize = 25,
  allowEmpty = true,
  emptyLabel = '— اختر —',
  label,
  ariaLabel,
  ariaInvalid,
  ariaDescribedBy,
  required = false,
  disabled = false,
  searchDisabled = false,
  selectClassName,
  searchPlaceholder = 'ابحث بالاسم أو الكود...',
  renderOptionLabel,
  mapItem,
  onChangeValue,
  onSelect,
  onAuthError,
}: SearchableRecordPickerProps<T>) {
  const reactId = useId();
  const panelId = `${id || reactId}-search-panel`;
  const listboxId = `${id || reactId}-search-listbox`;
  const hintId = `${id || reactId}-search-hint`;
  const accessibleName = ariaLabel ?? label;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const toggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const abortRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reqSeqRef = useRef(0);
  const onAuthErrorRef = useRef(onAuthError);
  useEffect(() => {
    onAuthErrorRef.current = onAuthError;
  }, [onAuthError]);

  const getId = useCallback((item: T) => mapItem(item).id, [mapItem]);

  const [isOpen, setIsOpen] = useState(false);
  const [queryInput, setQueryInput] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const [selectionAnnouncement, setSelectionAnnouncement] = useState('');
  const [localResolvedById, setLocalResolvedById] = useState<Map<string, T>>(() => new Map());
  const [unfilteredTotal, setUnfilteredTotal] = useState<number | undefined>(initialTotal);
  const [fetchState, setFetchState] = useState<PickerFetchState<T>>(() =>
    createInitialPickerState<T>(options, initialTotal, pageSize)
  );

  const [prevInitialTotal, setPrevInitialTotal] = useState(initialTotal);
  if (initialTotal !== prevInitialTotal) {
    setPrevInitialTotal(initialTotal);
    setUnfilteredTotal(initialTotal);
  }

  const [prevEndpoint, setPrevEndpoint] = useState(endpoint);
  if (endpoint !== prevEndpoint) {
    setPrevEndpoint(endpoint);
    setUnfilteredTotal(initialTotal);
    setFetchState((prev) => ({
      ...prev,
      isLoading: isOpen,
      error: null,
      items: [],
      page: 1,
      total: 0,
      totalPages: 1,
      hasMore: false,
      query: '',
    }));
    if (isOpen) {
      setQueryInput('');
      setActiveIndex(-1);
    }
  }

  const panelDisabled = disabled || searchDisabled;
  const [prevDisabled, setPrevDisabled] = useState(panelDisabled);
  if (panelDisabled !== prevDisabled) {
    setPrevDisabled(panelDisabled);
    if (panelDisabled && isOpen) {
      setIsOpen(false);
      setActiveIndex(-1);
    }
  }

  const effectiveOpen = isOpen && !panelDisabled;

  const clearPendingDebounce = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const cancelInFlight = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const executeFetch = useCallback(
    (nextEndpoint: string, nextQuery: string, nextPage: number) => {
      clearPendingDebounce();
      cancelInFlight();
      const controller = new AbortController();
      abortRef.current = controller;

      const reqSeq = ++reqSeqRef.current;
      setFetchState((prev) => {
        const started = startPickerRequest({ ...prev, requestSeq: reqSeq - 1 }, nextQuery, nextPage);
        return started.nextState;
      });
      setActiveIndex(-1);

      const url = buildPickerListUrl(nextEndpoint, {
        q: nextQuery,
        page: nextPage,
        limit: pageSize,
      });

      fetch(url, { method: 'GET', cache: 'no-store', signal: controller.signal })
        .then(async (res) => {
          const body = (await res.json().catch(() => null)) as
            | { success: true; data: PickerPagePayload<T> & { limit: number } }
            | { success: false; code?: string; error?: string }
            | null;
          if (controller.signal.aborted || reqSeq !== reqSeqRef.current) return;
          if (isAuthFailureResponse(res, body && !body.success ? body.code : undefined)) {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new Event('lawoffice:recheck-session'));
            }
            onAuthErrorRef.current?.();
            setFetchState((prev) => applyPickerError(prev, reqSeq, SESSION_EXPIRED_AR));
            return;
          }
          if (!res.ok || !body || !body.success || !Array.isArray(body.data?.items)) {
            const msg = (body && !body.success && body.error) || 'تعذر تحميل النتائج. يرجى المحاولة مرة أخرى.';
            setFetchState((prev) => applyPickerError(prev, reqSeq, msg));
            return;
          }
          if (!nextQuery.trim()) {
            setUnfilteredTotal(body.data.total);
          }
          setFetchState((prev) => applyPickerSuccess(prev, reqSeq, body.data));
        })
        .catch((err) => {
          if (
            controller.signal.aborted ||
            reqSeq !== reqSeqRef.current ||
            (err as { name?: string } | null)?.name === 'AbortError'
          ) {
            return;
          }
          setFetchState((prev) =>
            applyPickerError(prev, reqSeq, 'تعذر الاتصال بالخادم أثناء البحث. يرجى المحاولة مجدداً.')
          );
        })
        .finally(() => {
          if (abortRef.current === controller) {
            abortRef.current = null;
          }
        });
    },
    [cancelInFlight, clearPendingDebounce, pageSize]
  );

  const scheduleFetch = useCallback(
    (nextEndpoint: string, nextQuery: string, nextPage: number) => {
      clearPendingDebounce();
      // Invalidate immediately, including the debounce window before the next request.
      cancelInFlight();
      const seq = ++reqSeqRef.current;
      setActiveIndex(-1);
      setFetchState((prev) => startPickerRequest({ ...prev, requestSeq: seq - 1 }, nextQuery, nextPage).nextState);
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        executeFetch(nextEndpoint, nextQuery, nextPage);
      }, DEFAULT_DEBOUNCE_MS);
    },
    [clearPendingDebounce, cancelInFlight, executeFetch]
  );

  const closePanel = useCallback(
    (restoreFocus: boolean) => {
      clearPendingDebounce();
      cancelInFlight();
      reqSeqRef.current += 1;
      setIsOpen(false);
      setActiveIndex(-1);
      if (restoreFocus) {
        requestAnimationFrame(() => {
          toggleBtnRef.current?.focus();
        });
      }
    },
    [cancelInFlight, clearPendingDebounce]
  );

  const openPanel = useCallback(() => {
    if (panelDisabled) return;
    setSelectionAnnouncement('');
    setIsOpen(true);
    setQueryInput('');
    executeFetch(endpoint, '', 1);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
  }, [panelDisabled, endpoint, executeFetch]);

  const handleToggle = () => {
    if (isOpen) {
      closePanel(true);
    } else {
      openPanel();
    }
  };

  const prevEndpointRef = useRef(endpoint);
  useEffect(() => {
    if (endpoint !== prevEndpointRef.current) {
      prevEndpointRef.current = endpoint;
      if (effectiveOpen) {
        const timer = setTimeout(() => {
          executeFetch(endpoint, '', 1);
        }, 0);
        return () => clearTimeout(timer);
      }
      cancelInFlight();
      clearPendingDebounce();
      reqSeqRef.current += 1;
    }
  }, [endpoint, effectiveOpen, executeFetch, cancelInFlight, clearPendingDebounce]);

  useEffect(() => {
    return () => {
      clearPendingDebounce();
      cancelInFlight();
    };
  }, [cancelInFlight, clearPendingDebounce]);

  // Capture Escape before enclosing AccessibleDialog / Radix DismissableLayer handles it.
  useEffect(() => {
    if (!effectiveOpen) return;
    const handleCaptureKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const target = e.target as Node | null;
      if (target && containerRef.current && containerRef.current.contains(target)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closePanel(true);
      }
    };
    window.addEventListener('keydown', handleCaptureKeyDown, { capture: true });
    return () => {
      window.removeEventListener('keydown', handleCaptureKeyDown, { capture: true });
    };
  }, [effectiveOpen, closePanel]);

  const mergedResolvedById = useMemo(() => {
    const map = new Map<string, T>();
    for (const item of options) {
      map.set(getId(item), item);
    }
    for (const [k, v] of localResolvedById.entries()) {
      if (!map.has(k)) {
        map.set(k, v);
      }
    }
    return map;
  }, [options, localResolvedById, getId]);

  const selectOptions = useMemo(
    () =>
      mergePinnedOptions({
        visibleOptions: options,
        selectedId: value,
        resolvedById: mergedResolvedById,
        getId,
      }),
    [options, value, mergedResolvedById, getId]
  );

  const displayItems = useMemo(() => {
    if (fetchState.isLoading) return [];
    const visible = fetchState.error ? [] : fetchState.items;
    return mergePinnedOptions({
      visibleOptions: visible,
      selectedId: value,
      resolvedById: mergedResolvedById,
      getId,
    });
  }, [fetchState.isLoading, fetchState.error, fetchState.items, value, mergedResolvedById, getId]);

  useEffect(() => {
    if (!effectiveOpen || activeIndex < 0 || activeIndex >= displayItems.length) return;
    const activeItem = displayItems[activeIndex];
    if (!activeItem) return;
    const domEl = optionRefs.current.get(getId(activeItem));
    domEl?.scrollIntoView?.({ block: 'nearest' });
  }, [effectiveOpen, activeIndex, displayItems, getId]);

  const handleSelectOption = (item: T) => {
    const mapped = mapItem(item);
    const applied = onSelect(item);
    if (applied === false) {
      closePanel(true);
      return;
    }
    setLocalResolvedById((prev) => {
      const next = new Map(prev);
      next.set(mapped.id, item);
      return next;
    });
    setSelectionAnnouncement(`تم اختيار: ${mapped.label}`);
    closePanel(true);
  };

  const handleClearSelection = () => {
    const applied = onSelect(null);
    if (applied === false) {
      closePanel(true);
      return;
    }
    setSelectionAnnouncement('تم إلغاء الاختيار.');
    closePanel(true);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (
      e.key === 'ArrowDown' ||
      e.key === 'ArrowUp' ||
      e.key === 'Home' ||
      e.key === 'End'
    ) {
      if (displayItems.length === 0) return;
      e.preventDefault();
      setActiveIndex((curr) => moveActiveOptionIndex(curr, e.key as 'ArrowDown' | 'ArrowUp' | 'Home' | 'End', displayItems.length));
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (fetchState.isLoading) return;
      if (activeIndex >= 0 && displayItems[activeIndex]) {
        handleSelectOption(displayItems[activeIndex]);
      } else {
        executeFetch(endpoint, queryInput, 1);
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopImmediatePropagation?.();
      closePanel(true);
    }
  };

  const effectiveTotal = unfilteredTotal;
  const loadedCount = options.length;
  const showHint =
    effectiveTotal !== undefined &&
    Number.isFinite(effectiveTotal) &&
    effectiveTotal > loadedCount;

  const mergedDescribedBy = [ariaDescribedBy, showHint ? hintId : undefined]
    .filter(Boolean)
    .join(' ') || undefined;

  const activeOptionId =
    effectiveOpen && activeIndex >= 0 && displayItems[activeIndex]
      ? `${listboxId}-opt-${getId(displayItems[activeIndex])}`
      : undefined;

  const statusText = fetchState.isLoading
    ? 'جارٍ البحث...'
    : fetchState.error
      ? ''
      : fetchState.total === 0
        ? 'لا توجد نتائج مطابقة.'
        : `تم العثور على ${fetchState.total} نتيجة — صفحة ${fetchState.page} من ${fetchState.totalPages}`;

  const isPrevDisabled = fetchState.isLoading || fetchState.page <= 1;
  const isNextDisabled =
    fetchState.isLoading || !fetchState.hasMore || fetchState.page >= fetchState.totalPages;

  const focusVisibleClass =
    'focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--diwan-focus-light)]';

  const defaultSelectClass =
    `w-full min-h-[44px] rounded-[9px] border border-[var(--diwan-input-border)] bg-[var(--diwan-paper)] px-3 py-2 text-base text-[var(--diwan-ink)] ${focusVisibleClass} disabled:bg-[var(--diwan-canvas)] disabled:text-[var(--diwan-muted)] disabled:cursor-not-allowed`;

  return (
    <div ref={containerRef} className="space-y-1.5 min-w-0 max-w-full" dir="rtl" lang="ar-EG">
      <div className="flex items-stretch gap-1.5 min-w-0 max-w-full">
        <select
          id={id}
          name={name}
          data-testid={testId}
          value={value}
          required={required}
          disabled={disabled}
          aria-invalid={ariaInvalid}
          aria-describedby={mergedDescribedBy}
          onChange={(e) => onChangeValue(e.target.value)}
          className={`${selectClassName ?? defaultSelectClass} flex-1 min-w-0 max-w-full`}
        >
          {allowEmpty && <option value="">{emptyLabel}</option>}
          {selectOptions.map((item) => {
            const itemId = getId(item);
            return (
              <option key={itemId} value={itemId}>
                {renderOptionLabel(item)}
              </option>
            );
          })}
        </select>

        <button
          ref={toggleBtnRef}
          type="button"
          data-testid={`${testId}-search-toggle`}
          disabled={panelDisabled}
          aria-label={`بحث في ${accessibleName}`}
          aria-expanded={effectiveOpen}
          aria-controls={effectiveOpen ? panelId : undefined}
          onClick={handleToggle}
          className={`inline-flex items-center justify-center gap-1 px-3 min-h-[44px] min-w-[44px] shrink-0 rounded-[9px] border border-[var(--diwan-input-border)] bg-[var(--diwan-paper)] text-[var(--diwan-ink)] text-sm font-semibold hover:bg-[var(--soft)] ${focusVisibleClass} disabled:opacity-50 disabled:cursor-not-allowed`}
        >
          <span>بحث</span>
        </button>
      </div>

      {showHint && (
        <p
          id={hintId}
          data-testid={`${testId}-hint`}
          className="text-sm text-[var(--diwan-muted)] leading-snug"
        >
          معروض {loadedCount} من {effectiveTotal} — استخدم البحث للوصول لجميع السجلات
        </p>
      )}

      <p role="status" aria-live="polite" className="sr-only">
        {selectionAnnouncement}
      </p>

      {effectiveOpen && (
        <div
          id={panelId}
          data-testid={`${testId}-panel`}
          className="rounded-[9px] border border-[var(--diwan-input-border)] bg-[var(--diwan-paper)] p-3 space-y-2.5 min-w-0 max-w-full shadow-sm"
        >
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <input
              ref={searchInputRef}
              type="text"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={effectiveOpen}
              aria-controls={displayItems.length > 0 ? listboxId : undefined}
              aria-activedescendant={activeOptionId}
              aria-label={`ابحث في ${accessibleName}`}
              data-testid={`${testId}-search-input`}
              dir="rtl"
              value={queryInput}
              placeholder={searchPlaceholder}
              onChange={(e) => {
                const nextQuery = e.target.value;
                setQueryInput(nextQuery);
                scheduleFetch(endpoint, nextQuery, 1);
              }}
              onKeyDown={handleInputKeyDown}
              className={`flex-1 min-w-[10rem] max-w-full min-h-[44px] rounded-[9px] border border-[var(--diwan-input-border)] bg-[var(--diwan-canvas)] px-3 py-2 text-base text-[var(--diwan-ink)] ${focusVisibleClass}`}
            />

            <button
              type="button"
              data-testid={`${testId}-clear-query`}
              aria-label="مسح نص البحث"
              onClick={() => {
                setQueryInput('');
                executeFetch(endpoint, '', 1);
                searchInputRef.current?.focus();
              }}
              className={`inline-flex items-center justify-center px-3 min-h-[44px] min-w-[44px] rounded-[9px] border border-[var(--diwan-divider)] bg-[var(--diwan-canvas)] text-[var(--diwan-ink)] text-sm font-semibold hover:bg-[var(--soft)] ${focusVisibleClass}`}
            >
              مسح
            </button>

            {allowEmpty && value && (
              <button
                type="button"
                data-testid={`${testId}-clear-selection`}
                onClick={handleClearSelection}
                className={`inline-flex items-center justify-center px-3 min-h-[44px] rounded-[9px] border border-[var(--diwan-divider)] bg-[var(--diwan-paper)] text-[var(--diwan-ink)] text-sm font-semibold hover:bg-[var(--diwan-danger-bg)] hover:text-[var(--diwan-danger)] ${focusVisibleClass}`}
              >
                إلغاء الاختيار
              </button>
            )}

            <button
              type="button"
              data-testid={`${testId}-close`}
              aria-label="إغلاق البحث"
              onClick={() => closePanel(true)}
              className={`inline-flex items-center justify-center px-3 min-h-[44px] min-w-[44px] rounded-[9px] border border-[var(--diwan-divider)] bg-[var(--diwan-paper)] text-[var(--diwan-muted)] text-sm font-semibold hover:bg-[var(--diwan-canvas)] hover:text-[var(--diwan-ink)] ${focusVisibleClass}`}
            >
              إغلاق
            </button>
          </div>

          <p
            role="status"
            aria-live="polite"
            data-testid={`${testId}-status`}
            className="text-sm text-[var(--diwan-muted)] min-h-[1.25rem]"
          >
            {statusText}
          </p>

          {fetchState.error && (
            <div
              role="alert"
              data-testid={`${testId}-error`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-[9px] border border-[var(--diwan-danger)] bg-[var(--diwan-danger-bg)] px-3 py-2 text-sm text-[var(--diwan-danger)]"
            >
              <span className="font-semibold">{fetchState.error}</span>
              <button
                type="button"
                data-testid={`${testId}-retry`}
                onClick={() => {
                  searchInputRef.current?.focus();
                  executeFetch(endpoint, queryInput, fetchState.page);
                }}
                className={`inline-flex items-center justify-center px-3 min-h-[44px] rounded-[9px] border border-[var(--diwan-danger)] bg-[var(--diwan-paper)] text-[var(--diwan-danger)] text-sm font-bold hover:opacity-90 ${focusVisibleClass}`}
              >
                إعادة المحاولة
              </button>
            </div>
          )}

          {displayItems.length > 0 ? (
            <ul
              id={listboxId}
              role="listbox"
              aria-label={accessibleName}
              aria-busy={fetchState.isLoading || undefined}
              data-testid={`${testId}-listbox`}
              className="max-h-60 overflow-y-auto rounded-[9px] border border-[var(--diwan-divider)] bg-[var(--diwan-canvas)] divide-y divide-[var(--diwan-divider)]"
            >
              {displayItems.map((item, idx) => {
                const mapped = mapItem(item);
                const isSelected = mapped.id === value;
                const isActive = idx === activeIndex;
                return (
                  <li
                    key={mapped.id}
                    ref={(el) => {
                      if (el) optionRefs.current.set(mapped.id, el);
                      else optionRefs.current.delete(mapped.id);
                    }}
                    role="option"
                    id={`${listboxId}-opt-${mapped.id}`}
                    aria-selected={isSelected}
                    data-testid={`${testId}-option-${mapped.id}`}
                    data-active={isActive ? 'true' : 'false'}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onMouseDown={(e) => {
                      // Keep focus from bouncing before click selection completes.
                      e.preventDefault();
                    }}
                    onClick={() => handleSelectOption(item)}
                    className={`min-h-[44px] px-3 py-2 cursor-pointer flex items-center justify-between gap-2 text-sm transition-colors ${
                      isActive
                        ? 'bg-[var(--soft)] border-s-4 border-[var(--pine)] text-[var(--diwan-ink)]'
                        : isSelected
                          ? 'bg-[var(--diwan-paper)] border-s-4 border-[var(--pine)] text-[var(--diwan-ink)]'
                          : 'bg-[var(--diwan-paper)] border-s-4 border-transparent text-[var(--diwan-ink)] hover:bg-[var(--soft)]'
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        {mapped.code && (
                          <bdi
                            dir="ltr"
                            className="text-sm font-bold text-[var(--pine)] shrink-0"
                          >
                            {mapped.code}
                          </bdi>
                        )}
                        <span className="font-semibold [overflow-wrap:anywhere]">
                          {mapped.label}
                        </span>
                        {mapped.archived && (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-sm font-semibold border border-[var(--diwan-pending)] bg-[var(--diwan-pending-bg)] text-[var(--diwan-pending)]">
                            مؤرشف
                          </span>
                        )}
                        {mapped.inactive && (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-sm font-semibold border border-[var(--diwan-divider)] bg-[var(--diwan-canvas)] text-[var(--diwan-muted)]">
                            غير نشطة
                          </span>
                        )}
                      </div>
                      {mapped.secondaryLabel && (
                        <p className="text-sm text-[var(--diwan-muted)] [overflow-wrap:anywhere]">
                          <bdi dir={mapped.secondaryDir ?? 'auto'}>{mapped.secondaryLabel}</bdi>
                        </p>
                      )}
                    </div>
                    {isSelected && (
                      <span
                        aria-hidden="true"
                        className="shrink-0 text-sm font-bold text-[var(--pine)] px-1"
                      >
                        ✓
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            !fetchState.isLoading &&
            !fetchState.error && (
              <p
                data-testid={`${testId}-empty`}
                className="px-3 py-3 text-sm text-[var(--diwan-muted)] text-center rounded-[9px] border border-[var(--diwan-divider)] bg-[var(--diwan-canvas)]"
              >
                لا توجد نتائج مطابقة.
              </p>
            )
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-sm text-[var(--diwan-muted)]">
            <button
              type="button"
              data-testid={`${testId}-prev-page`}
              aria-disabled={isPrevDisabled}
              onClick={() => {
                if (isPrevDisabled) return;
                executeFetch(endpoint, queryInput, Math.max(1, fetchState.page - 1));
              }}
              className={`inline-flex items-center justify-center px-3 min-h-[44px] rounded-[9px] border border-[var(--diwan-divider)] bg-[var(--diwan-paper)] text-[var(--diwan-ink)] text-sm font-semibold hover:bg-[var(--soft)] ${focusVisibleClass} ${
                isPrevDisabled ? 'opacity-50 cursor-not-allowed' : ''
              }`}
            >
              السابق
            </button>
            <span className="text-center">
              صفحة {fetchState.page} من {fetchState.totalPages} (إجمالي {fetchState.total})
            </span>
            <button
              type="button"
              data-testid={`${testId}-next-page`}
              aria-disabled={isNextDisabled}
              onClick={() => {
                if (isNextDisabled) return;
                executeFetch(endpoint, queryInput, fetchState.page + 1);
              }}
              className={`inline-flex items-center justify-center px-3 min-h-[44px] rounded-[9px] border border-[var(--diwan-divider)] bg-[var(--diwan-paper)] text-[var(--diwan-ink)] text-sm font-semibold hover:bg-[var(--soft)] ${focusVisibleClass} ${
                isNextDisabled ? 'opacity-50 cursor-not-allowed' : ''
              }`}
            >
              التالي
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
