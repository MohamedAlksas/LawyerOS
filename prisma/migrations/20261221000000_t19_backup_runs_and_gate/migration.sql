-- T19 additive migration: coordinated backup runs, exclusive maintenance write gate, and restore verification records.
-- Forward-safe only: creates new enums, new tables, and new indexes without altering or dropping any existing objects.

CREATE TYPE "BackupRunStatus" AS ENUM (
    'RUNNING',
    'DRAINING',
    'SNAPSHOTTING',
    'PINNED',
    'UPLOADING',
    'VERIFYING',
    'SUCCEEDED',
    'FAILED',
    'ABANDONED',
    'RECONCILED'
);

CREATE TYPE "BackupRepositoryTarget" AS ENUM (
    'R2',
    'USB',
    'LOCAL'
);

CREATE TYPE "RestoreDrillStatus" AS ENUM (
    'STARTED',
    'VERIFIED',
    'FAILED',
    'REJECTED'
);

CREATE TABLE "backup_run" (
    "id" TEXT NOT NULL,
    "backup_id" TEXT NOT NULL,
    "status" "BackupRunStatus" NOT NULL DEFAULT 'RUNNING',
    "owner_token" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "write_gate_opened_at" TIMESTAMPTZ(3),
    "write_gate_closed_at" TIMESTAMPTZ(3),
    "measured_downtime_ms" INTEGER,
    "snapshot_consistent_at" TIMESTAMPTZ(3),
    "completed_at" TIMESTAMPTZ(3),
    "app_release_version" TEXT,
    "git_revision" TEXT,
    "schema_migration_count" INTEGER,
    "latest_migration_name" TEXT,
    "repository_target" "BackupRepositoryTarget" NOT NULL DEFAULT 'LOCAL',
    "dump_object_key" TEXT,
    "dump_size_bytes" BIGINT,
    "dump_sha256" TEXT,
    "manifest_object_key" TEXT,
    "manifest_size_bytes" BIGINT,
    "manifest_sha256" TEXT,
    "document_version_count" INTEGER NOT NULL DEFAULT 0,
    "pinned_file_count" INTEGER NOT NULL DEFAULT 0,
    "pinned_total_bytes" BIGINT NOT NULL DEFAULT 0,
    "restic_snapshot_id" TEXT,
    "required_key_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "verified_at" TIMESTAMPTZ(3),
    "verified_read_data" BOOLEAN NOT NULL DEFAULT false,
    "pins_released_at" TIMESTAMPTZ(3),
    "reconciled_at" TIMESTAMPTZ(3),
    "reconciliation_note" TEXT,
    "error_code" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "backup_run_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "backup_run_backup_id_key" ON "backup_run"("backup_id");
CREATE INDEX "backup_run_status_started_at_idx" ON "backup_run"("status", "started_at" DESC);
CREATE INDEX "backup_run_completed_at_idx" ON "backup_run"("completed_at" DESC);
CREATE INDEX "backup_run_verified_at_idx" ON "backup_run"("verified_at" DESC);

-- Enforce at most ONE active coordinated backup run cluster-wide in PostgreSQL.
CREATE UNIQUE INDEX "backup_run_single_active_idx"
    ON "backup_run" ((1))
    WHERE "status" IN ('RUNNING', 'DRAINING', 'SNAPSHOTTING', 'PINNED', 'UPLOADING', 'VERIFYING');

CREATE TABLE "system_maintenance_gate" (
    "id" TEXT NOT NULL DEFAULT 'backup-write-gate',
    "active" BOOLEAN NOT NULL DEFAULT false,
    "reason_code" TEXT,
    "owner_backup_id" TEXT,
    "owner_token" TEXT,
    "locked_at" TIMESTAMPTZ(3),
    "expires_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "system_maintenance_gate_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "restore_verification_record" (
    "id" TEXT NOT NULL,
    "drill_id" TEXT NOT NULL,
    "backup_id" TEXT NOT NULL,
    "restic_snapshot_id" TEXT,
    "status" "RestoreDrillStatus" NOT NULL DEFAULT 'STARTED',
    "verified_at" TIMESTAMPTZ(3),
    "snapshot_consistent_at" TIMESTAMPTZ(3),
    "incident_at" TIMESTAMPTZ(3),
    "host_ready_at" TIMESTAMPTZ(3),
    "restore_started_at" TIMESTAMPTZ(3),
    "recovery_completed_at" TIMESTAMPTZ(3),
    "rpo_gap_seconds" INTEGER,
    "rto_duration_seconds" INTEGER,
    "manifest_file_count" INTEGER NOT NULL DEFAULT 0,
    "verified_file_count" INTEGER NOT NULL DEFAULT 0,
    "identities_verified_count" INTEGER NOT NULL DEFAULT 0,
    "old_sessions_revoked" BOOLEAN NOT NULL DEFAULT false,
    "jobs_blocked_verified" BOOLEAN NOT NULL DEFAULT false,
    "error_code" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "restore_verification_record_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "restore_verification_record_drill_id_key" ON "restore_verification_record"("drill_id");
CREATE INDEX "restore_verification_record_status_verified_at_idx" ON "restore_verification_record"("status", "verified_at" DESC);
CREATE INDEX "restore_verification_record_backup_id_idx" ON "restore_verification_record"("backup_id");
