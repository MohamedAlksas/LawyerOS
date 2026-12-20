'use server';

import { revalidatePath } from 'next/cache';
import { verifyActionSecurity } from '@/modules/identity/action-security';
import { AuthenticationError, AuthorizationError, Actor } from '@/modules/identity/types';
import {
  openMatter,
  updateMatter,
  linkMatterParty,
  updateMatterParty,
  unlinkMatterParty,
  addProceeding,
  updateProceeding,
  linkProceedingParty,
  unlinkProceedingParty,
  linkMatterAuthorization,
  unlinkMatterAuthorization,
  getMatter,
  listMattersByIds,
  searchMatters,
  getPartyMatterAssociations,
  findSimilarProceedings,
  archiveMatter,
  reopenMatter,
  archiveProceeding,
  reopenProceeding,
  searchProceedings,
  unifiedSearch,
  searchMatterClients,
  listMatterAuthorizationOptions,
  type SearchMatterClientsResult,
} from './matter-service';
import {
  MatterDTO,
  MatterPartySummaryDTO,
  ProceedingSummaryDTO,
  ProceedingPartySummaryDTO,
  MatterAuthorizationSummaryDTO,
  PartyMatterAssociationsResult,
  GetPartyMatterAssociationsParams,
  FindSimilarProceedingsParams,
  FindSimilarProceedingsResult,
  OpenMatterInput,
  OpenMatterResult,
  UpdateMatterInput,
  UpdateMatterResult,
  LinkMatterPartyInput,
  UpdateMatterPartyInput,
  UnlinkMatterPartyInput,
  AddProceedingInput,
  UpdateProceedingInput,
  LinkProceedingPartyInput,
  UnlinkProceedingPartyInput,
  LinkMatterAuthorizationInput,
  UnlinkMatterAuthorizationInput,
  SearchMattersParams,
  SearchMattersResult,
  MatterListItemDTO,
  ArchiveMatterInput,
  ReopenMatterInput,
  ArchiveProceedingInput,
  ReopenProceedingInput,
  LifecycleCommandResult,
  SearchProceedingsParams,
  SearchProceedingsResult,
  UnifiedSearchParams,
  UnifiedSearchResult,
  MatterValidationError,
  LastClientRequiredError,
  PrimaryContactConflictError,
  CrossMatterLinkForbiddenError,
  ProceedingCycleDetectedError,
  ClientPoaDependencyError,
  InactiveReferenceSelectedError,
  ConcurrencyConflictError,
  NotFoundError,
  UnsupportedTransitionError,
  MatterArchivedError,
  ProceedingArchivedError,
  ActiveObligationError,
  UnauthorizedError,
} from './matter-types';
import {
  IdempotencyPayloadMismatchError,
  IdempotencyConcurrentConflictError,
} from '@/lib/idempotency';
import { isSerializationOrDeadlockError } from '@/modules/scheduling/hearing-errors';

export type ActionResult<T> =
  | { success: true; data: T }
  | {
      success: false;
      error: string;
      code?: string;
      fieldErrors?: Record<string, string>;
    };

function handleActionError(error: unknown): ActionResult<never> {
  if (error instanceof MatterValidationError) {
    return {
      success: false,
      error: error.message,
      code: 'VALIDATION_ERROR',
      fieldErrors: error.fieldErrors,
    };
  }

  if (error instanceof LastClientRequiredError) {
    return {
      success: false,
      error: error.message,
      code: 'LAST_CLIENT_REQUIRED',
    };
  }

  if (error instanceof PrimaryContactConflictError) {
    return {
      success: false,
      error: error.message,
      code: 'PRIMARY_CONTACT_CONFLICT',
    };
  }

  if (error instanceof CrossMatterLinkForbiddenError) {
    return {
      success: false,
      error: error.message,
      code: 'CROSS_MATTER_LINK_FORBIDDEN',
    };
  }

  if (error instanceof ProceedingCycleDetectedError) {
    return {
      success: false,
      error: error.message,
      code: 'PROCEEDING_CYCLE_DETECTED',
    };
  }

  if (error instanceof ClientPoaDependencyError) {
    return {
      success: false,
      error: error.message,
      code: 'CLIENT_POA_DEPENDENCY_ERROR',
    };
  }

  if (error instanceof InactiveReferenceSelectedError) {
    return {
      success: false,
      error: error.message,
      code: 'INACTIVE_REFERENCE_SELECTED',
    };
  }

  if (error instanceof ConcurrencyConflictError || isSerializationOrDeadlockError(error)) {
    return {
      success: false,
      error:
        error instanceof ConcurrencyConflictError
          ? error.message
          : new ConcurrencyConflictError().message,
      code: 'CONCURRENCY_CONFLICT',
    };
  }

  if (error instanceof NotFoundError) {
    return {
      success: false,
      error: error.message,
      code: 'NOT_FOUND',
    };
  }

  if (error instanceof UnsupportedTransitionError) {
    return {
      success: false,
      error: error.message,
      code: 'UNSUPPORTED_TRANSITION',
    };
  }

  if (error instanceof MatterArchivedError) {
    return {
      success: false,
      error: error.message,
      code: 'MATTER_ARCHIVED',
    };
  }

  if (error instanceof ProceedingArchivedError) {
    return {
      success: false,
      error: error.message,
      code: 'PROCEEDING_ARCHIVED',
    };
  }

  if (error instanceof ActiveObligationError) {
    return {
      success: false,
      error: error.message,
      code: 'ACTIVE_OBLIGATION',
    };
  }

  if (error instanceof AuthenticationError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
    };
  }

  if (error instanceof UnauthorizedError) {
    return {
      success: false,
      error: error.message || 'المستخدم غير مصرح له.',
      code: 'UNAUTHENTICATED',
    };
  }

  if (error instanceof AuthorizationError) {
    return {
      success: false,
      error: 'غير مصرح للقيام بهذه العملية.',
      code: 'FORBIDDEN',
    };
  }

  if (error instanceof IdempotencyPayloadMismatchError) {
    return {
      success: false,
      error: error.message,
      code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
    };
  }

  if (error instanceof IdempotencyConcurrentConflictError) {
    return {
      success: false,
      error: error.message,
      code: 'IDEMPOTENCY_CONCURRENT_CONFLICT',
    };
  }

  return {
    success: false,
    error: 'حدث خطأ غير متوقع أثناء معالجة الطلب. يرجى المحاولة مرة أخرى.',
    code: 'INTERNAL_ERROR',
  };
}

