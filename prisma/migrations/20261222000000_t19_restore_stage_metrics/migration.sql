-- T19 Round 2 additive migration: Stage 1 restore duration and manifest release identity persistence.
-- Forward-safe only: creates a new table and unique index without altering or dropping existing objects.

CREATE TABLE "restore_drill_stage_timing" (
    "id" TEXT NOT NULL,
    "drill_id" TEXT NOT NULL,
    "stage1_completed_at" TIMESTAMPTZ(3) NOT NULL,
    "script_duration_ms" INTEGER NOT NULL,
    "script_duration_seconds" INTEGER NOT NULL,
    "manifest_app_release_version" TEXT,
    "manifest_git_revision" TEXT,
    "manifest_next_build_id" TEXT,
    "manifest_build_artifact_sha256" TEXT,
    "legacy_release_metadata_waived" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "restore_drill_stage_timing_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "restore_drill_stage_timing_drill_id_key" ON "restore_drill_stage_timing"("drill_id");
