import { NextResponse } from 'next/server';
import {
  IMPORT_NO_STORE_HEADERS,
  importHttpErrorResponse,
  ImportValidationError,
  parseBoundedImportJsonBody,
  requireImportActor,
  rollbackImportBatch,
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
    const body = await parseBoundedImportJsonBody(request, {
      invalidJsonMessage: 'سبب التراجع مطلوب.',
    });
    if (typeof body.reason !== 'string') {
      throw new ImportValidationError('سبب التراجع مطلوب.');
    }

    const result = await rollbackImportBatch(actor, {
      batchId: id,
      reason: body.reason,
    });

    return NextResponse.json(
      { success: true, ...result },
      { status: 200, headers: IMPORT_NO_STORE_HEADERS }
    );
  } catch (error) {
    return importHttpErrorResponse(error);
  }
}