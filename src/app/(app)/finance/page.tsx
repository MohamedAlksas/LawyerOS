import React from 'react';
import { notFound, redirect } from 'next/navigation';
import { z } from 'zod';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { authorize } from '@/modules/identity/authorize';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { getClientStatement, listFinanceOverview } from '@/modules/finance/finance-service';
import { FinanceValidationError, NotFoundError, ScopeMismatchError } from '@/modules/finance/finance-types';
import { readParam } from '@/lib/search-params';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import { FinanceWorkspace } from '@/components/finance/finance-workspace';

export const metadata = {
  title: 'الحسابات والأتعاب — LawOffice OS',
};

interface FinancePageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export default async function FinancePage({ searchParams }: FinancePageProps) {
  const params = searchParams ? await searchParams : {};
  const rawMatterId = readParam(params, 'matterId')?.trim();
  const parsedMatterId = rawMatterId ? z.string().uuid().safeParse(rawMatterId) : null;
  const matterId = parsedMatterId?.success ? parsedMatterId.data : undefined;

  const rawPartyId = readParam(params, 'partyId')?.trim();
  const parsedPartyId = rawPartyId ? z.string().uuid().safeParse(rawPartyId) : null;
  const partyId = parsedPartyId?.success ? parsedPartyId.data : undefined;

  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'READ_FINANCE' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      const loginQs = new URLSearchParams();
      if (matterId) loginQs.set('matterId', matterId);
      if (partyId) loginQs.set('partyId', partyId);
      await redirectOnAuthError(error, loginQs.toString() ? `/finance?${loginQs.toString()}` : '/finance');
    }
    if (error instanceof AuthorizationError) {
      return (
        <div
          role="alert"
          data-testid="finance-forbidden"
          className="max-w-4xl mx-auto p-6 bg-white rounded-[6px] border border-red-200 text-[#A4262C]"
        >
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لاستعراض الحسابات المالية للمكتب.</p>
        </div>
      );
    }
    throw error;
  }

  if ((rawMatterId && !matterId) || (rawPartyId && !partyId)) {
    notFound();
  }

  if (params.q !== undefined || params.query !== undefined) {
    const qs = new URLSearchParams();
    if (matterId) qs.set('matterId', matterId);
    if (partyId) qs.set('partyId', partyId);
    redirect(qs.toString() ? `/finance?${qs.toString()}` : '/finance');
  }

  let overview;
  let initialStatement = null;
  try {
    overview = await listFinanceOverview(actor, { matterId, partyId, includeArchived: true });
    if (partyId) {
      initialStatement = await getClientStatement(actor, { partyId, matterId });
    }
  } catch (error) {
    if (
      error instanceof NotFoundError ||
      error instanceof FinanceValidationError ||
      error instanceof ScopeMismatchError
    ) {
      notFound();
    }
    throw error;
  }
  const canWriteFinance = authorize(actor, 'WRITE_FINANCE');

  return (
    <div className="space-y-6" dir="rtl" lang="ar-EG">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#D5DFE3]">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-[#172A35]">
            الحسابات المالية — الأتعاب ومصاريف القضايا وأموال الموكلين
          </h1>
          <p className="text-xs sm:text-sm text-[#4D606A] mt-1">
            اتفاقات الأتعاب، مصاريف القضايا المستردة والدفعات المقدمة، القيود المتوازنة بالجنيه المصري، إيصالات القبض الإدارية، وكشوف حساب الموكلين.
          </p>
        </div>
      </div>

      <FinanceWorkspace
        key={`${actor.id}:${matterId ?? ''}:${partyId ?? ''}`}
        initialOverview={overview}
        initialStatement={initialStatement}
        initialPartyId={partyId}
        initialTodayDate={getCairoTodayDateString()}
        canWriteFinance={canWriteFinance}
        headingLevel="h2"
      />
    </div>
  );
}
