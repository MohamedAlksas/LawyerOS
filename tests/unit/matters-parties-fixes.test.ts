import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';
import type { Actor } from '@/modules/identity/types';

const { mockPrisma, mockTx, mockRevalidatePath } = vi.hoisted(() => {
  const mockTx = {
    $queryRaw: vi.fn(),
    matter: {
      findUnique: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
      findMany: vi.fn(),
    },
    proceeding: {
      findUnique: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
      findMany: vi.fn(),
    },
    court: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    practiceArea: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    storageLocation: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    party: {
      findUnique: vi.fn(),
    },
    communicationNote: {
      create: vi.fn(),
    },
    idempotencyRecord: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    auditEvent: {
      create: vi.fn(),
    },
    systemMaintenanceGate: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
  };

  const mockPrisma = {
    ...mockTx,
    systemMaintenanceGate: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    $transaction: vi.fn(async (fn: (tx: typeof mockTx) => Promise<unknown>) => fn(mockTx)),
  };

  return {
    mockPrisma,
    mockTx,
    mockRevalidatePath: vi.fn(),
  };
});

vi.mock('@/lib/auth', () => ({
  getPrismaClient: () => mockPrisma,
}));

vi.mock('next/cache', () => ({
  revalidatePath: mockRevalidatePath,
}));

vi.mock('@/lib/idempotency', async () => {
  const actual = await vi.importActual<typeof import('@/lib/idempotency')>('@/lib/idempotency');
  return {
    ...actual,
    claimIdempotencyKey: vi.fn(async () => ({ isReplay: false })),
    completeIdempotencyKey: vi.fn(async () => undefined),
  };
});

vi.mock('@/lib/audit', () => ({
  recordAuditEvent: vi.fn(async () => undefined),
}));

import {
  searchMatters,
  searchProceedings,
  findSimilarProceedings,
  archiveMatter,
} from '@/modules/matters/matter-service';
import { addCommunicationNote } from '@/modules/parties/service';
import {
  createReferenceItem,
  updateReferenceItem,
} from '@/modules/settings/reference-service';
import { ReferenceValidationError } from '@/modules/settings/reference-types';

const ADMIN_ACTOR: Actor = {
  id: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  role: 'OWNER',
  email: 'lawyer@example.com',
  name: 'محامٍ تجريبي',
  twoFactorVerified: true,
};

const COURT_ID = '33333333-3333-4333-8333-333333333333';
const MATTER_ID = '44444444-4444-4444-8444-444444444444';
const PARTY_ID = '55555555-5555-4555-8555-555555555555';

