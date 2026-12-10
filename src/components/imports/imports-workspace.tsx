'use client';

import React, { useEffect, useRef, useState } from 'react';
import { GuardedLink as Link } from '@/components/navigation-guard';
import type {
  ImportApprovalModeValue,
  ImportBatchDetailDTO,
  ImportBatchSummaryDTO,
  ImportRowDTO,
  ImportTemplateSpecDTO,
  PartyResolutionChoice,
} from '@/modules/operations/import-types';
import { IconCheck, IconClock, IconDownload, IconRefresh, IconUpload, IconWarning } from '@/components/stitch-icons';

interface ImportsWorkspaceProps {
  initialBatches: ImportBatchSummaryDTO[];
  templateSpec: ImportTemplateSpecDTO;
}

function batchStatusLabel(status: ImportBatchSummaryDTO['status']): string {
  switch (status) {
    case 'DRAFT':
      return 'مسودة';
    case 'VALIDATED':
      return 'تمت المعاينة وبانتظار الاعتماد';
    case 'COMMITTED':
      return 'معتمدة بالكامل';
    case 'PARTIALLY_COMMITTED':
      return 'معتمدة جزئياً';
    case 'FAILED':
      return 'فشل الاعتماد';
    case 'EXPIRED':
      return 'منتهية الصلاحية';
    default:
      return status;
  }
}

function rowStatusBadge(row: ImportRowDTO): {
  label: string;
  className: string;
  icon: 'check' | 'warn' | 'clock';
} {
  switch (row.status) {
    case 'COMMITTED':
      return {
        label: row.outcomeCode === 'COMMITTED_DRAFT' ? 'معتمد (مسودة)' : 'معتمد',
        className: 'bg-[#E6F4EA] text-[#137333] border-[#B7DFBF]',
        icon: 'check',
      };
    case 'SKIPPED':
      return {
        label: row.outcomeCode === 'ALREADY_LINKED_IDENTICAL' ? 'مرتبط مسبقاً (متخطى)' : 'متخطى',
        className: 'bg-[#E9F2F5] text-[#14566B] border-[#C5DCE3]',
        icon: 'clock',
      };
    case 'INVALID':
      return {
        label: 'غير صالح للمعاينة',
        className: 'bg-[#FDECEA] text-[#A4262C] border-[#F5C2C7]',
        icon: 'warn',
      };
    case 'PENDING':
    default:
      return {
        label: 'جاهز للاعتماد',
        className: 'bg-[#FFF8E1] text-[#8A5A00] border-[#F2D58A]',
        icon: 'clock',
      };
  }
}

