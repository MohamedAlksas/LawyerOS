import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError } from '@/modules/identity/types';
import { formatCairoInstantArabic } from '@/lib/cairo-date';
import { listTrash, type RecoveryKind } from '@/modules/recovery';
import { RecoveryControl } from '@/components/recovery/control';

export const metadata = { title: 'سلة المحذوفات' };
const labels: Record<RecoveryKind, string> = {
  Matter: 'القضايا',
  Party: 'الأطراف',
  Proceeding: 'القيود',
  Hearing: 'الجلسات',
  Task: 'المهام',
  Deadline: 'مسودات المواعيد',
};

export default async function RecoveryPage({
  searchParams,
}: {
  searchParams: Promise<{ kind?: string; page?: string }>;
}) {
  const actor = await requireActor().catch(async (error) => {
    if (error instanceof AuthenticationError)
      await redirectOnAuthError(error, '/settings/recovery');
    throw error;
  });
  if (actor.role !== 'OWNER') notFound();
  const params = await searchParams;
  const kind =
    typeof params.kind === 'string' && Object.hasOwn(labels, params.kind) ? params.kind : '';
  const number = Number(params.page);
  const { items, total, page, limit } = await listTrash(
    actor,
    kind,
    Number.isInteger(number) && number > 0 && number <= 100000 ? number : 1
  );
  const link = (filter: string, p = 1) => '/settings/recovery?kind=' + filter + '&page=' + p;
  const tab = 'inline-flex min-h-11 items-center rounded-xl px-3 text-sm font-bold';
  return (
    <section dir="rtl" className="mx-auto max-w-4xl space-y-5 p-4 text-[#162E2A] sm:p-7">
      <Link
        className="inline-flex min-h-11 items-center text-sm font-bold text-[#15594B]"
        href="/settings"
      >
        العودة للإعدادات
      </Link>
      <h1 className="text-2xl font-bold">سلة المحذوفات</h1>
      <p className="text-sm leading-7">
        السجلات المنقولة بالخطأ تظل هنا حتى تستعيدها. لا تُحذف تلقائيًا.
      </p>
      <nav aria-label="نوع السجل" className="flex flex-wrap gap-2">
        {Object.entries({ '': 'الكل', ...labels }).map(([key, label]) => (
          <Link
            key={key}
            href={link(key)}
            aria-current={kind === key ? 'page' : undefined}
            className={
              tab +
              (kind === key
                ? ' bg-[#15594B] text-white'
                : ' bg-white text-[#15594B] border border-[#CBDAD2]')
            }
          >
            {label}
          </Link>
        ))}
      </nav>
      <div role="status" className="text-sm">
        {total
          ? 'عدد السجلات: ' + total.toLocaleString('ar-EG')
          : kind
            ? 'لا توجد سجلات من هذا النوع.'
            : 'سلة المحذوفات فارغة.'}
      </div>
      <ul className="divide-y divide-[#DFE6DF] rounded-2xl bg-white">
        {items.map((item) => (
          <li
            key={item.kind + item.id}
            data-testid={'recovery-row-' + item.kind + '-' + item.id}
            className="flex flex-wrap items-center justify-between gap-3 p-4"
          >
            <div className="min-w-0 flex-1 basis-60 space-y-2 [overflow-wrap:anywhere]">
              <p className="text-sm text-[#526860]">
                {labels[item.kind]} · {formatCairoInstantArabic(item.trashedAt)}
              </p>
              <h2 className="font-bold">{item.title || 'قيد بدون رقم'}</h2>
              <p className="text-sm">سبب النقل: {item.reason}</p>
            </div>
            <RecoveryControl
              kind={item.kind}
              id={item.id}
              version={item.version}
              title={item.title}
              restore
            />
          </li>
        ))}
      </ul>
      <nav className="flex justify-between" aria-label="صفحات المحذوفات">
        {page > 1 && (
          <Link className={tab} href={link(kind, page - 1)}>
            السابق
          </Link>
        )}
        {page * limit < total && (
          <Link className={tab} href={link(kind, page + 1)}>
            التالي
          </Link>
        )}
      </nav>
    </section>
  );
}