describe('Matters, Parties, and Settings bug fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('#41: searchMatters does not rewind explicit offset on the last page or when total <= limit', async () => {
    mockPrisma.matter.count.mockResolvedValueOnce(25);
    mockPrisma.matter.findMany.mockResolvedValueOnce([]);

    await searchMatters({ offset: 22, limit: 20 }, ADMIN_ACTOR);
    expect(mockPrisma.matter.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 22, take: 20 })
    );

    mockPrisma.matter.count.mockResolvedValueOnce(10);
    mockPrisma.matter.findMany.mockResolvedValueOnce([]);

    await searchMatters({ offset: 5, limit: 20 }, ADMIN_ACTOR);
    expect(mockPrisma.matter.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ skip: 5, take: 20 })
    );
  });

  it('#41: searchProceedings does not rewind explicit offset on the last page or when total <= limit', async () => {
    mockPrisma.proceeding.count.mockResolvedValueOnce(25);
    mockPrisma.proceeding.findMany.mockResolvedValueOnce([]);

    await searchProceedings({ offset: 22, limit: 20 }, ADMIN_ACTOR);
    expect(mockPrisma.proceeding.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 22, take: 20 })
    );

    mockPrisma.proceeding.count.mockResolvedValueOnce(10);
    mockPrisma.proceeding.findMany.mockResolvedValueOnce([]);

    await searchProceedings({ offset: 5, limit: 20 }, ADMIN_ACTOR);
    expect(mockPrisma.proceeding.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ skip: 5, take: 20 })
    );
  });

  it('#43: findSimilarProceedings ignores BiDi-only numberText and returns empty without querying DB', async () => {
    const result = await findSimilarProceedings(
      ADMIN_ACTOR,
      {
        courtId: COURT_ID,
        numberText: '\u200F\u200E\u202A\u202C',
      }
    );

    expect(result).toEqual({ candidates: [], hasDirectMatch: false });
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('#42: createReferenceItem maps Prisma P2002 on nameNormalized to ReferenceValidationError', async () => {
    mockTx.court.findFirst.mockResolvedValueOnce(null);
    mockTx.court.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['nameNormalized'] },
      })
    );

    await expect(
      createReferenceItem(ADMIN_ACTOR, {
        type: 'COURT',
        name: 'محكمة القاهرة الابتدائية',
        idempotencyKey: '66666666-6666-4666-8666-666666666666',
      })
    ).rejects.toBeInstanceOf(ReferenceValidationError);
  });

  it('#42: updateReferenceItem maps Prisma P2002 on nameNormalized to ReferenceValidationError', async () => {
    mockTx.$queryRaw.mockResolvedValueOnce([{ id: COURT_ID, version: 1 }]);
    mockTx.court.findFirst.mockResolvedValueOnce(null);
    mockTx.court.update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['nameNormalized'] },
      })
    );

    await expect(
      updateReferenceItem(ADMIN_ACTOR, {
        type: 'COURT',
        id: COURT_ID,
        expectedVersion: 1,
        name: 'محكمة القاهرة الابتدائية',
        isActive: true,
        idempotencyKey: '77777777-7777-4777-8777-777777777777',
      })
    ).rejects.toBeInstanceOf(ReferenceValidationError);
  });

  it('#67: archiveMatter honors options.tx instead of opening prisma.$transaction', async () => {
    const now = new Date();
    const externalTx = {
      ...mockTx,
      $queryRaw: vi.fn().mockResolvedValueOnce([
        {
          id: MATTER_ID,
          status: 'ACTIVE',
          archivedAt: null,
          version: 1,
          fileCode: '2026-0001',
          title: 'قضية تجريبية',
          updatedAt: now,
        },
      ]),
      hearing: {
        count: vi.fn().mockResolvedValueOnce(0),
      },
      deadline: {
        count: vi.fn().mockResolvedValueOnce(0),
      },
      task: {
        findMany: vi.fn().mockResolvedValueOnce([]),
      },
      proceeding: {
        ...mockTx.proceeding,
        updateMany: vi.fn().mockResolvedValueOnce({ count: 0 }),
      },
      matter: {
        ...mockTx.matter,
        update: vi.fn().mockResolvedValueOnce({
          id: MATTER_ID,
          version: 2,
          status: 'ARCHIVED',
          archivedAt: now,
          updatedAt: now,
        }),
      },
    } as unknown as Prisma.TransactionClient;

    const result = await archiveMatter(
      ADMIN_ACTOR,
      {
        matterId: MATTER_ID,
        expectedVersion: 1,
        reason: 'انتهاء النزاع',
        idempotencyKey: '88888888-8888-4888-8888-888888888888',
      },
      { tx: externalTx }
    );

    expect(result.status).toBe('ARCHIVED');
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('#67: addCommunicationNote honors options.tx instead of opening prisma.$transaction', async () => {
    const now = new Date();
    const externalTx = {
      ...mockTx,
      $executeRaw: vi.fn().mockResolvedValue(0),
      $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        if (sql.includes('pg_advisory_xact_lock_shared') || sql.includes('system_maintenance_gate')) {
          return [];
        }
        return [{ id: PARTY_ID, archivedAt: null }];
      }),
      communicationNote: {
        create: vi.fn().mockResolvedValueOnce({
          id: '99999999-9999-4999-8999-999999999999',
          partyId: PARTY_ID,
          channel: 'PHONE',
          communicationAt: now,
          summary: 'مكالمة متابعة',
          followUpRequired: false,
          followUpDate: null,
          createdAt: now,
        }),
      },
    } as unknown as Prisma.TransactionClient;

    const result = await addCommunicationNote(
      ADMIN_ACTOR,
      {
        partyId: PARTY_ID,
        channel: 'PHONE',
        communicationAt: now.toISOString(),
        summary: 'مكالمة متابعة',
        idempotencyKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      },
      { tx: externalTx }
    );

    expect(result.summary).toBe('مكالمة متابعة');
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
});
