'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AccessibleDialog, AccessibleDialogDescription, AccessibleDialogTitle } from './accessible-dialog';
import { useAnimatedPresence, useSlidingIndicator } from './diwan-motion';
import { useCanLeavePage } from './navigation-guard';
import { unifiedSearchAction } from '@/modules/matters/matter-actions';
import type { UnifiedSearchResultItem } from '@/modules/matters/matter-types';
import { isAuthRecoveryCode } from '@/components/matters/matter-ui-types';
import {
  buildCommandPaletteOptions,
  type CommandPaletteOption,
} from '@/lib/command-palette';
import { IconSearch } from './stitch-icons';

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  enabled: boolean;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
}

const ENTITY_BADGE_CLASSES: Record<UnifiedSearchResultItem['entityType'], string> = {
  MATTER: 'bg-blue-50 text-blue-800 border-blue-200',
  PROCEEDING: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  PARTY: 'bg-purple-50 text-purple-800 border-purple-200',
  DOCUMENT: 'bg-[#FBF3DF] text-[#805C24] border-[#EACA88]',
};

function renderMixedSegment(text: string): React.ReactNode {
  if (/^[A-Za-z0-9/_.\-+\s()]+$/.test(text)) {
    return (
      <bdi dir="ltr" className="font-mono">
        {text}
      </bdi>
    );
  }
  const parts = text.split(' • ');
  if (parts.length > 1) {
    return parts.map((part, idx) => (
      <React.Fragment key={idx}>
        {idx > 0 && ' • '}
        {/^[A-Za-z0-9/_.\-+\s()@]+$/.test(part.trim()) ? (
          <bdi dir="ltr" className="font-mono">
            {part}
          </bdi>
        ) : (
          part
        )}
      </React.Fragment>
    ));
  }
  return text;
}

export function CommandPalette({
  isOpen,
  onClose,
  enabled,
  triggerRef,
}: CommandPaletteProps) {
  const effectiveOpen = enabled && isOpen;
  const { shouldRender } = useAnimatedPresence(effectiveOpen, 180);
  const [sessionKey, setSessionKey] = useState(0);
  const [prevEffectiveOpen, setPrevEffectiveOpen] = useState(effectiveOpen);

  if (prevEffectiveOpen !== effectiveOpen) {
    setPrevEffectiveOpen(effectiveOpen);
    if (effectiveOpen) {
      setSessionKey((prev) => prev + 1);
    }
  }

  if (!enabled || !shouldRender) return null;

  return (
    <CommandPaletteDialog
      key={sessionKey}
      isOpen={effectiveOpen}
      onClose={onClose}
      triggerRef={triggerRef}
    />
  );
}

