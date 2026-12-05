'use server';

import { verifyActionSecurity } from '@/modules/identity/action-security';
import { listDocuments } from './document-service';
import { documentError } from './document-errors';
import type {
  DocumentActionResult,
  ListDocumentsParams,
  ListDocumentsResult,
} from './document-types';

export async function searchDocumentsAction(
  params: ListDocumentsParams
): Promise<DocumentActionResult<ListDocumentsResult>> {
  try {
    const actor = await verifyActionSecurity('READ_DOCUMENTS');
    const data = await listDocuments(actor, params);
    return { success: true, data };
  } catch (error) {
    return documentError(error);
  }
}
