import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { strToU8, zip } from 'fflate';
import { formatEgpPiastres, piastresToEgpDecimalString } from '@/lib/egp-money';
import { authorizeDownload } from '@/modules/documents/document-service';
import { createLocalDocumentStorage } from '@/modules/documents/document-storage';
import type { Actor } from '@/modules/identity/types';
import { buildCsvDocument } from './export-csv';
import {
  ExportValidationError,
  MAX_MATTER_ARCHIVE_DOCUMENTS,
  type MatterArchiveZipData,
} from './export-types';
import { renderHtmlToPdfBuffer } from './pdf-renderer';
import { renderPrintHtmlDocument } from './print-templates';

export const MAX_MATTER_ARCHIVE_BYTES = 200 * 1024 * 1024;
const OVERSIZED_ARCHIVE_MESSAGE_AR =
  'تجاوز الحجم الإجمالي لأرشيف القضية الحد الأقصى المسموح به (200 ميجابايت). يرجى تحميل المستندات الكبيرة بشكل فردي أو تحديد مجموعة جزئية من المستندات ضمن الحد المسموح.';
const PRECOMPRESSED_EXT_RE = /\.(pdf|jpe?g|png|webp|zip|gz)$/i;
const WINDOWS_RESERVED_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;
const BIDI_AND_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069<>:"|?*]/g;

/**
 * Sanitizes a filename for safe inclusion inside a ZIP archive.
 * Strips directory components, traversal sequences, control characters,
 * and Windows reserved names.
 */