function safeRevalidatePath(path: string, type?: 'page' | 'layout'): void {
  try {
    revalidatePath(path, type);
  } catch {
    // Ignore outside Next.js request context (e.g. unit/integration tests)
  }
}

export async function openMatterAction(
  input: OpenMatterInput
): Promise<ActionResult<OpenMatterResult>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await openMatter(actor, input);
    safeRevalidatePath('/matters');
    safeRevalidatePath(`/matters/${data.matter.id}`);
    safeRevalidatePath('/search');
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function updateMatterAction(
  input: UpdateMatterInput
): Promise<ActionResult<UpdateMatterResult>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await updateMatter(actor, input);
    safeRevalidatePath('/matters');
    safeRevalidatePath(`/matters/${data.matter.id}`);
    safeRevalidatePath('/search');
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function linkMatterPartyAction(
  input: LinkMatterPartyInput
): Promise<ActionResult<MatterPartySummaryDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await linkMatterParty(actor, input);
    safeRevalidatePath(`/matters/${input.matterId}`);
    safeRevalidatePath('/matters');
    safeRevalidatePath('/parties');
    safeRevalidatePath('/search');
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function updateMatterPartyAction(
  input: UpdateMatterPartyInput
): Promise<ActionResult<MatterPartySummaryDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await updateMatterParty(actor, input);
    safeRevalidatePath(`/matters/${input.matterId}`);
    safeRevalidatePath('/matters');
    safeRevalidatePath('/parties');
    safeRevalidatePath('/search');
    safeRevalidatePath('/finance');
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function unlinkMatterPartyAction(
  input: UnlinkMatterPartyInput
): Promise<ActionResult<{ success: true }>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    await unlinkMatterParty(actor, input);
    safeRevalidatePath(`/matters/${input.matterId}`);
    safeRevalidatePath('/matters');
    safeRevalidatePath('/parties');
    safeRevalidatePath('/search');
    return { success: true, data: { success: true } };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function addProceedingAction(
  input: AddProceedingInput
): Promise<ActionResult<ProceedingSummaryDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await addProceeding(actor, input);
    safeRevalidatePath(`/matters/${data.matterId}`);
    safeRevalidatePath('/matters');
    safeRevalidatePath('/search');
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function updateProceedingAction(
  input: UpdateProceedingInput
): Promise<ActionResult<ProceedingSummaryDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await updateProceeding(actor, input);
    safeRevalidatePath(`/matters/${data.matterId}`);
    safeRevalidatePath(`/matters/${data.matterId}/proceedings/${data.id}`);
    safeRevalidatePath('/matters');
    safeRevalidatePath('/search');
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function linkProceedingPartyAction(
  input: LinkProceedingPartyInput
): Promise<ActionResult<ProceedingPartySummaryDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await linkProceedingParty(actor, input);
    safeRevalidatePath('/matters', 'layout');
    safeRevalidatePath('/matters');
    safeRevalidatePath('/search');
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function unlinkProceedingPartyAction(
  input: UnlinkProceedingPartyInput
): Promise<ActionResult<{ success: true }>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    await unlinkProceedingParty(actor, input);
    safeRevalidatePath('/matters', 'layout');
    safeRevalidatePath('/matters');
    safeRevalidatePath('/search');
    return { success: true, data: { success: true } };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function linkMatterAuthorizationAction(
  input: LinkMatterAuthorizationInput
): Promise<ActionResult<MatterAuthorizationSummaryDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await linkMatterAuthorization(actor, input);
    safeRevalidatePath(`/matters/${input.matterId}`);
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function unlinkMatterAuthorizationAction(
  input: UnlinkMatterAuthorizationInput
): Promise<ActionResult<{ success: true }>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    await unlinkMatterAuthorization(actor, input);
    safeRevalidatePath(`/matters/${input.matterId}`);
    return { success: true, data: { success: true } };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function getMatterAction(
  matterId: string
): Promise<ActionResult<MatterDTO>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    const data = await getMatter(matterId, actor);
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function listMatterAuthorizationOptionsAction(matterId: string): Promise<ActionResult<Awaited<ReturnType<typeof listMatterAuthorizationOptions>>>> {
  try {
    const actor = await verifyActionSecurity({ requiredPermission: 'READ_CLIENT_DATA' });
    return { success: true, data: await listMatterAuthorizationOptions(matterId, actor) };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function searchMattersAction(
  params: SearchMattersParams
): Promise<ActionResult<SearchMattersResult>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    const data = await searchMatters(params, actor);
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function getPartyMatterAssociationsAction(
  params: GetPartyMatterAssociationsParams
): Promise<ActionResult<PartyMatterAssociationsResult>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    const data = await getPartyMatterAssociations(actor, params);
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function findSimilarProceedingsAction(
  params: FindSimilarProceedingsParams
): Promise<ActionResult<FindSimilarProceedingsResult>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    const data = await findSimilarProceedings(actor, params);
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

async function verifyLifecycleActor(originatingActorId: string): Promise<Actor> {
  const actor = await verifyActionSecurity({ requiredPermission: 'WRITE_CLIENT_DATA' });
  if (actor.id !== originatingActorId) {
    throw new AuthorizationError();
  }
  return actor;
}

export async function archiveMatterAction(
  input: ArchiveMatterInput,
  originatingActorId: string
): Promise<ActionResult<LifecycleCommandResult>> {
  try {
    const actor = await verifyLifecycleActor(originatingActorId);
    const data = await archiveMatter(actor, input);
    safeRevalidatePath('/matters');
    safeRevalidatePath(`/matters/${input.matterId}`);
    safeRevalidatePath('/search');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/deadlines');
    safeRevalidatePath('/tasks');
    safeRevalidatePath('/inbox');
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function reopenMatterAction(
  input: ReopenMatterInput,
  originatingActorId: string
): Promise<ActionResult<LifecycleCommandResult>> {
  try {
    const actor = await verifyLifecycleActor(originatingActorId);
    const data = await reopenMatter(actor, input);
    safeRevalidatePath('/matters');
    safeRevalidatePath(`/matters/${input.matterId}`);
    safeRevalidatePath('/search');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/deadlines');
    safeRevalidatePath('/tasks');
    safeRevalidatePath('/inbox');
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function archiveProceedingAction(
  input: ArchiveProceedingInput,
  originatingActorId: string
): Promise<ActionResult<LifecycleCommandResult>> {
  try {
    const actor = await verifyLifecycleActor(originatingActorId);
    const data = await archiveProceeding(actor, input);
    safeRevalidatePath('/matters');
    safeRevalidatePath(`/matters/${input.matterId}`);
    safeRevalidatePath(`/matters/${input.matterId}/proceedings/${input.proceedingId}`);
    safeRevalidatePath('/search');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/deadlines');
    safeRevalidatePath('/tasks');
    safeRevalidatePath('/inbox');
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function reopenProceedingAction(
  input: ReopenProceedingInput,
  originatingActorId: string
): Promise<ActionResult<LifecycleCommandResult>> {
  try {
    const actor = await verifyLifecycleActor(originatingActorId);
    const data = await reopenProceeding(actor, input);
    safeRevalidatePath('/matters');
    safeRevalidatePath(`/matters/${input.matterId}`);
    safeRevalidatePath(`/matters/${input.matterId}/proceedings/${input.proceedingId}`);
    safeRevalidatePath('/search');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/deadlines');
    safeRevalidatePath('/tasks');
    safeRevalidatePath('/inbox');
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function searchProceedingsAction(
  params: SearchProceedingsParams
): Promise<ActionResult<SearchProceedingsResult>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    const data = await searchProceedings(params, actor);
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function unifiedSearchAction(
  params: UnifiedSearchParams
): Promise<ActionResult<UnifiedSearchResult>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    const data = await unifiedSearch(params, actor);
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function searchMatterClientsAction(
  rawParams: unknown = {}
): Promise<ActionResult<SearchMatterClientsResult>> {
  try {
    const actor = await verifyActionSecurity({ requiredPermission: 'READ_CLIENT_DATA' });
    const data = await searchMatterClients(actor, rawParams);
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

export async function getPinnedMattersAction(
  ids: string[]
): Promise<ActionResult<MatterListItemDTO[]>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    const data = await listMattersByIds(actor, ids);
    return { success: true, data };
  } catch (error) {
    return handleActionError(error);
  }
}

