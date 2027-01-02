import { Prisma, type PrismaClient } from '@prisma/client';

const recoverable = new Set(['Matter', 'Party', 'Proceeding', 'Hearing', 'Task', 'Deadline']);
// Prisma 7 ships a slim runtime model without isList. Keep the list cardinalities
// explicit and check them against the schema in the regression suite.
export const collectionKeys = new Set([
  'TeamMember.assignments',
  'Matter.teamAssignments',
  'Hearing.teamAssignments',
  'Task.teamAssignments',
  'User.sessions',
  'User.accounts',
  'User.twoFactors',
  'User.passkeys',
  'User.rememberedBrowsers',
  'User.exportJobs',
  'User.importBatches',
  'RememberedBrowser.sessions',
  'Party.additionalPhones',
  'Party.additionalPhonesNormalized',
  'Party.identities',
  'Party.communicationNotes',
  'Party.powersOfAttorney',
  'Party.matterParties',
  'Party.documents',
  'Party.payerMoneyTransactions',
  'Party.payeeMoneyTransactions',
  'PowerOfAttorney.matterAuthorizations',
  'Matter.parties',
  'Matter.proceedings',
  'Matter.authorizations',
  'Matter.tasks',
  'Matter.deadlines',
  'Matter.noteRevisions',
  'Matter.reminderDeliveries',
  'Matter.documents',
  'Matter.communicationNotes',
  'Matter.moneyAccounts',
  'Matter.moneyTransactions',
  'Matter.moneyLines',
  'Matter.feeAgreements',
  'Matter.feeCharges',
  'Matter.expenses',
  'MatterParty.proceedingParties',
  'MatterParty.moneyAccounts',
  'MatterParty.moneyLines',
  'MatterParty.feeAgreements',
  'MatterParty.feeCharges',
  'MatterParty.expenses',
  'Proceeding.childProceedings',
  'Proceeding.parties',
  'Proceeding.hearings',
  'Proceeding.tasks',
  'Proceeding.deadlines',
  'Proceeding.documents',
  'Proceeding.expenses',
  'Court.circuitTypes',
  'Court.proceedings',
  'PracticeArea.matters',
  'StorageLocation.matters',
  'Hearing.results',
  'Hearing.tasks',
  'Hearing.linksFrom',
  'Hearing.linksTo',
  'Hearing.supersededBy',
  'Hearing.documents',
  'HearingResult.supersededBy',
  'Deadline.tasks',
  'JobRun.deliveries',
  'ReminderRule.deliveries',
  'Document.tags',
  'Document.tagsNormalized',
  'Document.versions',
  'Document.uploadAttempts',
  'Document.powersOfAttorney',
  'Document.hearingResultDecisions',
  'Document.deadlineSources',
  'Document.feeAgreements',
  'Document.expenses',
  'DocumentVersion.backupPins',
  'UploadAttempt.tags',
  'MoneyAccount.lines',
  'MoneyTransaction.refunds',
  'MoneyTransaction.lines',
  'MoneyTransaction.adjustmentAllocations',
  'MoneyTransaction.expenses',
  'MoneyTransaction.advanceApplicationReversals',
  'MoneyLine.derivedLines',
  'MoneyLine.settlementAllocations',
  'MoneyLine.receivableAllocations',
  'MoneyLine.advanceSourceApplications',
  'MoneyLine.advanceDebitApplications',
  'MoneyLine.advanceTargetApplications',
  'FeeAgreement.charges',
  'MoneyAllocation.releasedBy',
  'ImportBatch.rows',
  'ImportBatch.sourceLinks',
  'ImportRow.sourceLinks',
  'BackupRun.requiredKeyIds',
]);
type Args = Record<string, unknown>;
const object = (v: unknown): v is Args => !!v && typeof v === 'object' && !Array.isArray(v);

// Prisma query extensions only intercept root operations. Apply the same scope
// to nested collections, filtered counts and relation predicates explicitly.
function visibleArgs(model: string, original: Args, scoped: boolean): Args {
  const args = { ...original };
  if (scoped && recoverable.has(model)) {
    args.where = { ...(object(args.where) ? args.where : {}), trashedAt: null };
  }
  if (object(args.where)) args.where = visibleWhere(model, args.where);
  const relations = Prisma.dmmf.datamodel.models.find((m) => m.name === model)?.fields;
  for (const key of ['include', 'select']) {
    const projection = args[key];
    if (!object(projection)) continue;
    const next = { ...projection };
    if (
      projection._count === true &&
      relations?.some((f) => collectionKeys.has(model + '.' + f.name) && recoverable.has(f.type))
    ) {
      next._count = {
        select: Object.fromEntries(
          relations
            .filter((f) => f.kind === 'object' && collectionKeys.has(model + '.' + f.name))
            .map((f) => [f.name, recoverable.has(f.type) ? { where: { trashedAt: null } } : true])
        ),
      };
    }
    args[key] = next;
    for (const field of relations ?? []) {
      if (field.kind !== 'object') continue;
      const spec = projection[field.name];
      if (
        spec === true &&
        collectionKeys.has(model + '.' + field.name) &&
        recoverable.has(field.type)
      ) {
        next[field.name] = { where: { trashedAt: null } };
      } else if (object(spec)) {
        next[field.name] = visibleArgs(
          field.type,
          spec,
          collectionKeys.has(model + '.' + field.name)
        );
      }
      if (
        collectionKeys.has(model + '.' + field.name) &&
        recoverable.has(field.type) &&
        object(projection._count)
      ) {
        const select = projection._count.select;
        if (object(select) && select[field.name]) {
          const current = next._count as { select: Args };
          const count = select[field.name];
          next._count = {
            select: {
              ...current.select,
              [field.name]: visibleArgs(field.type, object(count) ? count : {}, true),
            },
          };
        }
      }
    }
  }
  return args;
}

function visibleWhere(model: string, where: Args): Args {
  const next = { ...where };
  for (const key of ['AND', 'OR', 'NOT']) {
    const term = where[key];
    if (Array.isArray(term)) next[key] = term.map((v) => (object(v) ? visibleWhere(model, v) : v));
    else if (object(term)) next[key] = visibleWhere(model, term);
  }
  for (const field of Prisma.dmmf.datamodel.models.find((m) => m.name === model)?.fields ?? []) {
    const value = where[field.name];
    if (field.kind !== 'object' || !object(value)) continue;
    if (!collectionKeys.has(model + '.' + field.name)) {
      next[field.name] = visibleWhere(field.type, value);
      continue;
    }
    const filter = { ...value };
    next[field.name] = filter;
    for (const operator of ['some', 'none', 'every']) {
      const predicate = value[operator];
      if (!object(predicate)) continue;
      const nested = visibleWhere(field.type, predicate);
      filter[operator] = !recoverable.has(field.type)
        ? nested
        : operator === 'every'
          ? { OR: [{ trashedAt: { not: null } }, nested] }
          : { ...nested, trashedAt: null };
    }
  }
  return next;
}

export function visibleClient(base: PrismaClient): PrismaClient {
  return base.$extends({
    name: 'ordinary-office-visibility',
    query: {
      $allModels: {
        $allOperations({ model, operation, args, query }) {
          if (operation.startsWith('create') || operation === 'upsert')
            return query(visibleArgs(model, args as Args, false) as typeof args);
          return query(visibleArgs(model, args as Args, true) as typeof args);
        },
      },
    },
  }) as unknown as PrismaClient;
}