export function sanitizeZipFileName(rawName: string, fallbackBase = 'document'): string {
  const baseOnly = rawName.split(/[/\\]/).pop() ?? '';
  let cleaned = baseOnly
    .replace(BIDI_AND_CONTROL_RE, '_')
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
    cleaned = cleaned.replace(/[.\s]+$/, '');
    if (!cleaned || cleaned === '.' || cleaned === '..') {
      cleaned = fallbackBase;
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
  coverage: {
    coverageStatus:
      | 'COMPLETE'
      | 'PARTIAL_SELECTION'
      | 'DOCUMENTS_EXCLUDED'
      | 'INCOMPLETE_UNAVAILABLE'
      | 'INCOMPLETE_RESTRICTED';
    isCompleteArchive: boolean;
    includedDocumentCount: number;
    totalReadyDocumentCount: number;
    omittedReadyDocumentCount: number;
    unavailableDocumentsCount: number;
    documentsIntentionallyExcluded: boolean;
    documentsAccessRestricted: boolean;
    isPartialSelection: boolean;
    selectedDocumentIds: string[] | null;
  };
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
  const archiveFiles: Record<string, Uint8Array | [Uint8Array, { level: 0 | 6 }]> = {};
  const manifestEntries: ZipManifestEntry[] = [];
  let cumulativeBytes = 0;

  const usedPaths = new Set<string>();
  const ensureUniquePath = (candidatePath: string): string => {
    if (!usedPaths.has(candidatePath)) {
      usedPaths.add(candidatePath);
      return candidatePath;
    }
    const dotIdx = candidatePath.lastIndexOf('.');
    const base = dotIdx > 0 ? candidatePath.slice(0, dotIdx) : candidatePath;
    const ext = dotIdx > 0 ? candidatePath.slice(dotIdx) : '';
    let suffix = 2;
    while (usedPaths.has(`${base}-${suffix}${ext}`)) {
      suffix++;
    }
    const unique = `${base}-${suffix}${ext}`;
    usedPaths.add(unique);
    return unique;
  };

  const addEntry = (
    entryPath: string,
    bytes: Uint8Array,
    extra?: { documentId?: string; title?: string }
  ) => {
    cumulativeBytes += bytes.byteLength;
    if (cumulativeBytes > MAX_MATTER_ARCHIVE_BYTES) {
      throw new ExportValidationError(OVERSIZED_ARCHIVE_MESSAGE_AR);
    }
    const uniquePath = ensureUniquePath(entryPath);
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const level: 0 | 6 = PRECOMPRESSED_EXT_RE.test(uniquePath) ? 0 : 6;
    archiveFiles[uniquePath] = [buf, { level }];
    manifestEntries.push({
      path: uniquePath,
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
    if (docIndex > MAX_MATTER_ARCHIVE_DOCUMENTS) {
      throw new ExportValidationError(
        `تجاوز عدد المستندات في الأرشيف الحد الأقصى المسموح به (${MAX_MATTER_ARCHIVE_DOCUMENTS} مستند).`
      );
    }
    if (cumulativeBytes + doc.sizeBytes > MAX_MATTER_ARCHIVE_BYTES) {
      throw new ExportValidationError(OVERSIZED_ARCHIVE_MESSAGE_AR);
    }
    const downloaded = await authorizeDownload(actor, doc.documentId, doc.versionId, {
      prismaOverride: prisma,
      storage: documentsStorageRoot ? createLocalDocumentStorage(documentsStorageRoot) : undefined,
      disposition: 'attachment',
      requestId: requestId ?? undefined,
    });
    try {
      // Double-verify matter scope
      if (downloaded.document.matterId !== data.summary.matter.id) {
        throw new ExportValidationError(
          'أحد المستندات لا ينتمي إلى هذه القضية ولا يمكن تضمينه في الأرشيف.'
        );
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
  const includedCount = docIndex - 1;
  const omittedReadyDocumentCount = Math.max(0, data.totalReadyDocumentsCount - includedCount);
  const isCompleteArchive =
    !data.documentsAccessRestricted &&
    !data.documentsIntentionallyExcluded &&
    !data.isPartialSelection &&
    data.unavailableDocumentsCount === 0 &&
    omittedReadyDocumentCount === 0 &&
    includedCount === data.totalReadyDocumentsCount;
  const coverageStatus: ZipManifest['coverage']['coverageStatus'] = data.documentsAccessRestricted
    ? 'INCOMPLETE_RESTRICTED'
    : data.documentsIntentionallyExcluded
      ? 'DOCUMENTS_EXCLUDED'
      : data.isPartialSelection || omittedReadyDocumentCount > 0
        ? 'PARTIAL_SELECTION'
        : data.unavailableDocumentsCount > 0
          ? 'INCOMPLETE_UNAVAILABLE'
          : 'COMPLETE';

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
    coverage: {
      coverageStatus,
      isCompleteArchive,
      includedDocumentCount: includedCount,
      totalReadyDocumentCount: data.totalReadyDocumentsCount,
      omittedReadyDocumentCount,
      unavailableDocumentsCount: data.unavailableDocumentsCount,
      documentsIntentionallyExcluded: data.documentsIntentionallyExcluded,
      documentsAccessRestricted: data.documentsAccessRestricted,
      isPartialSelection: data.isPartialSelection,
      selectedDocumentIds: data.selectedDocumentIds,
    },
    ...(data.summary.truncationWarnings?.length
      ? { truncationWarnings: data.summary.truncationWarnings }
      : {}),
    entries: manifestEntries,
  };
  const manifestBytes = strToU8(JSON.stringify(manifest, null, 2));
  if (cumulativeBytes + manifestBytes.byteLength > MAX_MATTER_ARCHIVE_BYTES) {
    throw new ExportValidationError(OVERSIZED_ARCHIVE_MESSAGE_AR);
  }
  archiveFiles['manifest.json'] = manifestBytes;

  const zipped = await new Promise<Uint8Array>((resolve, reject) => {
    zip(archiveFiles, (err, data) => {
      if (err) reject(err);
      else resolve(data);
    });
  });
  if (zipped.byteLength > MAX_MATTER_ARCHIVE_BYTES) {
    throw new ExportValidationError(OVERSIZED_ARCHIVE_MESSAGE_AR);
  }
  return Buffer.from(zipped.buffer, zipped.byteOffset, zipped.byteLength);
}