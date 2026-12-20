'use client';

import React, { useState, useCallback, useRef } from 'react';
import Link from 'next/link';
import { searchPartiesAction } from '@/modules/parties/actions';
import { PartyKind, SearchPartiesResult } from '@/modules/parties/types';
import { isAuthRecoveryCode } from '@/components/matters/matter-ui-types';
import {
  PARTY_KIND_SHORT_LABELS,
  IDENTIFICATION_TYPE_LABELS,
  formatCairoDateOnly,
} from './party-types';
import {
  LoadingIndicator,
  ErrorContainer,
  EmptyStateContainer,
} from '@/components/presentation-state';

interface PartyListClientProps {
  initialResult?: SearchPartiesResult | null;
  initialError?: string;
  initialKind?: PartyKind;
  initialLimit?: number;
}

export function PartyListClient({
  initialResult,
  initialError,
  initialKind,
  initialLimit = 20,
}: PartyListClientProps) {
  const [query, setQuery] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [selectedKind, setSelectedKind] = useState<PartyKind | undefined>(initialKind);
  const [page, setPage] = useState(1);

  const [partiesResult, setPartiesResult] = useState<SearchPartiesResult | null>(
    initialResult || {
      parties: [],
      totalCount: 0,
      page: 1,
      totalPages: 1,
    }
  );
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const requestGenRef = useRef(0);
  const [prevInitialProps, setPrevInitialProps] = useState({ initialResult, initialError, initialKind });
  if (
    prevInitialProps.initialResult !== initialResult ||
    prevInitialProps.initialError !== initialError ||
    prevInitialProps.initialKind !== initialKind
  ) {
    const serverKindChanged = prevInitialProps.initialKind !== initialKind;
    const hasActiveClientFilters = Boolean(
      appliedQuery.trim() || selectedKind !== initialKind || page > 1
    );
    setPrevInitialProps({ initialResult, initialError, initialKind });
    if (serverKindChanged || !hasActiveClientFilters) {
      if (serverKindChanged) {
        setSelectedKind(initialKind);
      }
      setPartiesResult(
        initialResult || {
          parties: [],
          totalCount: 0,
          page: 1,
          totalPages: 1,
        }
      );
      setError(initialError ?? null);
      setPage(initialResult?.page ?? 1);
    }
  }

  const fetchParties = useCallback(
    async (searchQuery: string, kind?: PartyKind, pageNum: number = 1) => {
      const currentGen = ++requestGenRef.current;
      setIsLoading(true);
      setError(null);

      try {
        const res = await searchPartiesAction({
          query: searchQuery.trim() || undefined,
          kind,
          page: pageNum,
          limit: initialLimit,
        });

        if (currentGen !== requestGenRef.current) {
          // Discard response if a newer search request has already been issued
          return;
        }

        if (!res.success) {
          if (isAuthRecoveryCode(res.code)) {
            window.dispatchEvent(new Event('lawoffice:recheck-session'));
          }
          setError(res.error || 'تعذر تحميل بيانات الأطراف.');
          setIsLoading(false);
          return;
        }

        setPartiesResult(res.data);
        setPage(res.data.page);
        setIsLoading(false);
      } catch {
        if (currentGen !== requestGenRef.current) {
          return;
        }
        setError('حدث خطأ في الاتصال أثناء تحميل بيانات الأطراف.');
        setIsLoading(false);
      }
    },
    [initialLimit]
  );

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setAppliedQuery(query);
    setPage(1);
    fetchParties(query, selectedKind, 1);
  };

  const handleKindFilterChange = (kind?: PartyKind) => {
    setSelectedKind(kind);
    setAppliedQuery(query);
    setPage(1);
    fetchParties(query, kind, 1);
  };

  const handleClearFilters = () => {
    setQuery('');
    setAppliedQuery('');
    setSelectedKind(undefined);
    setPage(1);
    fetchParties('', undefined, 1);
  };

  const handlePageChange = (newPage: number) => {
    setPage(newPage);
    fetchParties(appliedQuery, selectedKind, newPage);
  };

  const parties = partiesResult?.parties || [];
  const totalCount = partiesResult?.totalCount ?? 0;
  const totalPages = partiesResult?.totalPages ?? 1;
  const hasActiveFilters = Boolean(appliedQuery.trim() || selectedKind);

  return (
    <div className="space-y-6">
      {/* 1. Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-3 border-b border-[#DFE6DF]">
        <div className="min-w-0">
          <h1 className="min-w-0 [overflow-wrap:anywhere] text-[1.67rem] max-[739px]:text-[1.32rem] font-bold text-[#162E2A] tracking-tight">
            الأشخاص والجهات
          </h1>
          <p className="text-[0.88rem] text-[#586E68] mt-1">
            دليل الموكلين والخصوم والأطراف الأخرى — صفة كل شخص محددة داخل كل ملف قضية على حدة.
          </p>
        </div>

        <div>
          <Link
            href="/parties/new"
            data-testid="add-party-button"
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-[#15594B] hover:bg-[#0E4338] text-white font-medium text-sm rounded-[9px] shadow-xs transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2 min-h-[44px] min-w-[44px]"
          >
            <span aria-hidden="true" className="text-base font-bold">＋</span>
            <span>إضافة طرف جديد</span>
          </Link>
        </div>
      </div>

      {/* 2. Filters & Search Section */}
      <div className="bg-white p-4 rounded-[16px] border border-[#DFE6DF] space-y-4 print:hidden">
        <form onSubmit={handleSearchSubmit} className="flex flex-col sm:flex-row gap-3">
          <div className="flex-1 relative">
            <label htmlFor="party-search-input" className="sr-only">
              البحث بالاسم أو رقم الهاتف
            </label>
            <input
              id="party-search-input"
              data-testid="party-search-input"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="البحث بالاسم أو رقم الهاتف..."
              className="w-full px-3.5 py-2.5 rounded-[9px] border border-[#A7B9C1] text-sm text-[#182E2A] placeholder-[#586B65] focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:border-transparent min-h-[44px]"
            />
          </div>

          <button
            type="submit"
            data-testid="party-search-submit"
            className="px-5 py-2.5 bg-[#15594B] hover:bg-[#0E4338] text-white font-medium text-sm rounded-[9px] shadow-xs transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2 min-h-[44px] shrink-0"
          >
            بحث
          </button>
        </form>

        {/* Kind Filters */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#E8F2ED]">
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="تصفية حسب نوع الطرف">
            <span className="text-xs font-semibold text-[#586B65] me-1">التصنيف:</span>

            <button
              type="button"
              data-testid="filter-all"
              onClick={() => handleKindFilterChange(undefined)}
              aria-pressed={selectedKind === undefined}
              className={`px-3 py-1.5 text-xs font-medium rounded-[9px] min-h-[44px] transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                selectedKind === undefined
                  ? 'bg-[#15594B] text-white shadow-xs'
                  : 'bg-[#F7F8F5] text-[#182E2A] hover:bg-[#E8F2ED]'
              }`}
            >
              الكل
            </button>

            <button
              type="button"
              data-testid="filter-person"
              onClick={() => handleKindFilterChange('PERSON')}
              aria-pressed={selectedKind === 'PERSON'}
              className={`px-3 py-1.5 text-xs font-medium rounded-[9px] min-h-[44px] transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                selectedKind === 'PERSON'
                  ? 'bg-[#15594B] text-white shadow-xs'
                  : 'bg-[#F7F8F5] text-[#182E2A] hover:bg-[#E8F2ED]'
              }`}
            >
              أفراد (طبيعي)
            </button>

            <button
              type="button"
              data-testid="filter-organization"
              onClick={() => handleKindFilterChange('ORGANIZATION')}
              aria-pressed={selectedKind === 'ORGANIZATION'}
              className={`px-3 py-1.5 text-xs font-medium rounded-[9px] min-h-[44px] transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                selectedKind === 'ORGANIZATION'
                  ? 'bg-[#15594B] text-white shadow-xs'
                  : 'bg-[#F7F8F5] text-[#182E2A] hover:bg-[#E8F2ED]'
              }`}
            >
              شركات ومؤسسات (اعتباري)
            </button>
          </div>

          <div className="flex items-center gap-3">
            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleClearFilters}
                data-testid="clear-party-filters"
                className="px-3 py-1.5 text-xs font-medium rounded-[9px] min-h-[44px] border border-[#E1E5DF] text-[#15594B] hover:bg-[#E8F2ED]"
              >
                مسح الفلاتر
              </button>
            )}
            <div role="status" aria-live="polite" className="text-xs font-medium text-[#586B65]" data-testid="party-total-count">
              إجمالي الأطراف: <span className="font-bold text-[#182E2A]">{totalCount}</span>
            </div>
          </div>
        </div>
      </div>

      {/* 3. Main Content: Loading, Error, Empty, or Table */}
      {isLoading ? (
        <LoadingIndicator label="جارٍ تحميل دليل الأطراف..." />
      ) : error ? (
        <ErrorContainer
          title="تعذر تحميل دليل الأطراف"
          message={error}
          onRetry={() => fetchParties(appliedQuery, selectedKind, page)}
          headingLevel="h2"
        />
      ) : parties.length === 0 ? (
        hasActiveFilters ? (
          <EmptyStateContainer
            testId="empty-search-container"
            icon=""
            title="لم يتم العثور على نتائج"
            description="لا يوجد أطراف مسجلة مطابقة لمعايير البحث الحالية."
            action={
              <button
                type="button"
                onClick={handleClearFilters}
                className="px-4 py-2 bg-[#15594B] text-white text-sm font-medium rounded-[9px] min-h-[44px]"
              >
                مسح الفلاتر وعرض الكل
              </button>
            }
          />
        ) : (
          <EmptyStateContainer
            testId="empty-state-container"
            icon=""
            title="لا توجد أطراف مسجلة حتى الآن"
            description="ابدأ بإضافة أول طرف أو موكل في مكتبك لتسجيل التوكيلات والملاحظات."
            action={
              <Link
                href="/parties/new"
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-[#15594B] text-white text-sm font-medium rounded-[9px] min-h-[44px]"
              >
                <span>إضافة طرف جديد</span>
              </Link>
            }
          />
        )
      ) : (
        <div className="space-y-4">
          {/* Desktop Table */}
          <div className="hidden md:block bg-white rounded-[9px] border border-[#E1E5DF] overflow-hidden shadow-xs">
            <div className="overflow-x-auto">
              <table
                data-testid="parties-table"
                className="w-full text-right text-sm text-[#182E2A] border-collapse"
              >
                <thead className="bg-[#F7F8F5] text-xs font-semibold text-[#586B65] border-b border-[#E1E5DF]">
                  <tr>
                    <th scope="col" className="px-4 py-3">الاسم</th>
                    <th scope="col" className="px-4 py-3">النوع</th>
                    <th scope="col" className="px-4 py-3">الهاتف الأساسي</th>
                    <th scope="col" className="px-4 py-3">إثبات الهوية</th>
                    <th scope="col" className="px-4 py-3">تاريخ الإضافة</th>
                    <th scope="col" className="px-4 py-3 text-center">الإجراءات</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E8F2ED]">
                  {parties.map((party) => (
                    <tr
                      key={party.id}
                      data-testid={`party-row-${party.id}`}
                      className="hover:bg-[#F9FBFC] transition-colors"
                    >
                      <td className="px-4 py-3 font-semibold text-[#182E2A] min-w-0 [overflow-wrap:anywhere]">
                        <Link
                          href={`/parties/${party.id}`}
                          className="hover:text-[#15594B] hover:underline focus:outline-none focus:ring-1 focus:ring-[#15594B] rounded"
                        >
                          {party.name}
                        </Link>
                      </td>
                      <td className="px-4 py-3">
                        <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-[#E8F2ED] text-[#182E2A]">
                          {PARTY_KIND_SHORT_LABELS[party.kind]}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        {party.primaryPhone ? (
                          <bdi dir="ltr" className="font-mono text-xs text-[#182E2A]">
                            {party.primaryPhone}
                          </bdi>
                        ) : (
                          <span className="text-xs text-[#586B65]">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {party.identityMask ? (
                          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs bg-slate-100 text-slate-800 border border-slate-200">
                            <span className="font-medium">
                              {IDENTIFICATION_TYPE_LABELS[party.identityMask.identificationType]}
                            </span>
                            <bdi dir="ltr" className="font-mono">
                              ••••{party.identityMask.lastFour}
                            </bdi>
                          </span>
                        ) : (
                          <span className="text-xs text-[#586B65]">غير مسجلة</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-[#586B65]">
                        {formatCairoDateOnly(party.createdAt)}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <Link
                          href={`/parties/${party.id}`}
                          data-testid={`view-party-${party.id}`}
                          className="inline-flex items-center justify-center px-3 py-1.5 text-xs font-medium text-[#15594B] hover:bg-[#E8F2ED] rounded-[9px] border border-[#E1E5DF] transition-colors min-h-[44px]"
                        >
                          عرض الملف
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Mobile & Tablet Card List */}
          <div className="md:hidden space-y-3" data-testid="parties-mobile-list">
            {parties.map((party) => (
              <div
                key={party.id}
                data-testid={`party-card-${party.id}`}
                className="bg-white p-4 rounded-[9px] border border-[#E1E5DF] space-y-3 shadow-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <span className="inline-block px-2 py-0.5 rounded text-[11px] font-medium bg-[#E8F2ED] text-[#182E2A] mb-1">
                      {PARTY_KIND_SHORT_LABELS[party.kind]}
                    </span>
                    <h2 className="min-w-0 [overflow-wrap:anywhere] text-base font-bold text-[#182E2A]">
                      <Link href={`/parties/${party.id}`} className="hover:underline">
                        {party.name}
                      </Link>
                    </h2>
                  </div>

                  <Link
                    href={`/parties/${party.id}`}
                    data-testid={`mobile-view-party-${party.id}`}
                    className="shrink-0 px-3 py-1.5 text-xs font-medium text-[#15594B] bg-[#F7F8F5] hover:bg-[#E8F2ED] border border-[#E1E5DF] rounded-[9px] min-h-[44px] flex items-center justify-center"
                  >
                    عرض الملف
                  </Link>
                </div>

                <div className="text-xs text-[#586B65] space-y-1 pt-2 border-t border-[#E8F2ED]">
                  {party.primaryPhone && (
                    <div className="flex items-center justify-between">
                      <span>الهاتف:</span>
                      <bdi dir="ltr" className="font-mono text-[#182E2A]">
                        {party.primaryPhone}
                      </bdi>
                    </div>
                  )}

                  {party.identityMask && (
                    <div className="flex items-center justify-between">
                      <span>الهوية:</span>
                      <span className="inline-flex items-center gap-1">
                        <span>{IDENTIFICATION_TYPE_LABELS[party.identityMask.identificationType]}</span>
                        <bdi dir="ltr" className="font-mono">(••••{party.identityMask.lastFour})</bdi>
                      </span>
                    </div>
                  )}

                  <div className="flex items-center justify-between text-[11px] text-[#586B65] pt-1">
                    <span>تاريخ الإضافة:</span>
                    <span>{formatCairoDateOnly(party.createdAt)}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* 4. Pagination */}
          {totalPages > 1 && (
            <div
              data-testid="pagination-controls"
              className="flex items-center justify-between bg-white px-4 py-3 rounded-[9px] border border-[#E1E5DF] text-sm"
            >
              <button
                type="button"
                data-testid="prev-page-button"
                onClick={() => handlePageChange(page - 1)}
                disabled={page <= 1}
                className="px-3 py-1.5 text-xs font-medium rounded-[9px] border border-[#E1E5DF] text-[#182E2A] hover:bg-[#E8F2ED] disabled:opacity-40 disabled:cursor-not-allowed min-h-[44px]"
              >
                السابق
              </button>

              <span className="text-xs text-[#586B65]">
                صفحة <span className="font-bold text-[#182E2A]">{page}</span> من{' '}
                <span className="font-bold text-[#182E2A]">{totalPages}</span>
              </span>

              <button
                type="button"
                data-testid="next-page-button"
                onClick={() => handlePageChange(page + 1)}
                disabled={page >= totalPages}
                className="px-3 py-1.5 text-xs font-medium rounded-[9px] border border-[#E1E5DF] text-[#182E2A] hover:bg-[#E8F2ED] disabled:opacity-40 disabled:cursor-not-allowed min-h-[44px]"
              >
                التالي
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