export function ImportsWorkspace({ initialBatches, templateSpec }: ImportsWorkspaceProps) {
  const [batches, setBatches] = useState<ImportBatchSummaryDTO[]>(initialBatches);
  const [activeBatch, setActiveBatch] = useState<ImportBatchDetailDTO | null>(null);

  const [sourceNamespace, setSourceNamespace] = useState('pilot-office-v1');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [showMapping, setShowMapping] = useState(false);
  const [columnMapping, setColumnMapping] = useState<Record<string, string>>({});

  const [approvalMode, setApprovalMode] = useState<ImportApprovalModeValue>('ALL_OR_NOTHING');
  const [partyResolutions, setPartyResolutions] = useState<Record<string, PartyResolutionChoice>>({});
  const [commitIdempotencyKey, setCommitIdempotencyKey] = useState<string>(() => crypto.randomUUID());

  const [rollbackReason, setRollbackReason] = useState('');

  const [isPreviewing, setIsPreviewing] = useState(false);
  const [isCommitting, setIsCommitting] = useState(false);
  const [isLoadingBatch, setIsLoadingBatch] = useState(false);
  const [isRollingBack, setIsRollingBack] = useState(false);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [commitRecoveryNote, setCommitRecoveryNote] = useState<string | null>(null);
  const errorAlertRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (errorMsg && errorAlertRef.current) {
      errorAlertRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [errorMsg]);

  const refreshBatchList = async () => {
    try {
      const res = await fetch('/api/imports', { method: 'GET', cache: 'no-store' });
      const data = (await res.json().catch(() => null)) as { success?: boolean; batches?: ImportBatchSummaryDTO[] } | null;
      if (res.ok && data?.success && data.batches) {
        setBatches(data.batches);
      }
    } catch {
      // Ignore list refresh error
    }
  };

  const loadBatchDetail = async (batchId: string) => {
    setIsLoadingBatch(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/imports/${encodeURIComponent(batchId)}`, {
        method: 'GET',
        cache: 'no-store',
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        batch?: ImportBatchDetailDTO;
        error?: string;
      } | null;
      if (!res.ok || !data?.success || !data.batch) {
        setErrorMsg(data?.error ?? 'تعذر تحميل تفاصيل دفعة الاستيراد.');
        return;
      }
      setActiveBatch(data.batch);
      setCommitIdempotencyKey(crypto.randomUUID());
      setPartyResolutions({});
      setCommitRecoveryNote(null);
    } catch {
      setErrorMsg('تعذر الاتصال بالخادم لتحميل الدفعة.');
    } finally {
      setIsLoadingBatch(false);
    }
  };

  const handlePreviewSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);
    setCommitRecoveryNote(null);

    if (!selectedFile) {
      setErrorMsg('يرجى اختيار ملف CSV أولاً.');
      return;
    }

    setIsPreviewing(true);
    try {
      const formData = new FormData();
      formData.append('sourceNamespace', sourceNamespace.trim());
      formData.append('file', selectedFile);
      const cleanMapping: Record<string, string> = {};
      for (const [k, v] of Object.entries(columnMapping)) {
        if (v.trim()) cleanMapping[k] = v.trim();
      }
      if (Object.keys(cleanMapping).length > 0) {
        formData.append('columnMapping', JSON.stringify(cleanMapping));
      }

      const res = await fetch('/api/imports/preview', {
        method: 'POST',
        body: formData,
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        batch?: ImportBatchDetailDTO;
        error?: string;
      } | null;

      if (!res.ok || !data?.success || !data.batch) {
        setErrorMsg(data?.error ?? 'تعذر معاينة ملف CSV.');
        return;
      }

      setActiveBatch(data.batch);
      setPartyResolutions({});
      setCommitIdempotencyKey(crypto.randomUUID());
      setSuccessMsg('تمت المعاينة الخاصة بنجاح دون إنشاء أي سجلات فعلية بعد.');
      await refreshBatchList();
    } catch {
      setErrorMsg('تعذر الاتصال بالخادم أثناء معاينة الملف.');
    } finally {
      setIsPreviewing(false);
    }
  };

  const executeCommit = async (keyToUse: string) => {
    if (!activeBatch) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setCommitRecoveryNote(null);
    setIsCommitting(true);

    try {
      const res = await fetch(`/api/imports/${encodeURIComponent(activeBatch.id)}/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approvalMode,
          idempotencyKey: keyToUse,
          partyResolutions,
        }),
      });

      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        batch?: ImportBatchDetailDTO;
        error?: string;
      } | null;

      if (!res.ok || !data?.success || !data.batch) {
        setErrorMsg(data?.error ?? 'تعذر إتمام اعتماد الدفعة.');
        // Always re-fetch actual persisted state so uncommitted rows are never implied written
        const checkRes = await fetch(`/api/imports/${encodeURIComponent(activeBatch.id)}`, {
          method: 'GET',
          cache: 'no-store',
        }).catch(() => null);
        if (checkRes && checkRes.ok) {
          const checkData = (await checkRes.json().catch(() => null)) as {
            success?: boolean;
            batch?: ImportBatchDetailDTO;
          } | null;
          if (checkData?.success && checkData.batch) {
            setActiveBatch(checkData.batch);
            setCommitRecoveryNote(
              'تم التحقق من الحالة الفعلية المحفوظة في قاعدة البيانات. الصفوف غير المعتمدة لم تُكتب ويمكنك إعادة المحاولة بنفس مفتاح عدم التكرار.'
            );
          }
        }
        await refreshBatchList();
        return;
      }

      setActiveBatch(data.batch);
      setSuccessMsg('تم اعتماد الدفعة وتوثيق نتائج كل صف بنجاح.');
      setCommitIdempotencyKey(crypto.randomUUID());
      await refreshBatchList();
    } catch {
      setErrorMsg('انقطع الاتصال أثناء الاعتماد. جارٍ التحقق من الحالة الفعلية للدفعة...');
      try {
        const checkRes = await fetch(`/api/imports/${encodeURIComponent(activeBatch.id)}`, {
          method: 'GET',
          cache: 'no-store',
        });
        const checkData = (await checkRes.json().catch(() => null)) as {
          success?: boolean;
          batch?: ImportBatchDetailDTO;
        } | null;
        if (checkRes.ok && checkData?.success && checkData.batch) {
          setActiveBatch(checkData.batch);
          setCommitRecoveryNote(
            'تم عرض النتائج الفعلية المسجلة بالخادم. أعد المحاولة بنفس المفتاح لاستكمال أي صفوف متبقية دون تكرار.'
          );
        }
      } catch {
        setCommitRecoveryNote('تعذر التحقق التلقائي من الخادم؛ يرجى تحديث الدفعة قبل إعادة المحاولة.');
      }
    } finally {
      setIsCommitting(false);
    }
  };

  const handleRollback = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBatch) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setIsRollingBack(true);

    try {
      const res = await fetch(`/api/imports/${encodeURIComponent(activeBatch.id)}/rollback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: rollbackReason }),
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        batch?: ImportBatchDetailDTO;
        error?: string;
      } | null;

      if (!res.ok || !data?.success || !data.batch) {
        setErrorMsg(data?.error ?? 'تعذر التراجع عن الدفعة.');
        await loadBatchDetail(activeBatch.id);
        return;
      }

      setActiveBatch(data.batch);
      setRollbackReason('');
      setSuccessMsg('تم التراجع الآمن عن الدفعة وتسجيل السبب في سجل المراجعة.');
      await refreshBatchList();
    } catch {
      setErrorMsg('تعذر الاتصال بالخادم أثناء تنفيذ التراجع.');
    } finally {
      setIsRollingBack(false);
    }
  };
  const hasPendingRows = activeBatch?.rows.some((r) => r.status === 'PENDING') ?? false;
  const isBatchExpiredOrRolledBack =
    !activeBatch || activeBatch.status === 'EXPIRED' || Boolean(activeBatch.rolledBackAt);

  return (
    <div dir="rtl" lang="ar-EG" className="max-w-6xl mx-auto space-y-6 pb-12">
      <header className="bg-white border border-[#D5DFE3] rounded-[8px] p-5 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div>
          <h1 className="text-xl font-bold text-[#172A35]">استيراد البيانات والترحيل الورقي المحدود (V1)</h1>
          <p className="text-sm text-[#4D606A] mt-1">
            معاينة وتدقيق ملفات CSV الفردية قبل الاعتماد الفعلي، مع حماية ضد التكرار وحفظ الحالات الناقصة كمسودات.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a
            href="/api/imports/template"
            download="lawoffice-import-v1-template.csv"
            data-testid="download-template-link"
            className="inline-flex items-center gap-2 px-3 py-2 min-h-[44px] rounded-[6px] border border-[#14566B] text-[#14566B] hover:bg-[#E9F2F5] text-sm font-medium focus:outline-none focus:ring-2 focus:ring-[#14566B] focus:ring-offset-1"
          >
            <IconDownload className="w-4 h-4 shrink-0" />
            <span>تحميل القالب الفارغ</span>
          </a>
          <a
            href="/api/imports/template?sample=1"
            download="lawoffice-import-v1-sample.csv"
            data-testid="download-sample-link"
            className="inline-flex items-center gap-2 px-3 py-2 min-h-[44px] rounded-[6px] bg-[#14566B] text-white hover:bg-[#0F4354] text-sm font-medium focus:outline-none focus:ring-2 focus:ring-[#14566B] focus:ring-offset-1"
          >
            <IconDownload className="w-4 h-4 shrink-0" />
            <span>تحميل مثال تجريبي</span>
          </a>
        </div>
      </header>

      {errorMsg && (
        <div
          ref={errorAlertRef}
          role="alert"
          data-testid="import-error-alert"
          className="bg-[#FDECEA] border border-[#F5C2C7] text-[#A4262C] rounded-[6px] p-4 flex items-start gap-2.5"
        >
          <IconWarning className="w-5 h-5 shrink-0 mt-0.5" />
          <div className="space-y-1 text-sm">
            <p className="font-bold">{errorMsg}</p>
            {commitRecoveryNote && <p data-testid="import-recovery-note">{commitRecoveryNote}</p>}
          </div>
        </div>
      )}

      {successMsg && (
        <div
          role="status"
          data-testid="import-success-alert"
          className="bg-[#E6F4EA] border border-[#B7DFBF] text-[#137333] rounded-[6px] p-4 flex items-start gap-2.5 text-sm font-medium"
        >
          <IconCheck className="w-5 h-5 shrink-0 mt-0.5" />
          <span>{successMsg}</span>
        </div>
      )}

      <section
        aria-labelledby="template-limits-heading"
        className="bg-white border border-[#D5DFE3] rounded-[8px] p-5 space-y-3"
      >
        <h2 id="template-limits-heading" className="text-base font-bold text-[#172A35]">
          حدود قالب V1 المحدود (<bdi dir="ltr">{templateSpec.templateType}</bdi>)
        </h2>
        <ul className="list-disc ps-5 space-y-1 text-sm text-[#4D606A]">
          {templateSpec.limitsAr.map((limit, idx) => (
            <li key={idx}>{limit}</li>
          ))}
        </ul>
      </section>

      <section
        aria-labelledby="upload-preview-heading"
        className="bg-white border border-[#D5DFE3] rounded-[8px] p-5 space-y-4"
      >
        <h2 id="upload-preview-heading" className="text-base font-bold text-[#172A35]">
          1. رفع ملف CSV للمعاينة الخاصة
        </h2>

        <form onSubmit={handlePreviewSubmit} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label htmlFor="import-source-namespace" className="block text-sm font-medium text-[#172A35] mb-1">
                نطاق المصدر الثابت (<bdi dir="ltr">sourceNamespace</bdi>)
              </label>
              <input
                id="import-source-namespace"
                data-testid="import-source-namespace"
                type="text"
                dir="ltr"
                required
                value={sourceNamespace}
                onChange={(e) => setSourceNamespace(e.target.value)}
                placeholder="pilot-office-v1"
                className="w-full min-h-[44px] px-3 py-2 border border-[#B8C7CE] rounded-[6px] text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#14566B]"
              />
            </div>

            <div>
              <label htmlFor="import-file-input" className="block text-sm font-medium text-[#172A35] mb-1">
                ملف CSV (UTF-8 بحد أقصى 2 ميجابايت / 500 صف)
              </label>
              <input
                id="import-file-input"
                data-testid="import-file-input"
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                className="w-full min-h-[44px] px-3 py-2 border border-[#B8C7CE] rounded-[6px] text-sm text-[#172A35] bg-[#F8FAFB] focus:outline-none focus:ring-2 focus:ring-[#14566B]"
              />
            </div>
          </div>

          <div>
            <button
              type="button"
              onClick={() => setShowMapping((v) => !v)}
              className="text-sm font-medium text-[#14566B] hover:underline min-h-[44px] px-2 focus:outline-none focus:ring-2 focus:ring-[#14566B] rounded-[4px]"
            >
              {showMapping ? 'إخفاء تعيين الأعمدة الاختياري' : 'تخصيص تعيين الأعمدة (اختياري)'}
            </button>

            {showMapping && (
              <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 p-4 bg-[#F8FAFB] border border-[#D5DFE3] rounded-[6px]">
                {templateSpec.columns.map((col) => (
                  <div key={col.key}>
                    <label
                      htmlFor={`map-${col.key}`}
                      className="block text-xs font-medium text-[#4D606A] mb-1"
                    >
                      {col.labelAr} (<bdi dir="ltr">{col.key}</bdi>)
                    </label>
                    <input
                      id={`map-${col.key}`}
                      type="text"
                      value={columnMapping[col.key] ?? ''}
                      onChange={(e) =>
                        setColumnMapping((prev) => ({ ...prev, [col.key]: e.target.value }))
                      }
                      placeholder={col.key}
                      className="w-full min-h-[44px] px-2.5 py-1.5 border border-[#B8C7CE] rounded-[4px] text-xs bg-white focus:outline-none focus:ring-2 focus:ring-[#14566B]"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              data-testid="import-preview-submit"
              disabled={isPreviewing}
              className="inline-flex items-center gap-2 px-4 py-2.5 min-h-[44px] rounded-[6px] bg-[#14566B] text-white hover:bg-[#0F4354] disabled:opacity-60 text-sm font-bold focus:outline-none focus:ring-2 focus:ring-[#14566B] focus:ring-offset-1"
            >
              <IconUpload className="w-4 h-4 shrink-0" />
              <span>{isPreviewing ? 'جاري التحقق والمعاينة...' : 'معاينة الدفعة دون حفظ فعلي'}</span>
            </button>
          </div>
        </form>
      </section>

      {activeBatch && (
        <section
          data-testid="import-batch-detail"
          aria-labelledby="batch-detail-heading"
          className="bg-white border border-[#D5DFE3] rounded-[8px] p-5 space-y-5"
        >
          <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between border-b border-[#E5ECEF] pb-4">
            <div>
              <h2 id="batch-detail-heading" className="text-base font-bold text-[#172A35]">
                2. مراجعة الدفعة: <bdi dir="ltr">{activeBatch.originalFilename}</bdi>
              </h2>
              <p className="text-xs text-[#4D606A] mt-1">
                النطاق: <bdi dir="ltr">{activeBatch.sourceNamespace}</bdi> | الحالة:{' '}
                <strong data-testid="import-batch-status">{batchStatusLabel(activeBatch.status)}</strong>
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadBatchDetail(activeBatch.id)}
              disabled={isLoadingBatch}
              data-testid="import-refresh-batch"
              className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[44px] rounded-[6px] border border-[#B8C7CE] text-[#172A35] hover:bg-[#F4F6F7] text-sm font-medium focus:outline-none focus:ring-2 focus:ring-[#14566B]"
            >
              <IconRefresh className="w-4 h-4 shrink-0" />
              <span>تحديث الحالة الفعلية</span>
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3 text-center">
            <div className="p-3 bg-[#F8FAFB] rounded-[6px] border border-[#E5ECEF]">
              <div className="text-xs text-[#4D606A]">الإجمالي</div>
              <div className="text-lg font-bold text-[#172A35]">{activeBatch.totalRows}</div>
            </div>
            <div className="p-3 bg-[#FFF8E1] rounded-[6px] border border-[#F2D58A]">
              <div className="text-xs text-[#8A5A00]">صالحة</div>
              <div className="text-lg font-bold text-[#8A5A00]">{activeBatch.validRows}</div>
            </div>
            <div className="p-3 bg-[#FDECEA] rounded-[6px] border border-[#F5C2C7]">
              <div className="text-xs text-[#A4262C]">غير صالحة</div>
              <div className="text-lg font-bold text-[#A4262C]">{activeBatch.invalidRows}</div>
            </div>
            <div className="p-3 bg-[#FDECEA] rounded-[6px] border border-[#F5C2C7]">
              <div className="text-xs text-[#A4262C]">مكررة</div>
              <div className="text-lg font-bold text-[#A4262C]">{activeBatch.duplicateRows}</div>
            </div>
            <div className="p-3 bg-[#E6F4EA] rounded-[6px] border border-[#B7DFBF]">
              <div className="text-xs text-[#137333]">معتمدة</div>
              <div className="text-lg font-bold text-[#137333]" data-testid="import-committed-count">
                {activeBatch.committedRows}
              </div>
            </div>
            <div className="p-3 bg-[#E9F2F5] rounded-[6px] border border-[#C5DCE3]">
              <div className="text-xs text-[#14566B]">متخطاة</div>
              <div className="text-lg font-bold text-[#14566B]">{activeBatch.skippedRows}</div>
            </div>
            <div className="p-3 bg-[#F8FAFB] rounded-[6px] border border-[#D5DFE3]">
              <div className="text-xs text-[#4D606A]">مسودات</div>
              <div className="text-lg font-bold text-[#172A35]">{activeBatch.draftRecordRows}</div>
            </div>
          </div>

          <div className="space-y-3">
            {activeBatch.rows.map((row) => {
              const badge = rowStatusBadge(row);
              const title = row.rawPayload?.matter_title ?? row.normalizedPayload?.matter_title ?? 'بيانات مسودة مؤرشفة';
              const client = row.rawPayload?.client_name ?? row.normalizedPayload?.client_name ?? '';
              const chosenRes = partyResolutions[row.id] ?? row.partyResolution;

              return (
                <article
                  key={row.id}
                  data-testid={`import-row-${row.rowNumber}`}
                  className="border border-[#D5DFE3] rounded-[6px] p-4 space-y-2.5 bg-[#FCFEFF]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-bold px-2 py-1 rounded bg-[#E9F2F5] text-[#14566B]">
                        صف #{row.rowNumber}
                      </span>
                      <span className="text-xs font-mono text-[#4D606A]">
                        <bdi dir="ltr">{row.sourceRowId}</bdi>
                      </span>
                      <span className="text-sm font-bold text-[#172A35]">{title}</span>
                      {client && <span className="text-xs text-[#4D606A]">— الموكل: {client}</span>}
                    </div>

                    <span
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-bold ${badge.className}`}
                    >
                      {badge.icon === 'check' && <IconCheck className="w-3.5 h-3.5" />}
                      {badge.icon === 'warn' && <IconWarning className="w-3.5 h-3.5" />}
                      {badge.icon === 'clock' && <IconClock className="w-3.5 h-3.5" />}
                      <span>{badge.label}</span>
                    </span>
                  </div>

                  <div className="flex flex-wrap gap-2 text-xs">
                    {row.willCreateDraftMatter && (
                      <span className="px-2 py-0.5 rounded bg-[#FFF8E1] text-[#8A5A00] border border-[#F2D58A]">
                        موكل غير محدد — مسودة
                      </span>
                    )}
                    {row.willCreateDraftProceeding && (
                      <span className="px-2 py-0.5 rounded bg-[#FFF8E1] text-[#8A5A00] border border-[#F2D58A]">
                        الرقم غير مستكمل
                      </span>
                    )}
                    {(row.willCreateDraftMatter || row.willCreateDraftProceeding) && (
                      <span className="px-2 py-0.5 rounded bg-[#F4F6F7] text-[#4D606A] border border-[#D5DFE3]">
                        البيانات لسه محتاجة مراجعة
                      </span>
                    )}
                    {row.resultMatterId && (
                      <Link
                        href={`/matters/${row.resultMatterId}`}
                        className="inline-flex items-center min-h-[44px] px-3 py-1 rounded bg-[#E6F4EA] text-[#137333] border border-[#B7DFBF] hover:underline"
                      >
                        فتح الملف المنشأ
                      </Link>
                    )}
                  </div>

                  {row.transformations && row.transformations.length > 0 && (
                    <div className="text-xs text-[#4D606A] bg-[#F4F6F7] p-2 rounded">
                      <span className="font-bold">تحويلات مطبقة: </span>
                      {row.transformations.map((t, i) => (
                        <span key={i} className="inline-flex items-center gap-1 me-3 whitespace-nowrap">
                          <bdi dir="ltr">{t.field}</bdi>:{' '}
                          <bdi dir="ltr" className="whitespace-nowrap">
                            {t.originalValue || '(فارغ)'}
                          </bdi>{' '}
                          ←{' '}
                          <bdi dir="ltr" className="whitespace-nowrap">
                            {t.normalizedValue}
                          </bdi>
                        </span>
                      ))}
                    </div>
                  )}

                  {row.errors.length > 0 && (
                    <ul className="space-y-1 text-xs text-[#A4262C] bg-[#FDECEA] p-2.5 rounded border border-[#F5C2C7]">
                      {row.errors.map((err, idx) => (
                        <li key={idx} className="flex items-start gap-1.5">
                          <IconWarning className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span>{err.message}</span>
                        </li>
                      ))}
                    </ul>
                  )}

                  {row.warnings.length > 0 && (
                    <ul className="space-y-1 text-xs text-[#8A5A00] bg-[#FFF8E1] p-2 rounded border border-[#F2D58A]">
                      {row.warnings.map((w, idx) => (
                        <li key={idx}>{w.message}</li>
                      ))}
                    </ul>
                  )}

                  {row.status === 'PENDING' &&
                    row.similarPartyCandidates &&
                    row.similarPartyCandidates.length > 0 && (
                      <div
                        data-testid={`similar-party-box-${row.rowNumber}`}
                        className="p-3 bg-[#FFF8E1] border border-[#F2D58A] rounded space-y-2 text-xs"
                      >
                        <p className="font-bold text-[#8A5A00]">
                          تم العثور على أطراف مشابهة — يرجى اختيار الإجراء يدوياً (لا يوجد دمج تلقائي):
                        </p>
                        <div className="flex flex-col gap-2">
                          <label className="inline-flex items-center gap-2 min-h-[44px] cursor-pointer">
                            <input
                              type="radio"
                              name={`party-res-${row.id}`}
                              checked={chosenRes?.action === 'CREATE_NEW'}
                              onChange={() => {
                                setPartyResolutions((prev) => ({
                                  ...prev,
                                  [row.id]: { action: 'CREATE_NEW' },
                                }));
                                setCommitIdempotencyKey(crypto.randomUUID());
                              }}
                            />
                            <span>إنشاء طرف جديد مستقل بهذا الاسم</span>
                          </label>
                          {row.similarPartyCandidates.map((cand) => (
                            <label
                              key={cand.partyId}
                              className="inline-flex items-center gap-2 min-h-[44px] cursor-pointer"
                            >
                              <input
                                type="radio"
                                name={`party-res-${row.id}`}
                                checked={
                                  chosenRes?.action === 'LINK_EXISTING' &&
                                  chosenRes.partyId === cand.partyId
                                }
                                onChange={() => {
                                  setPartyResolutions((prev) => ({
                                    ...prev,
                                    [row.id]: { action: 'LINK_EXISTING', partyId: cand.partyId },
                                  }));
                                  setCommitIdempotencyKey(crypto.randomUUID());
                                }}
                              />
                              <span>
                                ربط بالطرف القائم: <strong>{cand.name}</strong>
                                {cand.primaryPhone ? (
                                  <>
                                    {' '}
                                    (<bdi dir="ltr">{cand.primaryPhone}</bdi>)
                                  </>
                                ) : null}
                              </span>
                            </label>
                          ))}
                        </div>
                      </div>
                    )}
                </article>
              );
            })}
          </div>

          {hasPendingRows && !isBatchExpiredOrRolledBack && (
            <div className="border-t border-[#E5ECEF] pt-4 space-y-4">
              <fieldset className="space-y-2">
                <legend className="text-sm font-bold text-[#172A35] mb-1">
                  3. اختيار سياسة الاعتماد الصريحة
                </legend>
                <label className="flex items-center gap-2 min-h-[44px] text-sm cursor-pointer">
                  <input
                    type="radio"
                    name="approvalMode"
                    data-testid="approval-mode-all"
                    checked={approvalMode === 'ALL_OR_NOTHING'}
                    onChange={() => {
                      setApprovalMode('ALL_OR_NOTHING');
                      setCommitIdempotencyKey(crypto.randomUUID());
                    }}
                  />
                  <span>تصحيح الدفعة بالكامل (يرفض الاعتماد إذا وُجد أي خطأ أو تشابه غير محسوم)</span>
                </label>
                <label className="flex items-center gap-2 min-h-[44px] text-sm cursor-pointer">
                  <input
                    type="radio"
                    name="approvalMode"
                    data-testid="approval-mode-valid"
                    checked={approvalMode === 'VALID_ONLY'}
                    onChange={() => {
                      setApprovalMode('VALID_ONLY');
                      setCommitIdempotencyKey(crypto.randomUUID());
                    }}
                  />
                  <span>اعتماد الصفوف الصالحة فقط وإصدار تقرير بالأخطاء</span>
                </label>
              </fieldset>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  data-testid="import-commit-submit"
                  disabled={isCommitting}
                  onClick={() => void executeCommit(commitIdempotencyKey)}
                  className="inline-flex items-center gap-2 px-4 py-2.5 min-h-[44px] rounded-[6px] bg-[#137333] text-white hover:bg-[#0E5927] disabled:opacity-60 text-sm font-bold focus:outline-none focus:ring-2 focus:ring-[#137333] focus:ring-offset-1"
                >
                  <IconCheck className="w-4 h-4 shrink-0" />
                  <span>{isCommitting ? 'جاري الاعتماد...' : 'اعتماد وتنفيذ الدفعة'}</span>
                </button>

                {commitRecoveryNote && (
                  <button
                    type="button"
                    data-testid="import-retry-commit"
                    disabled={isCommitting}
                    onClick={() => void executeCommit(commitIdempotencyKey)}
                    className="inline-flex items-center gap-2 px-4 py-2.5 min-h-[44px] rounded-[6px] border border-[#14566B] text-[#14566B] hover:bg-[#E9F2F5] text-sm font-bold focus:outline-none focus:ring-2 focus:ring-[#14566B]"
                  >
                    <IconRefresh className="w-4 h-4 shrink-0" />
                    <span>إعادة المحاولة بنفس مفتاح عدم التكرار</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {activeBatch.rollbackInspection && (
            <div
              data-testid="import-rollback-section"
              className="border-t border-[#E5ECEF] pt-4 space-y-3"
            >
              <h3 className="text-sm font-bold text-[#172A35]">حدود التراجع عن الدفعة</h3>
              <p className="text-sm text-[#4D606A]">{activeBatch.rollbackInspection.summaryMessage}</p>
              {activeBatch.rollbackInspection.canRollback && (
                <form onSubmit={handleRollback} className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    required
                    minLength={3}
                    value={rollbackReason}
                    onChange={(e) => setRollbackReason(e.target.value)}
                    placeholder="سبب التراجع أو إلغاء المسودة..."
                    data-testid="import-rollback-reason"
                    className="flex-1 min-h-[44px] px-3 py-2 border border-[#B8C7CE] rounded-[6px] text-sm focus:outline-none focus:ring-2 focus:ring-[#14566B]"
                  />
                  <button
                    type="submit"
                    disabled={isRollingBack}
                    data-testid="import-rollback-submit"
                    className="px-4 py-2.5 min-h-[44px] rounded-[6px] bg-[#A4262C] text-white hover:bg-[#821C21] disabled:opacity-60 text-sm font-bold focus:outline-none focus:ring-2 focus:ring-[#A4262C]"
                  >
                    {isRollingBack ? 'جاري التراجع...' : 'تراجع آمن عن الدفعة'}
                  </button>
                </form>
              )}
            </div>
          )}
        </section>
      )}

      <section
        aria-labelledby="recent-batches-heading"
        className="bg-white border border-[#D5DFE3] rounded-[8px] p-5 space-y-3"
      >
        <h2 id="recent-batches-heading" className="text-base font-bold text-[#172A35]">
          دفعات الاستيراد السابقة
        </h2>
        {batches.length === 0 ? (
          <p className="text-sm text-[#4D606A]">لا توجد دفعات استيراد مسجلة حتى الآن.</p>
        ) : (
          <div data-testid="import-batches-list" className="divide-y divide-[#E5ECEF]">
            {batches.map((b) => (
              <div
                key={b.id}
                className="py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2"
              >
                <div className="space-y-0.5">
                  <div className="text-sm font-bold text-[#172A35]">
                    <bdi dir="ltr">{b.originalFilename}</bdi> —{' '}
                    <span className="text-xs font-normal text-[#4D606A]">
                      (<bdi dir="ltr">{b.sourceNamespace}</bdi>)
                    </span>
                  </div>
                  <div className="text-xs text-[#4D606A]">
                    {batchStatusLabel(b.status)} | الإجمالي: {b.totalRows} | معتمدة: {b.committedRows} | أخطاء:{' '}
                    {b.invalidRows}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void loadBatchDetail(b.id)}
                  className="px-3 py-2 min-h-[44px] rounded-[6px] border border-[#14566B] text-[#14566B] hover:bg-[#E9F2F5] text-xs font-bold focus:outline-none focus:ring-2 focus:ring-[#14566B]"
                >
                  عرض التفاصيل
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}