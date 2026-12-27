/**
 * Natural Egyptian/Modern Standard Arabic alert count formatters (ar-EG locale).
 *
 * Preserves the application's existing Latin numeral convention and never drops
 * any portion of compound counts (e.g. 101, 102, 111, 201). Returns `null` for
 * counts <= 0 so zero-count alerts remain hidden where required.
 */

export function formatDraftDeadlinesAlert(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  const n = Math.trunc(count);
  if (n === 1) {
    return 'يوجد موعد قانوني واحد في حالة مسودة يحتاج إلى مراجعة واعتماد يدوي.';
  }
  if (n === 2) {
    return 'يوجد موعدان قانونيان في حالة مسودة يحتاجان إلى مراجعة واعتماد يدوي.';
  }
  const mod100 = n % 100;
  if (mod100 >= 3 && mod100 <= 10) {
    return `يوجد ${n} مواعيد قانونية في حالة مسودة تحتاج إلى مراجعة واعتماد يدوي.`;
  }
  if (mod100 >= 11 && mod100 <= 99) {
    return `يوجد ${n} موعداً قانونياً في حالة مسودة تحتاج إلى مراجعة واعتماد يدوي.`;
  }
  return `يوجد ${n} موعد قانوني في حالة مسودة يحتاج إلى مراجعة واعتماد يدوي.`;
}

export function formatOverdueConfirmedDeadlinesAlert(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  const n = Math.trunc(count);
  if (n === 1) {
    return 'يوجد موعد قانوني مؤكد واحد متأخر عن تاريخ اليوم.';
  }
  if (n === 2) {
    return 'يوجد موعدان قانونيان مؤكدان متأخران عن تاريخ اليوم.';
  }
  const mod100 = n % 100;
  if (mod100 >= 3 && mod100 <= 10) {
    return `يوجد ${n} مواعيد قانونية مؤكدة متأخرة عن تاريخ اليوم.`;
  }
  if (mod100 >= 11 && mod100 <= 99) {
    return `يوجد ${n} موعداً قانونياً مؤكداً متأخراً عن تاريخ اليوم.`;
  }
  return `يوجد ${n} موعد قانوني مؤكد متأخر عن تاريخ اليوم.`;
}

export function formatOverdueTasksAlert(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  const n = Math.trunc(count);
  if (n === 1) {
    return 'توجد مهمة واحدة متأخرة عن موعدها.';
  }
  if (n === 2) {
    return 'توجد مهمتان متأخرتان عن موعدهما.';
  }
  const mod100 = n % 100;
  if (mod100 >= 3 && mod100 <= 10) {
    return `توجد ${n} مهام متأخرة عن موعدها.`;
  }
  if (mod100 >= 11 && mod100 <= 99) {
    return `توجد ${n} مهمة متأخرة عن موعدها.`;
  }
  return `توجد ${n} مهمة متأخرة عن موعدها.`;
}
