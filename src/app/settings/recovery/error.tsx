'use client';

export default function RecoveryErrorPage({ reset }: { reset: () => void }) {
  return (
    <section dir="rtl" className="mx-auto max-w-xl space-y-4 p-6">
      <h1 className="text-xl font-bold">سلة المحذوفات</h1>
      <p role="alert">تعذر تحميل السجلات. تحقق من الاتصال وحاول مرة أخرى.</p>
      <button type="button" onClick={reset} className="min-h-11 rounded-xl bg-[#15594B] px-4 font-bold text-white">
        إعادة المحاولة
      </button>
    </section>
  );
}
