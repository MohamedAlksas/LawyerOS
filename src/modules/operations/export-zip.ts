import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { strToU8, zipSync } from 'fflate';
import { formatEgpPiastres, piastresToEgpDecimalString } from '@/lib/egp-money';
import { authorizeDownload } from '@/modules/documents/document-service';
import { createLocalDocumentStorage } from '@/modules/documents/document-storage';
import type { Actor } from '@/modules/identity/types';
import { buildCsvDocument } from './export-csv';
import type { MatterArchiveZipData } from './export-types';
import { renderHtmlToPdfBuffer } from './pdf-renderer';
import { renderPrintHtmlDocument } from './print-templates';

const WINDOWS_RESERVED_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;

/**
 * Sanitizes a filename for safe inclusion inside a ZIP archive.
 * Strips directory components, traversal sequences, control characters,
 * and Windows reserved names.
 */
export function sanitizeZipFileName(rawName: string, fallbackBase = 'document'): string {
  const baseOnly = rawName.split(/[/\\]/).pop() ?? '';
  let cleaned = baseOnly
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();

  // Remove leading/trailing dots
  cleaned = cleaned.replace(/^\.+/, '').replace(/\.+$/, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = fallbackBase;
  }

  if (WINDOWS_RESERVED_RE.test(cleaned)) {
    cleaned = `file_${cleaned}`;
  }

  if (cleaned.length > 120) {
    const extIdx = cleaned.lastIndexOf('.');
    if (extIdx > 0 && cleaned.length - extIdx <= 12) {
      const ext = cleaned.slice(extIdx);
      cleaned = `${cleaned.slice(0, 120 - ext.length)}${ext}`;
    } else {
      cleaned = cleaned.slice(0, 120);
    }
  }

  return cleaned;
}

export interface ZipManifestEntry {
  path: string;
  sizeBytes: number;
  sha256: string;
  documentId?: string;
  title?: string;
}

export interface ZipManifest {
  archiveType: 'PRIVATE_MATTER_EXPORT';
  matterId: string;
  matterFileCode: string;
  matterTitle: string;
  generatedById: string;
  generatedByName: string;
  generatedAtIso: string;
  nonBackupDisclaimer: string;
  truncationWarnings?: string[];
  entries: ZipManifestEntry[];
}

export async function buildMatterArchiveZipBuffer(params: {
  actor: Actor;
  data: MatterArchiveZipData;
  prisma?: PrismaClient;
  documentsStorageRoot?: string;
  requestId?: string | null;
}): Promise<Buffer> {
  const { actor, data, prisma, documentsStorageRoot, requestId } = params;
  const archiveFiles: Record<string, Uint8Array> = {};
  const manifestEntries: ZipManifestEntry[] = [];

  const addEntry = (
    entryPath: string,
    bytes: Uint8Array,
    extra?: { documentId?: string; title?: string }
  ) => {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    archiveFiles[entryPath] = buf;
    manifestEntries.push({
      path: entryPath,
      sizeBytes: buf.byteLength,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      ...(extra?.documentId ? { documentId: extra.documentId } : {}),
      ...(extra?.title ? { title: extra.title } : {}),
    });
  };

  // 1. Matter Summary PDF
  const summaryHtml = renderPrintHtmlDocument(data.summary);
  const summaryPdf = await renderHtmlToPdfBuffer(summaryHtml, {
    footerTitle: `ملخص القضية ${data.summary.matter.fileCode}`,
  });
  addEntry('matter-summary.pdf', summaryPdf);

  // 2. Hearings CSV (if any)
  if (data.summary.hearings.length > 0) {
    const hearingsCsv = buildCsvDocument(
      ['التاريخ', 'الوقت', 'الحالة', 'الإجراء / المحكمة', 'البيان / النتيجة'],
      data.summary.hearings.map((h) => [
        h.hearingDate,
        h.hearingTimeDisplay,
        h.status,
        h.proceedingLabel,
        h.resultSummary ?? h.purpose ?? '',
      ])
    );
    addEntry('hearings.csv', hearingsCsv);
  }

  // 3. Finance Statement CSV (only if authorized & included)
  if (data.summary.financeSummary) {
    const fsData = data.summary.financeSummary;
    const financeCsv = buildCsvDocument(
      ['البند', 'المبلغ (ج.م.)', 'العرض المنسق'],
      [
        [
          'الأتعاب المفروضة',
          piastresToEgpDecimalString(fsData.feesChargedPiastres),
          formatEgpPiastres(fsData.feesChargedPiastres, { showZeroDecimals: true }),
        ],
        [
          'الأتعاب المحصلة',
          piastresToEgpDecimalString(fsData.feesCollectedPiastres),
          formatEgpPiastres(fsData.feesCollectedPiastres, { showZeroDecimals: true }),
        ],
        [
          'الأتعاب المستحقة',
          piastresToEgpDecimalString(fsData.feesDuePiastres),
          formatEgpPiastres(fsData.feesDuePiastres, { showZeroDecimals: true }),
        ],
        [
          'المصاريف المستحقة',
          piastresToEgpDecimalString(fsData.expensesDuePiastres),
          formatEgpPiastres(fsData.expensesDuePiastres, { showZeroDecimals: true }),
        ],
        [
          'أمانات الموكل المتاحة',
          piastresToEgpDecimalString(fsData.advanceAvailablePiastres),
          formatEgpPiastres(fsData.advanceAvailablePiastres, { showZeroDecimals: true }),
        ],
      ]
    );
    addEntry('finance-statement.csv', financeCsv);
  }

  // 4. Authorized READY documents belonging ONLY to this matter
  let docIndex = 1;
  for (const doc of data.readyDocuments) {
    const downloaded = await authorizeDownload(actor, doc.documentId, doc.versionId, {
      prismaOverride: prisma,
      storage: documentsStorageRoot ? createLocalDocumentStorage(documentsStorageRoot) : undefined,
      disposition: 'attachment',
      requestId: requestId ?? undefined,
    });
    try {
      // Double-verify matter scope
      if (downloaded.document.matterId !== data.summary.matter.id) {
        continue;
      }
      const bytes = await downloaded.readBytes();
      const prefix = String(docIndex).padStart(3, '0');
      const safeName = sanitizeZipFileName(doc.originalFileName, `document-${prefix}`);
      addEntry(`documents/${prefix}-${safeName}`, bytes, {
        documentId: doc.documentId,
        title: doc.title,
      });
      docIndex++;
    } finally {
      if (downloaded.close) {
        await downloaded.close().catch(() => {});
      }
    }
  }

  // 5. Manifest (strictly free of objectKeys, filesystem paths, secrets, or other matters)
  const manifest: ZipManifest = {
    archiveType: 'PRIVATE_MATTER_EXPORT',
    matterId: data.summary.matter.id,
    matterFileCode: data.summary.matter.fileCode,
    matterTitle: data.summary.matter.title,
    generatedById: data.meta.generatedById,
    generatedByName: data.meta.generatedByName,
    generatedAtIso: data.meta.generatedAtIso,
    nonBackupDisclaimer:
      'أرشيف تصدير خاص للقضية — لا يُعد نسخة احتياطية كاملة للنظام.',
    ...(data.summary.truncationWarnings?.length
      ? { truncationWarnings: data.summary.truncationWarnings }
      : {}),
    entries: manifestEntries,
  };
  archiveFiles['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2));

  const zipped = zipSync(archiveFiles, { level: 6 });
  return Buffer.from(zipped);
}