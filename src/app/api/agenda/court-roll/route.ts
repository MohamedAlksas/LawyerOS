import { NextResponse } from 'next/server';
import { assertAuthorized } from '@/modules/identity/authorize';
import { buildCourtRollData } from '@/modules/operations/court-roll-data';
import type { CourtRollRequestInput } from '@/modules/operations/court-roll-types';
import {
  EXPORT_NO_STORE_HEADERS,
  exportHttpErrorResponse,
  exportMethodNotAllowedResponse,
  parseExportJsonBody,
  requireExportActor,
  verifyExportMutationOrigin,
} from '@/modules/operations/export-http';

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
    return NextResponse.json(
      { success: true, roll },
      { status: 200, headers: EXPORT_NO_STORE_HEADERS }
    );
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