-- T19 additive migration: supplemental restore drill evidence and verification flags.
-- Forward-safe only: creates a new table and indexes without altering or dropping existing objects.

CREATE TABLE "restore_drill_evidence" (
    "id" TEXT NOT NULL,
    "drill_id" TEXT NOT NULL,
    "script_duration_seconds" INTEGER,
    "rpo_target_met" BOOLEAN,
    "rto_target_met" BOOLEAN,
    "app_login_verified" BOOLEAN NOT NULL DEFAULT false,
    "recovery_code_verified" BOOLEAN NOT NULL DEFAULT false,
    "old_session_rejected_verified" BOOLEAN NOT NULL DEFAULT false,
    "pdf_and_finance_verified" BOOLEAN NOT NULL DEFAULT false,
    "source_environment" TEXT,
    "reported_at" TIMESTAMPTZ(3),
    "reported_by_actor_id" TEXT,
    "event_timestamp" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "restore_drill_evidence_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "restore_drill_evidence_drill_id_key" ON "restore_drill_evidence"("drill_id");
CREATE INDEX "restore_drill_evidence_event_timestamp_idx" ON "restore_drill_evidence"("event_timestamp" DESC);
