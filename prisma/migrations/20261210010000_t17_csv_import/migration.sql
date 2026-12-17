-- CreateEnum
CREATE TYPE "MigrationVerificationStatus" AS ENUM ('UNREVIEWED', 'VERIFIED', 'DISPUTED');

-- CreateEnum
CREATE TYPE "ImportBatchStatus" AS ENUM ('DRAFT', 'VALIDATED', 'COMMITTED', 'PARTIALLY_COMMITTED', 'FAILED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "ImportApprovalMode" AS ENUM ('ALL_OR_NOTHING', 'VALID_ONLY');

-- CreateEnum
CREATE TYPE "ImportRowStatus" AS ENUM ('PENDING', 'INVALID', 'COMMITTED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "ImportEntityType" AS ENUM ('PARTY', 'MATTER', 'PROCEEDING', 'HEARING');

-- AlterTable
ALTER TABLE "matter"
ADD COLUMN "paper_file_code" TEXT,
ADD COLUMN "verification_status" "MigrationVerificationStatus",
ADD COLUMN "verified_by_name" TEXT,
ADD COLUMN "verified_date" DATE;

-- CreateIndex
CREATE INDEX "matter_verification_status_idx" ON "matter"("verification_status");

-- CreateTable
CREATE TABLE "import_batch" (
    "id" TEXT NOT NULL,
    "source_namespace" TEXT NOT NULL,
    "template_type" TEXT NOT NULL DEFAULT 'V1_LIMITED_SINGLE_FILE_MATTERS',
    "template_version" TEXT NOT NULL DEFAULT '1.0',
    "original_filename" TEXT NOT NULL,
    "file_sha256" TEXT NOT NULL,
    "file_size_bytes" INTEGER NOT NULL,
    "staging_storage_key" TEXT,
    "column_mapping" JSONB NOT NULL,
    "status" "ImportBatchStatus" NOT NULL DEFAULT 'VALIDATED',
    "approval_mode" "ImportApprovalMode",
    "total_rows" INTEGER NOT NULL DEFAULT 0,
    "valid_rows" INTEGER NOT NULL DEFAULT 0,
    "invalid_rows" INTEGER NOT NULL DEFAULT 0,
    "duplicate_rows" INTEGER NOT NULL DEFAULT 0,
    "committed_rows" INTEGER NOT NULL DEFAULT 0,
    "skipped_rows" INTEGER NOT NULL DEFAULT 0,
    "draft_record_rows" INTEGER NOT NULL DEFAULT 0,
    "commit_idempotency_key" TEXT,
    "commit_payload_hash" TEXT,
    "commit_lease_until" TIMESTAMPTZ(3),
    "idempotency_record_id" TEXT,
    "owner_id" TEXT NOT NULL,
    "owner_name" TEXT NOT NULL,
    "previewed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "committed_at" TIMESTAMPTZ(3),
    "closed_at" TIMESTAMPTZ(3),
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "staging_cleaned_up_at" TIMESTAMPTZ(3),
    "rolled_back_at" TIMESTAMPTZ(3),
    "rollback_reason" TEXT,
    "last_error" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_batch_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "import_batch_file_size_positive_chk" CHECK ("file_size_bytes" > 0),
    CONSTRAINT "import_batch_counts_non_negative_chk" CHECK (
        "total_rows" >= 0 AND
        "valid_rows" >= 0 AND
        "invalid_rows" >= 0 AND
        "duplicate_rows" >= 0 AND
        "committed_rows" >= 0 AND
        "skipped_rows" >= 0 AND
        "draft_record_rows" >= 0
    ),
    CONSTRAINT "import_batch_cleaned_no_storage_chk" CHECK (
        "staging_cleaned_up_at" IS NULL OR "staging_storage_key" IS NULL
    ),
    CONSTRAINT "import_batch_expired_no_storage_chk" CHECK (
        "status" <> 'EXPIRED' OR "staging_storage_key" IS NULL
    )
);

-- CreateTable
CREATE TABLE "import_row" (
    "id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "row_number" INTEGER NOT NULL,
    "source_row_id" TEXT NOT NULL,
    "entity_type" "ImportEntityType" NOT NULL DEFAULT 'MATTER',
    "row_hash" TEXT NOT NULL,
    "is_duplicate_in_batch" BOOLEAN NOT NULL DEFAULT false,
    "raw_payload" JSONB,
    "normalized_payload" JSONB,
    "transformations" JSONB,
    "errors" JSONB NOT NULL DEFAULT '[]',
    "warnings" JSONB NOT NULL DEFAULT '[]',
    "similar_party_candidates" JSONB,
    "party_resolution" JSONB,
    "will_create_draft_matter" BOOLEAN NOT NULL DEFAULT false,
    "will_create_draft_proceeding" BOOLEAN NOT NULL DEFAULT false,
    "status" "ImportRowStatus" NOT NULL DEFAULT 'PENDING',
    "outcome_code" TEXT,
    "result_party_id" TEXT,
    "result_matter_id" TEXT,
    "result_proceeding_id" TEXT,
    "result_hearing_id" TEXT,
    "committed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_row_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "import_row_row_number_positive_chk" CHECK ("row_number" >= 1),
    CONSTRAINT "import_row_committed_has_matter_chk" CHECK (
        "status" <> 'COMMITTED' OR "result_matter_id" IS NOT NULL
    )
);

-- CreateTable
CREATE TABLE "import_source_link" (
    "id" TEXT NOT NULL,
    "source_namespace" TEXT NOT NULL,
    "entity_type" "ImportEntityType" NOT NULL,
    "source_row_id" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "import_batch_id" TEXT NOT NULL,
    "import_row_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_id" TEXT NOT NULL,

    CONSTRAINT "import_source_link_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "import_source_link_non_empty_chk" CHECK (
        length(trim("source_namespace")) > 0 AND
        length(trim("source_row_id")) > 0 AND
        length(trim("target_id")) > 0
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "import_batch_staging_storage_key_key" ON "import_batch"("staging_storage_key");

-- CreateIndex
CREATE UNIQUE INDEX "import_batch_idempotency_record_id_key" ON "import_batch"("idempotency_record_id");

-- CreateIndex
CREATE INDEX "import_batch_owner_id_created_at_idx" ON "import_batch"("owner_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "import_batch_status_expires_at_idx" ON "import_batch"("status", "expires_at");

-- CreateIndex
CREATE INDEX "import_batch_source_namespace_created_at_idx" ON "import_batch"("source_namespace", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "import_row_batch_id_row_number_key" ON "import_row"("batch_id", "row_number");

-- CreateIndex
CREATE INDEX "import_row_batch_id_status_idx" ON "import_row"("batch_id", "status");

-- CreateIndex
CREATE INDEX "import_row_batch_id_source_row_id_idx" ON "import_row"("batch_id", "source_row_id");

-- CreateIndex
CREATE UNIQUE INDEX "import_row_batch_entity_source_active_key" ON "import_row"("batch_id", "entity_type", "source_row_id") WHERE "is_duplicate_in_batch" = false;

-- CreateIndex
CREATE UNIQUE INDEX "import_source_link_source_namespace_entity_type_source_row_id_key" ON "import_source_link"("source_namespace", "entity_type", "source_row_id");

-- CreateIndex
CREATE INDEX "import_source_link_target_id_idx" ON "import_source_link"("target_id");

-- CreateIndex
CREATE INDEX "import_source_link_import_batch_id_idx" ON "import_source_link"("import_batch_id");

-- AddForeignKey
ALTER TABLE "import_batch" ADD CONSTRAINT "import_batch_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_batch" ADD CONSTRAINT "import_batch_idempotency_record_id_fkey" FOREIGN KEY ("idempotency_record_id") REFERENCES "idempotency_record"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_row" ADD CONSTRAINT "import_row_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "import_batch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_source_link" ADD CONSTRAINT "import_source_link_import_batch_id_fkey" FOREIGN KEY ("import_batch_id") REFERENCES "import_batch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_source_link" ADD CONSTRAINT "import_source_link_import_row_id_fkey" FOREIGN KEY ("import_row_id") REFERENCES "import_row"("id") ON DELETE RESTRICT ON UPDATE CASCADE;