function CommandPaletteDialog({
  isOpen,
  onClose,
  triggerRef,
}: {
  isOpen: boolean;
  onClose: () => void;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
}) {
  const router = useRouter();
  const canLeavePage = useCanLeavePage();
  const inputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const requestSeqRef = useRef(0);
  const shouldRestoreFocusRef = useRef(true);

  const [query, setQuery] = useState('');
  const [entityResults, setEntityResults] = useState<UnifiedSearchResultItem[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const isComposingRef = useRef(false);

  const handleClose = useCallback(() => {
    clearTimeout(debounceRef.current);
    requestSeqRef.current += 1;
    onClose();
  }, [onClose]);

  useEffect(() => {
    const seqRef = requestSeqRef;
    return () => {
      clearTimeout(debounceRef.current);
      seqRef.current += 1;
    };
  }, []);

  const handleQueryChange = (nextQuery: string) => {
    setQuery(nextQuery);
    setActiveIndex(0);
    clearTimeout(debounceRef.current);
    const seq = ++requestSeqRef.current;
    const trimmed = nextQuery.trim();

    if (trimmed.length < 2) {
      setEntityResults([]);
      setIsSearching(false);
      setSearchError(null);
      return;
    }

    setEntityResults([]);
    setIsSearching(true);
    setSearchError(null);

    debounceRef.current = setTimeout(async () => {
      try {
        const res = await unifiedSearchAction({
          query: trimmed,
          type: 'ALL',
          includeArchived: false,
          page: 1,
          limit: 8,
        });
        if (seq !== requestSeqRef.current) return;

        if (!res.success) {
          if (isAuthRecoveryCode(res.code) || res.code === 'FORBIDDEN') {
            handleClose();
            window.dispatchEvent(new Event('lawoffice:recheck-session'));
            return;
          }
          setEntityResults([]);
          setSearchError(res.error || 'تعذر البحث في الملفات الآن.');
          return;
        }

        setEntityResults(res.data.items);
        setActiveIndex(0);
      } catch {
        if (seq === requestSeqRef.current) {
          setEntityResults([]);
          setSearchError('تعذر الاتصال بالخادم أثناء البحث السريع.');
        }
      } finally {
        if (seq === requestSeqRef.current) {
          setIsSearching(false);
        }
      }
    }, 220);
  };

  const options = useMemo(
    () => buildCommandPaletteOptions(query, entityResults),
    [query, entityResults],
  );

  const boundedActiveIndex =
    options.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), options.length - 1);
  const activeOption = boundedActiveIndex >= 0 ? options[boundedActiveIndex] : undefined;
  const highlightIndicatorRef = useSlidingIndicator(activeOption?.id ?? null, { duration: 160 });

  useEffect(() => {
    if (!activeOption) return;
    const el = document.getElementById(`cmd-option-${activeOption.id}`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeOption]);

  const selectOption = useCallback(
    (option: CommandPaletteOption) => {
      if (!canLeavePage()) return;
      shouldRestoreFocusRef.current = false;
      handleClose();
      router.push(option.href);
    },
    [canLeavePage, handleClose, router],
  );

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isComposingRef.current || event.nativeEvent.isComposing) {
      return;
    }
    if (options.length === 0) {
      if (event.key === 'Enter' && query.trim().length > 0 && canLeavePage()) {
        event.preventDefault();
        shouldRestoreFocusRef.current = false;
        handleClose();
        router.push('/search');
      }
      return;
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % options.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + options.length) % options.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = activeOption ?? options[0];
      if (target) {
        selectOption(target);
      }
    }
  };

  const entityOptions = options.filter(
    (opt): opt is Extract<CommandPaletteOption, { kind: 'entity' }> => opt.kind === 'entity',
  );
  const screenOptions = options.filter(
    (opt): opt is Extract<CommandPaletteOption, { kind: 'screen' }> => opt.kind === 'screen',
  );

  const optionIndexMap = new Map<string, number>();
  options.forEach((opt, idx) => optionIndexMap.set(opt.id, idx));

  return (
    <AccessibleDialog
      isOpen={isOpen}
      onClose={handleClose}
      dataTestId="command-palette-dialog"
      ariaLabel="البحث السريع والانتقال بين الشاشات"
      initialFocusRef={inputRef}
      returnFocusRef={triggerRef}
      shouldRestoreFocusRef={shouldRestoreFocusRef}
      contentClassName="bg-white rounded-[19px] border border-[#DFE6DF] shadow-[0_24px_80px_rgba(7,30,37,0.22)] max-w-2xl overflow-hidden text-right p-0"
    >
      <AccessibleDialogTitle className="sr-only">
        البحث السريع والانتقال بين الشاشات
      </AccessibleDialogTitle>
      <AccessibleDialogDescription className="sr-only">
        ابحث في ملفات القضايا والقيود والموكلين والمستندات أو انتقل إلى أي شاشة في النظام باستخدام الأسهم ومفتاح الإدخال
      </AccessibleDialogDescription>

      {/* Search Header */}
      <div className="flex items-center gap-2.5 px-4 py-3 border-b border-[#DFE6DF] bg-[#F5F6F2]">
        <IconSearch className="w-5 h-5 shrink-0 text-[#15594B]" />
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={true}
          aria-controls="command-palette-listbox"
          aria-activedescendant={activeOption ? `cmd-option-${activeOption.id}` : undefined}
          aria-label="ابحث في القضايا والأطراف والمستندات أو اختر شاشة"
          data-testid="command-palette-input"
          value={query}
          onChange={(e) => handleQueryChange(e.target.value)}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onKeyDown={handleInputKeyDown}
          placeholder="ابحث باسم موكل، رقم قضية، مستند، أو اكتب اسم شاشة..."
          className="w-full min-h-[44px] bg-transparent text-base text-[#182E2A] placeholder:text-[#586B65] focus:outline-none"
        />
        <button
          type="button"
          onClick={handleClose}
          data-testid="command-palette-close"
          aria-label="إغلاق البحث السريع"
          className="shrink-0 min-h-[44px] px-2.5 rounded-[9px] border border-[#E1E5DF] bg-white text-xs font-medium text-[#586B65] hover:bg-[#E8F2ED] hover:text-[#182E2A] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] lo-pressable"
        >
          إغلاق
        </button>
      </div>

      {isSearching && (
        <div
          role="status"
          aria-live="polite"
          data-testid="command-palette-loading"
          className="mx-2 mt-2 px-3 py-2 text-xs font-medium text-[#586B65] bg-[#F7F8F5] rounded-[9px]"
        >
          جارٍ البحث في الملفات والأطراف والمستندات...
        </div>
      )}

      {searchError && (
        <div
          role="alert"
          data-testid="command-palette-error"
          className="mx-2 mt-2 px-3 py-2 text-xs font-medium text-[#A4262C] bg-red-50 border border-red-200 rounded-[9px]"
        >
          {searchError}
        </div>
      )}

      {/* Results List */}
      <div
        id="command-palette-listbox"
        role="listbox"
        aria-label="نتائج البحث السريع"
        data-testid="command-palette-results"
        className="max-h-[58vh] overflow-y-auto p-2 space-y-3"
      >

        {entityOptions.length > 0 && (
          <div role="group" aria-labelledby="cmd-group-entities" className="space-y-1">
            <div id="cmd-group-entities" className="px-2.5 py-1 text-xs font-bold text-[#586B65]">
              نتائج البحث المباشر
            </div>
            {entityOptions.map((opt) => {
              const idx = optionIndexMap.get(opt.id) ?? -1;
              const isSelected = idx === boundedActiveIndex;
              return (
                <button
                  key={opt.id}
                  id={`cmd-option-${opt.id}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected}
                  data-testid={`command-palette-option-${opt.entityType.toLowerCase()}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => {
                    if (idx >= 0) setActiveIndex(idx);
                  }}
                  onClick={() => selectOption(opt)}
                  className={`relative isolate w-full min-h-[44px] flex items-center justify-between gap-3 px-3 py-2.5 rounded-[9px] text-right lo-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
                    isSelected
                      ? 'text-[#15594B] border border-[#15594B]/30'
                      : 'text-[#182E2A] hover:bg-[#F7F8F5] border border-transparent'
                  }`}
                >
                  {isSelected && (
                    <span
                      ref={highlightIndicatorRef}
                      aria-hidden="true"
                      className="absolute inset-0 -z-10 rounded-[8px] bg-[#E8F2ED] pointer-events-none"
                    />
                  )}
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-sm truncate">
                        {opt.label}
                      </span>
                      {opt.code && (
                        <bdi
                          dir="ltr"
                          className="text-xs font-mono px-1.5 py-0.5 rounded bg-white border border-[#E1E5DF] text-[#182E2A]"
                        >
                          {opt.code}
                        </bdi>
                      )}
                      {opt.isArchived && (
                        <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-stone-100 text-stone-700 border border-stone-300">
                          مؤرشف
                        </span>
                      )}
                    </div>
                    {opt.subtitle && (
                      <div className="text-xs text-[#586B65] truncate">
                        {renderMixedSegment(opt.subtitle)}
                      </div>
                    )}
                  </div>
                  <span
                    className={`shrink-0 text-[11px] font-semibold px-2 py-0.5 rounded border ${ENTITY_BADGE_CLASSES[opt.entityType]}`}
                  >
                    {opt.badge}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {screenOptions.length > 0 && (
          <div role="group" aria-labelledby="cmd-group-screens" className="space-y-1">
            <div id="cmd-group-screens" className="px-2.5 py-1 text-xs font-bold text-[#586B65]">
              الانتقال بين الشاشات
            </div>
            {screenOptions.map((opt) => {
              const idx = optionIndexMap.get(opt.id) ?? -1;
              const isSelected = idx === boundedActiveIndex;
              return (
                <button
                  key={opt.id}
                  id={`cmd-option-${opt.id}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected}
                  data-testid={`command-palette-option-${opt.id}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => {
                    if (idx >= 0) setActiveIndex(idx);
                  }}
                  onClick={() => selectOption(opt)}
                  className={`relative isolate w-full min-h-[44px] flex items-center justify-between gap-3 px-3 py-2 rounded-[9px] text-right lo-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
                    isSelected
                      ? 'text-[#15594B] border border-[#15594B]/30'
                      : 'text-[#182E2A] hover:bg-[#F7F8F5] border border-transparent'
                  }`}
                >
                  {isSelected && (
                    <span
                      ref={highlightIndicatorRef}
                      aria-hidden="true"
                      className="absolute inset-0 -z-10 rounded-[8px] bg-[#E8F2ED] pointer-events-none"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-sm">{opt.label}</div>
                    <div className="text-xs text-[#586B65] truncate">{opt.subtitle}</div>
                  </div>
                  <span className="shrink-0 text-[11px] font-medium px-2 py-0.5 rounded border border-[#E1E5DF] bg-[#F7F8F5] text-[#586B65]">
                    {opt.badge}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {!isSearching && options.length === 0 && (
          <div className="px-4 py-6 text-center space-y-3" data-testid="command-palette-empty">
            <p className="text-sm text-[#586B65]">
              لا توجد نتائج مطابقة لعبارة البحث الحالية.
            </p>
            <button
              type="button"
              onClick={() => {
                if (!canLeavePage()) return;
                shouldRestoreFocusRef.current = false;
                handleClose();
                router.push('/search');
              }}
              className="inline-flex items-center justify-center min-h-[44px] px-4 py-2 rounded-[9px] bg-[#15594B] text-white text-sm font-semibold hover:bg-[#0E4338] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 lo-pressable"
            >
              فتح صفحة البحث الموحد
            </button>
          </div>
        )}
      </div>

      {/* Keyboard Hints Footer */}
      <div className="hidden sm:flex items-center justify-between px-4 py-2 border-t border-[#DFE6DF] bg-[#F5F6F2] text-[11px] text-[#586E68]">
        <div className="flex items-center gap-3">
          <span>
            <kbd dir="ltr" className="px-1.5 py-0.5 rounded bg-white border border-[#E1E5DF] font-mono text-[#182E2A]">↑↓</kbd>{' '}
            للتنقل
          </span>
          <span>
            <kbd dir="ltr" className="px-1.5 py-0.5 rounded bg-white border border-[#E1E5DF] font-mono text-[#182E2A]">Enter</kbd>{' '}
            للفتح
          </span>
          <span>
            <kbd dir="ltr" className="px-1.5 py-0.5 rounded bg-white border border-[#E1E5DF] font-mono text-[#182E2A]">Esc</kbd>{' '}
            للإغلاق
          </span>
        </div>
        <span>البحث السريع (Ctrl+K)</span>
      </div>
    </AccessibleDialog>
  );
}
