-- AlterEnum
ALTER TYPE "JobType" ADD VALUE IF NOT EXISTS 'EXPORT_GENERATE';

-- CreateEnum
CREATE TYPE "ExportReportType" AS ENUM ('HEARING_LIST', 'MATTER_SUMMARY', 'ADMINISTRATIVE_RECEIPT', 'CLIENT_STATEMENT', 'MATTER_ARCHIVE_ZIP');

-- CreateEnum
CREATE TYPE "ExportFormat" AS ENUM ('PDF', 'CSV', 'ZIP');

-- CreateEnum
CREATE TYPE "ExportJobStatus" AS ENUM ('QUEUED', 'GENERATING', 'READY', 'FAILED', 'EXPIRED', 'CANCELLED');

-- CreateTable
CREATE TABLE "export_job" (
    "id" TEXT NOT NULL,
    "report_type" "ExportReportType" NOT NULL,
    "format" "ExportFormat" NOT NULL,
    "status" "ExportJobStatus" NOT NULL DEFAULT 'QUEUED',
    "requested_by_id" TEXT NOT NULL,
    "requested_by_name" TEXT NOT NULL,
    "requested_session_id" TEXT,
    "scope" JSONB NOT NULL,
    "filter_summary" TEXT NOT NULL,
    "storage_key" TEXT,
    "file_name" TEXT,
    "mime_type" TEXT,
    "size_bytes" INTEGER,
    "sha256" TEXT,
    "idempotency_record_id" TEXT,
    "job_run_id" TEXT,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "ready_at" TIMESTAMPTZ(3),
    "expires_at" TIMESTAMPTZ(3),
    "cleaned_up_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "export_job_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "export_job_ready_fields_chk" CHECK (
        "status" <> 'READY' OR (
            "storage_key" IS NOT NULL AND
            "file_name" IS NOT NULL AND
            "mime_type" IS NOT NULL AND
            "size_bytes" IS NOT NULL AND
            "size_bytes" > 0 AND
            "sha256" IS NOT NULL AND
            "ready_at" IS NOT NULL AND
            "expires_at" IS NOT NULL AND
            "expires_at" > "ready_at"
        )
    ),
    CONSTRAINT "export_job_non_ready_no_storage_chk" CHECK (
        "status" NOT IN ('QUEUED', 'GENERATING', 'FAILED', 'CANCELLED') OR (
            "storage_key" IS NULL AND
            "ready_at" IS NULL
        )
    ),
    CONSTRAINT "export_job_size_positive_chk" CHECK (
        "size_bytes" IS NULL OR "size_bytes" > 0
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "export_job_storage_key_key" ON "export_job"("storage_key");

-- CreateIndex
CREATE UNIQUE INDEX "export_job_idempotency_record_id_key" ON "export_job"("idempotency_record_id");

-- CreateIndex
CREATE UNIQUE INDEX "export_job_job_run_id_key" ON "export_job"("job_run_id");

-- CreateIndex
CREATE INDEX "export_job_requested_by_id_created_at_idx" ON "export_job"("requested_by_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "export_job_status_expires_at_idx" ON "export_job"("status", "expires_at");

-- CreateIndex
CREATE INDEX "export_job_status_created_at_idx" ON "export_job"("status", "created_at");

-- AddForeignKey
ALTER TABLE "export_job" ADD CONSTRAINT "export_job_requested_by_id_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "export_job" ADD CONSTRAINT "export_job_idempotency_record_id_fkey" FOREIGN KEY ("idempotency_record_id") REFERENCES "idempotency_record"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "export_job" ADD CONSTRAINT "export_job_job_run_id_fkey" FOREIGN KEY ("job_run_id") REFERENCES "job_run"("id") ON DELETE SET NULL ON UPDATE CASCADE;