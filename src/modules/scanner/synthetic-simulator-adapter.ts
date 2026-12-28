import crypto from 'node:crypto';
import { MAX_DOCUMENT_BYTES } from '@/modules/documents/document-types';
import { assertSimulatorAllowed } from './release-guard';
import { padValidPngToSize, renderSyntheticSheetPng } from './synthetic-sheet-renderer';
import {
  RICOH_SP3500SF_MAX_ADF_SHEETS,
  SCANNER_DEFAULT_DPI,
  SCANNER_DEFAULT_PAPER_SIZE,
  ScannerAdapterError,
  type CapturedPageArtifact,
  type ScannerCaptureRequest,
  type ScannerCaptureResult,
  type ScannerCaptureWarning,
  type ScannerDeviceAdapter,
  type ScannerDeviceCapabilities,
} from './types';

const SIMULATOR_SUPPORTED_SOURCES = ['FLATBED', 'ADF'] as const;
const SIMULATOR_SUPPORTED_COLORS = ['COLOR', 'GRAYSCALE', 'MONOCHROME'] as const;
const SIMULATOR_SUPPORTED_DPIS = [150, 200, 300, 600] as const;
const SIMULATOR_SUPPORTED_SIZES = ['A4', 'LETTER', 'LEGAL'] as const;

export interface SyntheticRicohSimulatorOptions {
  nodeEnvOverride?: string;
  env?: Record<string, string | undefined>;
  batchLabel?: string;
  oversizedTargetBytes?: number;
}

export class SyntheticRicohSimulatorAdapter implements ScannerDeviceAdapter {
  private readonly batchLabel?: string;
  private readonly oversizedTargetBytes: number;

  constructor(options?: SyntheticRicohSimulatorOptions) {
    assertSimulatorAllowed({
      nodeEnvOverride: options?.nodeEnvOverride,
      env: options?.env,
    });
    this.batchLabel = options?.batchLabel;
    this.oversizedTargetBytes = options?.oversizedTargetBytes ?? MAX_DOCUMENT_BYTES + 1024;
  }

  private buildCapabilities(): ScannerDeviceCapabilities {
    return {
      deviceId: 'sim-ricoh-sp3500sf',
      displayName: 'محاكي تجريبي — Ricoh Aficio SP 3500SF (بيانات وهمية)',
      model: 'Ricoh Aficio SP 3500SF',
      transport: 'SIMULATOR',
      isSynthetic: true,
      online: true,
      driverAvailable: true,
      supportedSources: [...SIMULATOR_SUPPORTED_SOURCES],
      supportedColorModes: [...SIMULATOR_SUPPORTED_COLORS],
      supportedDpis: [...SIMULATOR_SUPPORTED_DPIS],
      supportedPaperSizes: [...SIMULATOR_SUPPORTED_SIZES],
      supportsDuplex: false,
      maxAdfSheets: RICOH_SP3500SF_MAX_ADF_SHEETS,
      defaultSource: 'ADF',
      defaultColorMode: 'GRAYSCALE',
      defaultDpi: SCANNER_DEFAULT_DPI,
      defaultPaperSize: SCANNER_DEFAULT_PAPER_SIZE,
    };
  }

  async getCapabilities(): Promise<ScannerDeviceCapabilities> {
    return this.buildCapabilities();
  }

