import { NextResponse } from 'next/server';
import {
  getImportBatch,
  IMPORT_NO_STORE_HEADERS,
  importHttpErrorResponse,
  requireImportActor,
  verifyImportReadOrigin,
} from '@/modules/operations';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const originErr = verifyImportReadOrigin(request);
  if (originErr) return originErr;

  try {
    const actor = await requireImportActor(request);
    const { id } = await context.params;
    const batch = await getImportBatch(actor, id);
    return NextResponse.json(
      { success: true, batch },
      { status: 200, headers: IMPORT_NO_STORE_HEADERS }
    );
  } catch (error) {
    return importHttpErrorResponse(error);
  }
}