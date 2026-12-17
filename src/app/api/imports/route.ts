import { NextResponse } from 'next/server';
import {
  IMPORT_NO_STORE_HEADERS,
  importHttpErrorResponse,
  listImportBatches,
  requireImportActor,
  verifyImportReadOrigin,
} from '@/modules/operations';

export async function GET(request: Request) {
  const originErr = verifyImportReadOrigin(request);
  if (originErr) return originErr;

  try {
    const actor = await requireImportActor(request);
    const url = new URL(request.url);
    const limitParam = Number(url.searchParams.get('limit') ?? '20');
    const limit = Number.isFinite(limitParam) ? limitParam : 20;
    const batches = await listImportBatches(actor, limit);
    return NextResponse.json(
      { success: true, batches },
      { status: 200, headers: IMPORT_NO_STORE_HEADERS }
    );
  } catch (error) {
    return importHttpErrorResponse(error);
  }
}