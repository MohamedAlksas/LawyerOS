import type { HomePrintTasksPageDTO, HomeTaskItemDTO } from '@/modules/productivity/productivity-types';

export type PrintSnapshotValidationResult =
  | {
      ok: true;
      items: HomeTaskItemDTO[];
      total: number;
      completedCount: number;
      datasetFingerprint: string;
    }
  | {
      ok: false;
      reason:
        | 'date_mismatch'
        | 'empty_pages'
        | 'missing_fingerprint'
        | 'metadata_mismatch'
        | 'duplicate_id'
        | 'incomplete_pages'
        | 'count_mismatch'
        | 'done_count_mismatch';
      message: string;
    };

export function validateAssembledPrintSnapshot(input: {
  targetDate: string;
  pages: HomePrintTasksPageDTO[];
}): PrintSnapshotValidationResult {
  const { targetDate, pages } = input;

  if (!Array.isArray(pages) || pages.length === 0) {
    return {
      ok: false,
      reason: 'empty_pages',
      message: 'تعذّر تجميع قائمة مهام الطباعة لعدم استلام أي صفحة من الخادم. يرجى إعادة المحاولة.',
    };
  }

  const firstPage = pages[0]!;
  if (firstPage.cairoDate !== targetDate) {
    return {
      ok: false,
      reason: 'date_mismatch',
      message: 'تغير تاريخ يوم القاهرة أثناء تحميل قائمة الطباعة. يرجى إعادة تحميل الصفحة والمحاولة مجدداً.',
    };
  }

  const expectedFingerprint =
    typeof firstPage.datasetFingerprint === 'string' ? firstPage.datasetFingerprint.trim() : '';
  if (!expectedFingerprint) {
    return {
      ok: false,
      reason: 'missing_fingerprint',
      message: 'تعذّر التحقق من سلامة لقطة بيانات الطباعة لغياب بصمة التناسق. يرجى إعادة المحاولة.',
    };
  }

  const expectedTotal = firstPage.total;
  const expectedCompleted = firstPage.completedCount;
  const expectedTotalPages = firstPage.totalPages;

  if (
    !Number.isInteger(expectedTotal) ||
    expectedTotal < 0 ||
    !Number.isInteger(expectedCompleted) ||
    expectedCompleted < 0 ||
    !Number.isInteger(expectedTotalPages) ||
    expectedTotalPages < 1
  ) {
    return {
      ok: false,
      reason: 'metadata_mismatch',
      message: 'بيانات عداد مهام الطباعة غير متسقة. يرجى إعادة المحاولة.',
    };
  }

  const seenIds = new Set<string>();
  const items: HomeTaskItemDTO[] = [];

  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]!;
    if (page.cairoDate !== targetDate) {
      return {
        ok: false,
        reason: 'date_mismatch',
        message: 'تغير تاريخ يوم القاهرة بين صفحات الطباعة. يرجى إعادة تحميل القائمة والمحاولة مجدداً.',
      };
    }

    const pageFingerprint =
      typeof page.datasetFingerprint === 'string' ? page.datasetFingerprint.trim() : '';
    if (!pageFingerprint) {
      return {
        ok: false,
        reason: 'missing_fingerprint',
        message: 'إحدى صفحات الطباعة تفتقد بصمة التناسق المطلوبة. يرجى إعادة المحاولة.',
      };
    }

    if (
      pageFingerprint !== expectedFingerprint ||
      page.total !== expectedTotal ||
      page.completedCount !== expectedCompleted ||
      page.totalPages !== expectedTotalPages
    ) {
      return {
        ok: false,
        reason: 'metadata_mismatch',
        message: 'تغيرت مهام اليوم أثناء تجهيز نسخة الطباعة. يرجى إعادة المحاولة لضمان طباعة قائمة متسقة.',
      };
    }

    if (page.page !== i + 1) {
      return {
        ok: false,
        reason: 'incomplete_pages',
        message: 'تسلسل صفحات قائمة الطباعة غير مكتمل أو غير منتظم. يرجى إعادة المحاولة.',
      };
    }

    for (const item of page.items) {
      if (seenIds.has(item.id)) {
        return {
          ok: false,
          reason: 'duplicate_id',
          message: 'تم رصد مهمة مكررة بين صفحات الطباعة نتيجة تغيّر البيانات أثناء التحميل. يرجى إعادة المحاولة.',
        };
      }
      seenIds.add(item.id);
      items.push(item);
    }
  }

  const lastPage = pages[pages.length - 1]!;
  if (lastPage.page !== expectedTotalPages || lastPage.hasMore) {
    return {
      ok: false,
      reason: 'incomplete_pages',
      message: 'لم يكتمل تحميل جميع صفحات مهام الطباعة. يرجى إعادة المحاولة.',
    };
  }

  if (items.length !== expectedTotal) {
    return {
      ok: false,
      reason: 'count_mismatch',
      message: 'عدد المهام المجمعة لا يطابق الإجمالي المسجل لهذا اليوم. يرجى إعادة المحاولة.',
    };
  }

  const actualDoneCount = items.reduce((acc, task) => acc + (task.status === 'DONE' ? 1 : 0), 0);
  if (actualDoneCount !== expectedCompleted) {
    return {
      ok: false,
      reason: 'done_count_mismatch',
      message: 'عدد المهام المنجزة لا يطابق الملخص المعروض لقائمة الطباعة. يرجى إعادة المحاولة.',
    };
  }

  return {
    ok: true,
    items,
    total: expectedTotal,
    completedCount: expectedCompleted,
    datasetFingerprint: expectedFingerprint,
  };
}
