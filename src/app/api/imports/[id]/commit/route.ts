import { NextResponse } from 'next/server';
import {
  commitImport,
  IMPORT_NO_STORE_HEADERS,
  type ImportApprovalModeValue,
  importHttpErrorResponse,
  ImportValidationError,
  type PartyResolutionChoice,
  requireImportActor,
  verifyImportMutationOrigin,
} from '@/modules/operations';

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const originErr = verifyImportMutationOrigin(request);
  if (originErr) return originErr;

  try {
    const actor = await requireImportActor(request);
    const { id } = await context.params;
    const body = (await request.json().catch(() => null)) as {
      approvalMode?: unknown;
      idempotencyKey?: unknown;
      partyResolutions?: unknown;
    } | null;

    if (!body || typeof body.idempotencyKey !== 'string' || typeof body.approvalMode !== 'string') {
      throw new ImportValidationError('بيانات اعتماد الدفعة غير مكتملة.');
    }

    const batch = await commitImport(actor, {
      batchId: id,
      approvalMode: body.approvalMode as ImportApprovalModeValue,
      idempotencyKey: body.idempotencyKey,
      partyResolutions:
        body.partyResolutions && typeof body.partyResolutions === 'object' && !Array.isArray(body.partyResolutions)
          ? (body.partyResolutions as Record<string, PartyResolutionChoice>)
          : undefined,
    });

    return NextResponse.json(
      { success: true, batch },
      { status: 200, headers: IMPORT_NO_STORE_HEADERS }
    );
  } catch (error) {
    return importHttpErrorResponse(error);
  }
}