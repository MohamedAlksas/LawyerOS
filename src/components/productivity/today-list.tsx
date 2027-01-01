import Link from 'next/link';
import { formatCairoDateArabic, formatTimeOrUnspecified, formatUtcDateToIsoDate } from '@/lib/cairo-date';
import { TODAY_LIST_LABELS, type TodayList } from '@/modules/productivity/productivity-types';
import type { listTodaySection } from '@/modules/productivity/today-sections';

const linkStyle = 'inline-flex items-center min-h-[44px] px-2 rounded-lg text-sm font-bold text-[#15594B] hover:underline focus-visible:ring-2';

export function PreviewNotice({ section, shown, total, date, stale = false }: {
  date: string;
  section: TodayList;
  shown: number;
  total: number;
  stale?: boolean;
}) {
  if (shown >= total) return null;
  return (
    <div data-testid={`preview-${section}`} className="flex flex-wrap items-center gap-x-2 px-4 py-1 text-sm bg-[#F7F8F5] text-[#435E56]">
      <span>معروض {shown.toLocaleString('ar-EG')} من {total.toLocaleString('ar-EG')}</span>
      {stale ? 'حدّث الصفحة لعرض اليوم الحالي' : (
        <Link className={linkStyle} prefetch={false} href={`/today?list=${section}&date=${date}`}>
          عرض الكل<span className="sr-only"> — {TODAY_LIST_LABELS[section]}</span>
        </Link>
      )}
    </div>
  );
}

export function TodayListPage({ section, page, data }: {
  section: TodayList;
  page: number;
  data: Awaited<ReturnType<typeof listTodaySection>>;
}) {
  const home = section === 'home-tasks' || section === 'tomorrow';
  const listUrl = `/today?list=${section}&date=${data.date}`;
  if (data.stale) return (
    <div dir="rtl" role="alert" className="mx-auto max-w-4xl p-4 rounded-xl bg-white text-[#182E2A]">
      <p>تغيّر اليوم بتوقيت القاهرة. القائمة المفتوحة تخصّ {formatCairoDateArabic(data.date)}.</p>
      <Link className={linkStyle} prefetch={false} href={`/today?list=${section}`}>فتح القائمة الحالية من البداية</Link>
    </div>
  );
  return (
    <section className="mx-auto max-w-4xl space-y-4 text-[#182E2A] [overflow-wrap:anywhere]" dir="rtl">
      {section === 'court-day'
        ? <Link className={linkStyle} href={`/agenda?view=day&anchorDate=${data.date}`}>العودة لأجندة هذا اليوم</Link>
        : <Link className={linkStyle} href={home ? '/' : '/today'}>{home ? 'العودة للرئيسية' : 'العودة لأجندة اليوم'}</Link>}
      <h1 className="text-2xl font-bold">{TODAY_LIST_LABELS[section]}</h1>
      <p className="text-sm text-[#435E56]">{formatCairoDateArabic(data.date)} · بتوقيت القاهرة</p>
      <ul className="divide-y divide-[#E1E5DF] rounded-xl border border-[#E1E5DF] bg-white">
        {data.rows.map(row => (
          <li key={row.id} className="flex items-center justify-between flex-wrap gap-x-3 px-4 py-3">
            <div className="min-w-0">
              <p className="font-bold">{row.title}{row.done && ' · منجزة'}</p>
              <p className="text-sm text-[#435E56]">
                {row.fileCode && <><bdi dir="ltr">{row.fileCode}</bdi> · </>}
                {row.date ? formatCairoDateArabic(formatUtcDateToIsoDate(row.date)!) : 'بدون تاريخ محدد'}
                {(row.time || section === 'hearings' || section === 'untimed' || section === 'tomorrow' || section === 'court-day') && (
                  <> · <bdi>{formatTimeOrUnspecified(row.time)}</bdi></>
                )}
                {row.simultaneous && <strong> · نفس وقت جلسة في محكمة أخرى</strong>}
              </p>
            </div>
            {row.href && <Link className={linkStyle} prefetch={false} href={row.href}>
              {section === 'drafts' ? 'مراجعة الموعد' : row.href.startsWith('/hearings/') ? 'تفاصيل الجلسة' : 'ملف القضية'}
            </Link>}
          </li>
        ))}
      </ul>
      {!data.rows.length && <p>لا توجد عناصر في هذه الصفحة.</p>}
      <nav aria-label="صفحات القائمة" className="flex flex-wrap items-center justify-center gap-4">
        {page > 1 && <Link className={linkStyle} prefetch={false} href={`${listUrl}&page=${page - 1}`}>السابق</Link>}
        <span>صفحة {page.toLocaleString('ar-EG')}</span>
        {data.hasNext && <Link className={linkStyle} prefetch={false} href={`${listUrl}&page=${page + 1}`}>التالي</Link>}
      </nav>
    </section>
  );
}
