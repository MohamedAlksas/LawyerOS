import { NextResponse } from 'next/server';
import { recordAuditEvent } from '@/lib/audit';
import { getPrismaClient } from '@/lib/auth';
import { assertAuthorized } from '@/modules/identity/authorize';
import { buildCourtRollData } from '@/modules/operations/court-roll-data';
import { COURT_ROLL_PAGE_MARGIN } from '@/modules/operations/court-roll-shared';
import { renderCourtRollPrintHtml } from '@/modules/operations/court-roll-template';
import type { CourtRollRequestInput } from '@/modules/operations/court-roll-types';
import {
  EXPORT_NO_STORE_HEADERS,
  exportHttpErrorResponse,
  exportMethodNotAllowedResponse,
  parseExportJsonBody,
  requireExportActor,
  sanitizeExportRequestId,
  verifyExportMutationOrigin,
} from '@/modules/operations/export-http';
import { ExportValidationError } from '@/modules/operations/export-types';
import { renderHtmlToPdfBuffer } from '@/modules/operations/pdf-renderer';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<NextResponse> {
  const originError = verifyExportMutationOrigin(request);
  if (originError) {
    return originError;
  }

  try {
    const actor = await requireExportActor(request, 'EXPORT_DATA');
    assertAuthorized(actor, 'READ_CLIENT_DATA');
    const body = await parseExportJsonBody(request);
    const roll = await buildCourtRollData(actor, body as CourtRollRequestInput);

    if (roll.exceedsLimit) {
      throw new ExportValidationError(
        roll.limitResolution?.messageAr ??
          'تجاوز عدد الجلسات الحد المسموح للطباعة. يرجى تضييق الفترة أو اختيار محكمة واحدة.'
      );
    }

    const html = renderCourtRollPrintHtml(roll);
    const pdfBytes = await renderHtmlToPdfBuffer(html, {
      displayHeaderFooter: false,
      margin: COURT_ROLL_PAGE_MARGIN,
    });

    const courtGroupCount = roll.dayGroups.reduce(
      (sum, dayGroup) => sum + dayGroup.courtGroups.length,
      0
    );
    const requestId = sanitizeExportRequestId(request.headers.get('x-request-id'));

    await getPrismaClient().$transaction(async (tx) => {
      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'EXPORT_COURT_ROLL_PDF',
        entityType: 'CourtRoll',
        entityId: roll.snapshotHash,
        requestId,
        changedFields: {
          dateFrom: roll.filters.dateFrom,
          dateTo: roll.filters.dateTo,
          courtId: roll.filters.courtId,
          rowCount: roll.totalRowCount,
          dayGroupCount: roll.dayGroups.length,
          courtGroupCount,
          snapshotHash: roll.snapshotHash,
          byteLength: pdfBytes.byteLength,
          format: 'PDF',
        },
      });
    });

    return new NextResponse(new Uint8Array(pdfBytes), {
      status: 200,
      headers: {
        ...EXPORT_NO_STORE_HEADERS,
        'Content-Type': 'application/pdf',
        'Content-Length': String(pdfBytes.byteLength),
        'Content-Disposition': `attachment; filename="court-roll-${roll.filters.dateFrom}-to-${roll.filters.dateTo}.pdf"`,
        'Accept-Ranges': 'none',
        'X-Court-Roll-Snapshot': roll.snapshotHash,
      },
    });
  } catch (error) {
    return exportHttpErrorResponse(error);
  }
}

export function GET(): NextResponse {
  return exportMethodNotAllowedResponse('POST');
}

export function HEAD(): NextResponse {
  return exportMethodNotAllowedResponse('POST');
}

export function PUT(): NextResponse {
  return exportMethodNotAllowedResponse('POST');
}

export function PATCH(): NextResponse {
  return exportMethodNotAllowedResponse('POST');
}

export function DELETE(): NextResponse {
  return exportMethodNotAllowedResponse('POST');
}

export function OPTIONS(): NextResponse {
  return exportMethodNotAllowedResponse('POST');
}