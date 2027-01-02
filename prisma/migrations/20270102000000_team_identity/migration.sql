-- Existing principals retain their explicit roles. No data backfill or team activation.
-- The prior release provisions its sole owner explicitly.
-- CreateEnum
CREATE TYPE "TeamStatus" AS ENUM ('INVITED', 'ACTIVE', 'SUSPENDED', 'REVOKED');

-- CreateEnum
CREATE TYPE "TeamVisibility" AS ENUM ('OWNER_ONLY', 'CONFIDENTIAL', 'SHARED');

-- AlterEnum
ALTER TYPE "UserRole" ADD VALUE 'LAWYER';

-- AlterTable
ALTER TABLE "user" ALTER COLUMN "role" DROP DEFAULT;

-- AlterTable
ALTER TABLE "document" ADD COLUMN     "team_visibility" "TeamVisibility" NOT NULL DEFAULT 'OWNER_ONLY';

-- CreateTable
CREATE TABLE "team_member" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "TeamStatus" NOT NULL DEFAULT 'INVITED',
    "policy" JSONB NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "inviteHash" TEXT,
    "inviteUntil" TIMESTAMPTZ(3),
    "pendingFactor" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "team_member_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "team_assignment" (
    "id" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "matterId" TEXT,
    "hearingId" TEXT,
    "taskId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "team_assignment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "team_member_userId_key" ON "team_member"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "team_member_email_key" ON "team_member"("email");

-- CreateIndex
CREATE UNIQUE INDEX "team_member_inviteHash_key" ON "team_member"("inviteHash");

-- CreateIndex
CREATE INDEX "team_assignment_memberId_idx" ON "team_assignment"("memberId");

-- CreateIndex
CREATE UNIQUE INDEX "team_assignment_matterId_memberId_key" ON "team_assignment"("matterId", "memberId");

-- CreateIndex
CREATE UNIQUE INDEX "team_assignment_hearingId_memberId_key" ON "team_assignment"("hearingId", "memberId");

-- CreateIndex
CREATE UNIQUE INDEX "team_assignment_taskId_memberId_key" ON "team_assignment"("taskId", "memberId");

-- AddForeignKey
ALTER TABLE "team_member" ADD CONSTRAINT "team_member_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_assignment" ADD CONSTRAINT "team_assignment_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "team_member"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_assignment" ADD CONSTRAINT "team_assignment_matterId_fkey" FOREIGN KEY ("matterId") REFERENCES "matter"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_assignment" ADD CONSTRAINT "team_assignment_hearingId_fkey" FOREIGN KEY ("hearingId") REFERENCES "hearing"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_assignment" ADD CONSTRAINT "team_assignment_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "team_member" ADD CONSTRAINT "team_member_state" CHECK (
  "revision" > 0 AND "attempts" BETWEEN 0 AND 5 AND "email" = lower(trim("email"))
  AND (
    ("status" = 'INVITED' AND "userId" IS NULL AND "inviteHash" IS NOT NULL AND "inviteUntil" IS NOT NULL)
    OR ("status" = 'REVOKED' AND "userId" IS NULL AND "inviteHash" IS NULL AND "inviteUntil" IS NULL AND "pendingFactor" IS NULL)
    OR ("status" IN ('ACTIVE', 'SUSPENDED') AND "userId" IS NOT NULL AND "inviteHash" IS NULL AND "inviteUntil" IS NULL AND "pendingFactor" IS NULL)
  )
);

ALTER TABLE "team_assignment" ADD CONSTRAINT "team_assignment_one_target"
  CHECK (num_nonnulls("matterId", "hearingId", "taskId") = 1);