  async capture(request: ScannerCaptureRequest): Promise<ScannerCaptureResult> {
    const device = this.buildCapabilities();

    if (request.signal?.aborted) {
      throw new ScannerAdapterError('CANCELLED', 'تم إلغاء عملية المسح الضوئي.', false, 0);
    }

    switch (request.simulatedFault) {
      case 'DEVICE_OFFLINE':
        throw new ScannerAdapterError(
          'DEVICE_OFFLINE',
          'تعذر الاتصال بالماسح الضوئي (الجهاز غير متصل بالشبكة أو مغلق).',
          true
        );
      case 'MISSING_DRIVER':
        throw new ScannerAdapterError(
          'MISSING_DRIVER',
          'تعريف الماسح الضوئي غير متاح على هذا الجهاز.',
          false
        );
      case 'UNPAIRED_DEVICE':
        throw new ScannerAdapterError(
          'UNPAIRED_DEVICE',
          'الماسح الضوئي غير مقترن بهذا الحساب بعد.',
          false
        );
      case 'UNSUPPORTED_CAPABILITY':
        throw new ScannerAdapterError(
          'UNSUPPORTED_CAPABILITY',
          'الإعداد المطلوب غير مدعوم في جهاز Ricoh Aficio SP 3500SF.',
          false
        );
      case 'CANCELLED':
        throw new ScannerAdapterError('CANCELLED', 'تم إلغاء عملية المسح الضوئي.', false, 0);
      default:
        break;
    }

    if (request.duplex === true) {
      throw new ScannerAdapterError(
        'UNSUPPORTED_CAPABILITY',
        'جهاز Ricoh Aficio SP 3500SF لا يدعم المسح على الوجهين تلقائياً (مُغذّي أحادي الوجه فقط).',
        false
      );
    }

    if (!device.supportedSources.includes(request.source)) {
      throw new ScannerAdapterError('UNSUPPORTED_CAPABILITY', 'مصدر المسح غير مدعوم.', false);
    }
    if (!device.supportedColorModes.includes(request.colorMode)) {
      throw new ScannerAdapterError('UNSUPPORTED_CAPABILITY', 'وضع الألوان المطلوب غير مدعوم.', false);
    }
    if (!device.supportedDpis.includes(request.dpi)) {
      throw new ScannerAdapterError('UNSUPPORTED_CAPABILITY', 'دقة المسح (DPI) المطلوبة غير مدعومة.', false);
    }
    if (!device.supportedPaperSizes.includes(request.paperSize)) {
      throw new ScannerAdapterError('UNSUPPORTED_CAPABILITY', 'مقاس الورق المطلوب غير مدعوم.', false);
    }

    if (request.source === 'FLATBED') {
      if (request.pageCount !== 1) {
        throw new ScannerAdapterError(
          'UNSUPPORTED_CAPABILITY',
          'الزجاج المسطح يمسح ورقة واحدة فقط في كل عملية.',
          false
        );
      }
      if (request.paperSize === 'LEGAL') {
        throw new ScannerAdapterError(
          'UNSUPPORTED_CAPABILITY',
          'الزجاج المسطح لجهاز SP 3500SF يدعم حتى مقاس A4/Letter فقط ولا يدعم مقاس Legal.',
          false
        );
      }
    } else if (
      !Number.isInteger(request.pageCount) ||
      request.pageCount < 1 ||
      request.pageCount > RICOH_SP3500SF_MAX_ADF_SHEETS
    ) {
      throw new ScannerAdapterError(
        'UNSUPPORTED_CAPABILITY',
        `سعة المُغذّي التلقائي (ADF) هي من 1 إلى ${RICOH_SP3500SF_MAX_ADF_SHEETS} ورقة أحادية الوجه لكل عملية سحب.`,
        false
      );
    }

    const startPageNumber = request.startPageNumber ?? 1;
    const totalExpectedPages =
      request.totalExpectedPages ?? startPageNumber - 1 + request.pageCount;

    if (
      !Number.isInteger(startPageNumber) ||
      startPageNumber < 1 ||
      !Number.isInteger(totalExpectedPages) ||
      totalExpectedPages < 1
    ) {
      throw new ScannerAdapterError(
        'UNSUPPORTED_CAPABILITY',
        'أرقام الصفحات المطلوبة غير صالحة.',
        false
      );
    }

    const pages: CapturedPageArtifact[] = [];
    const warnings: ScannerCaptureWarning[] = [];

    if (request.simulatedFault === 'CORRUPT_PAGE_BYTES') {
      const corruptBytes = Buffer.from('CORRUPT_SCAN_DATA', 'ascii');
      pages.push({
        pageNumber: startPageNumber,
        mimeType: 'image/png',
        bytes: corruptBytes,
        widthPx: 0,
        heightPx: 0,
        dpi: request.dpi,
        colorMode: request.colorMode,
        source: request.source,
        sha256: crypto.createHash('sha256').update(corruptBytes).digest('hex'),
      });
      request.onProgress?.({
        capturedCount: 1,
        expectedCount: request.pageCount,
        currentPageNumber: startPageNumber,
      });
      return { pages, warnings, device };
    }

    if (request.simulatedFault === 'OVERSIZED_PAGE') {
      const basePng = renderSyntheticSheetPng({
        pageNumber: startPageNumber,
        totalPages: totalExpectedPages,
        colorMode: request.colorMode,
        source: request.source,
        dpi: request.dpi,
        paperSize: request.paperSize,
        batchLabel: this.batchLabel,
      });
      const oversizedBytes = padValidPngToSize(basePng, this.oversizedTargetBytes);
      pages.push({
        pageNumber: startPageNumber,
        mimeType: 'image/png',
        bytes: oversizedBytes,
        widthPx: 248,
        heightPx: 350,
        dpi: request.dpi,
        colorMode: request.colorMode,
        source: request.source,
        sha256: crypto.createHash('sha256').update(oversizedBytes).digest('hex'),
      });
      request.onProgress?.({
        capturedCount: 1,
        expectedCount: request.pageCount,
        currentPageNumber: startPageNumber,
      });
      return { pages, warnings, device };
    }

    const faultHalfwayIndex = request.pageCount <= 1 ? 0 : Math.floor(request.pageCount / 2);
    const dropIndex =
      request.simulatedFault === 'MISSING_PAGE_DROP'
        ? request.pageCount >= 3
          ? Math.floor(request.pageCount / 2)
          : request.pageCount - 1
        : -1;
    const droppedPageNumbers: number[] = [];

    for (let i = 0; i < request.pageCount; i++) {
      if (request.signal?.aborted) {
        throw new ScannerAdapterError(
          'CANCELLED',
          'تم إلغاء عملية المسح الضوئي قبل اكتمالها.',
          false,
          pages.length
        );
      }

      if (
        (request.simulatedFault === 'PAPER_JAM' ||
          request.simulatedFault === 'DISCONNECT_DURING_TRANSFER') &&
        i === faultHalfwayIndex
      ) {
        if (request.simulatedFault === 'PAPER_JAM') {
          throw new ScannerAdapterError(
            'PAPER_JAM',
            'حدث انحشار ورق أثناء السحب من المُغذّي التلقائي. أزل الورقة وأعد المحاولة.',
            false,
            pages.length
          );
        }
        throw new ScannerAdapterError(
          'DISCONNECT_DURING_TRANSFER',
          'انقطع الاتصال بالماسح الضوئي أثناء نقل الصفحات. يمكنك إعادة المحاولة لاستكمال المسح.',
          true,
          pages.length
        );
      }

      const pageNumber = startPageNumber + i;

      if (i === dropIndex) {
        droppedPageNumbers.push(pageNumber);
        continue;
      }

      const bytes = renderSyntheticSheetPng({
        pageNumber,
        totalPages: totalExpectedPages,
        colorMode: request.colorMode,
        source: request.source,
        dpi: request.dpi,
        paperSize: request.paperSize,
        batchLabel: this.batchLabel,
      });

      pages.push({
        pageNumber,
        mimeType: 'image/png',
        bytes,
        widthPx: 248,
        heightPx: 350,
        dpi: request.dpi,
        colorMode: request.colorMode,
        source: request.source,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      });

      request.onProgress?.({
        capturedCount: pages.length,
        expectedCount: request.pageCount,
        currentPageNumber: pageNumber,
      });
    }

    if (droppedPageNumbers.length > 0) {
      warnings.push({
        code: 'MISSING_PAGE_DROP',
        messageAr: `تنبيه: لم تُستلم الصفحة رقم (${droppedPageNumbers.join('، ')}) أثناء السحب. يرجى مراجعة الرزمة الورقية وإعادة مسح الصفحات الناقصة.`,
        missingPageNumbers: droppedPageNumbers,
      });
    }

    return { pages, warnings, device };
  }
}