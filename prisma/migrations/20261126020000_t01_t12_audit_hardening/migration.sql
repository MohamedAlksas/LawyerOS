-- Audit hardening migration across T01-T12 (applied within Prisma's migration transaction)

-- 1. Fix cross-user 2fa-cred-ver-% wipe in password sync trigger function
CREATE OR REPLACE FUNCTION public.trg_account_password_sync_credential_version()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_new_version INTEGER;
BEGIN
    IF OLD."password" IS DISTINCT FROM NEW."password" THEN
        UPDATE public."user"
        SET "credentialVersion" = "credentialVersion" + 1
        WHERE "id" = NEW."userId"
        RETURNING "credentialVersion" INTO v_new_version;

        IF v_new_version IS NULL THEN
            RAISE EXCEPTION 'Failed to increment credentialVersion for user %: user record not found', NEW."userId";
        END IF;

        -- Revoke all existing sessions with older credentialVersion
        DELETE FROM public."session"
        WHERE "userId" = NEW."userId"
          AND "credentialVersion" < v_new_version;

        -- Purge companion verification records ONLY for this user (exact prefix, no LIKE wildcards)
        DELETE FROM public."verification"
        WHERE starts_with("identifier", '2fa-cred-ver-' || NEW."userId" || '-');
    END IF;
    RETURN NEW;
END;
$$;

-- 2. Pin search_path on trg_audit_password_rotation
ALTER FUNCTION public.trg_audit_password_rotation() SET search_path = public, pg_catalog;

-- 3. Immutability triggers (BEFORE UPDATE OR TRUNCATE) on append-only audit/history tables
CREATE OR REPLACE FUNCTION public.trg_reject_immutable_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    RAISE EXCEPTION 'Table %.% is immutable and does not allow % operations',
        TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_event_immutable ON public."audit_event";
CREATE TRIGGER trg_audit_event_immutable
BEFORE UPDATE OR TRUNCATE ON public."audit_event"
FOR EACH STATEMENT
EXECUTE FUNCTION public.trg_reject_immutable_mutation();

DROP TRIGGER IF EXISTS trg_matter_note_revision_immutable ON public."matter_note_revision";
CREATE TRIGGER trg_matter_note_revision_immutable
BEFORE UPDATE OR TRUNCATE ON public."matter_note_revision"
FOR EACH STATEMENT
EXECUTE FUNCTION public.trg_reject_immutable_mutation();

DROP TRIGGER IF EXISTS trg_hearing_result_immutable ON public."hearing_result";
DROP TRIGGER IF EXISTS trg_hearing_result_truncate ON public."hearing_result";
DROP TRIGGER IF EXISTS trg_hearing_result_reject_update ON public."hearing_result";

CREATE OR REPLACE FUNCTION public.trg_hearing_result_reject_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    -- Only allow FK ON DELETE SET NULL cascade (pg_trigger_depth() > 1); reject direct UPDATEs (depth = 1)
    IF pg_trigger_depth() > 1
       AND OLD."supersedes_result_id" IS NOT NULL
       AND NEW."supersedes_result_id" IS NULL
       AND NEW."id" = OLD."id"
       AND NEW."hearing_id" = OLD."hearing_id"
       AND NEW."decision_text" = OLD."decision_text"
       AND NEW."summary" IS NOT DISTINCT FROM OLD."summary"
       AND NEW."attendance" IS NOT DISTINCT FROM OLD."attendance"
       AND NEW."notes" IS NOT DISTINCT FROM OLD."notes"
       AND NEW."correction_reason" IS NOT DISTINCT FROM OLD."correction_reason"
       AND NEW."next_date_disposition" = OLD."next_date_disposition"
       AND NEW."recorded_at" = OLD."recorded_at"
       AND NEW."revision" = OLD."revision"
       AND NEW."decision_document_id" IS NOT DISTINCT FROM OLD."decision_document_id"
       AND NEW."created_at" = OLD."created_at"
       AND NEW."updated_at" = OLD."updated_at"
       AND NEW."created_by_id" = OLD."created_by_id"
       AND NEW."updated_by_id" = OLD."updated_by_id" THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Table %.% is immutable and does not allow % operations',
        TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP;
END;
$$;

CREATE TRIGGER trg_hearing_result_reject_update
BEFORE UPDATE ON public."hearing_result"
FOR EACH ROW
EXECUTE FUNCTION public.trg_hearing_result_reject_update();

CREATE TRIGGER trg_hearing_result_truncate
BEFORE TRUNCATE ON public."hearing_result"
FOR EACH STATEMENT
EXECUTE FUNCTION public.trg_reject_immutable_mutation();

-- 4. Tighten hearing_result.decision_document_id FK to ON DELETE RESTRICT
ALTER TABLE "hearing_result" DROP CONSTRAINT IF EXISTS "hearing_result_decision_document_id_fkey";
ALTER TABLE "hearing_result"
    ADD CONSTRAINT "hearing_result_decision_document_id_fkey"
    FOREIGN KEY ("decision_document_id") REFERENCES "document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 5. Backfill NULL array columns and enforce NOT NULL on party.additionalPhones and court.circuitTypes
UPDATE "party" SET "additionalPhones" = ARRAY[]::TEXT[] WHERE "additionalPhones" IS NULL;
ALTER TABLE "party" ALTER COLUMN "additionalPhones" SET NOT NULL;

UPDATE "court" SET "circuitTypes" = ARRAY[]::TEXT[] WHERE "circuitTypes" IS NULL;
ALTER TABLE "court" ALTER COLUMN "circuitTypes" SET NOT NULL;

-- 6. Add missing FK indexes, partial worker/inbox indexes, and GIN tags index
CREATE INDEX IF NOT EXISTS "hearing_supersedes_hearing_id_idx"
    ON "hearing"("supersedes_hearing_id");

CREATE INDEX IF NOT EXISTS "hearing_result_supersedes_result_id_idx"
    ON "hearing_result"("supersedes_result_id");

CREATE INDEX IF NOT EXISTS "reminder_delivery_rule_id_idx"
    ON "reminder_delivery"("rule_id");

CREATE INDEX IF NOT EXISTS "reminder_delivery_job_run_id_idx"
    ON "reminder_delivery"("job_run_id");

CREATE INDEX IF NOT EXISTS "job_run_reminder_pending_due_idx"
    ON "job_run"("available_at" ASC, "created_at" ASC)
    WHERE "job_type" = 'REMINDER_DELIVERY' AND "status" = 'PENDING';

CREATE INDEX IF NOT EXISTS "job_run_reminder_running_lease_idx"
    ON "job_run"("lease_until" ASC)
    WHERE "job_type" = 'REMINDER_DELIVERY' AND "status" = 'RUNNING' AND "lease_until" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "reminder_delivery_unread_inbox_idx"
    ON "reminder_delivery"("recipient_user_id", "delivered_at" DESC)
    WHERE "status" = 'SENT' AND "read_at" IS NULL;

CREATE INDEX IF NOT EXISTS "document_tags_gin_idx"
    ON "document" USING GIN ("tags");

-- 6b. Drop redundant single-column indexes covered by composite/unique prefixes
DROP INDEX IF EXISTS "matter_status_idx";
DROP INDEX IF EXISTS "matter_party_matterId_idx";
DROP INDEX IF EXISTS "hearing_result_hearing_id_idx";
DROP INDEX IF EXISTS "hearing_link_from_hearing_id_idx";

-- 7. Clean orphaned communication_note.matterId and add missing FKs & index
CREATE INDEX IF NOT EXISTS "communication_note_matterId_idx"
    ON "communication_note"("matterId");

UPDATE public."communication_note" cn
SET "matterId" = NULL
WHERE "matterId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public."matter" m WHERE m."id" = cn."matterId");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'upload_attempt_idempotency_record_id_fkey'
          AND conrelid = 'public."upload_attempt"'::regclass
    ) THEN
        ALTER TABLE "upload_attempt"
            ADD CONSTRAINT "upload_attempt_idempotency_record_id_fkey"
            FOREIGN KEY ("idempotency_record_id") REFERENCES "idempotency_record"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'communication_note_matterId_fkey'
          AND conrelid = 'public."communication_note"'::regclass
    ) THEN
        ALTER TABLE "communication_note"
            ADD CONSTRAINT "communication_note_matterId_fkey"
            FOREIGN KEY ("matterId") REFERENCES "matter"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

-- 8. Backfill matter archive parity, legacy deadline/task fields, and enforce safe CHECK constraints
UPDATE "matter"
SET "archivedAt" = COALESCE("archivedAt", "updatedAt")
WHERE "status" = 'ARCHIVED' AND "archivedAt" IS NULL;

UPDATE "matter"
SET "status" = 'ARCHIVED'
WHERE "archivedAt" IS NOT NULL AND "status" <> 'ARCHIVED';

UPDATE public."deadline"
SET "completed_by_id" = "updated_by_id"
WHERE "status" = 'COMPLETED'
  AND ("completed_by_id" IS NULL OR btrim("completed_by_id") = '');

UPDATE public."deadline"
SET "cancelled_at" = COALESCE("cancelled_at", "updated_at"),
    "cancellation_reason" = CASE
        WHEN "cancellation_reason" IS NULL OR btrim("cancellation_reason") = '' THEN 'ملغى قبل الترقية'
        ELSE "cancellation_reason"
    END
WHERE "status" = 'CANCELLED'
  AND ("cancelled_at" IS NULL OR "cancellation_reason" IS NULL OR btrim("cancellation_reason") = '');

UPDATE public."task" t
SET "matter_id" = COALESCE(
    (SELECT p."matterId" FROM public."proceeding" p WHERE p."id" = t."proceeding_id"),
    (SELECT p2."matterId" FROM public."hearing" h JOIN public."proceeding" p2 ON p2."id" = h."proceeding_id" WHERE h."id" = t."hearing_id"),
    (SELECT d."matter_id" FROM public."deadline" d WHERE d."id" = t."deadline_id")
)
WHERE t."matter_id" IS NULL
  AND (t."proceeding_id" IS NOT NULL OR t."hearing_id" IS NOT NULL OR t."deadline_id" IS NOT NULL);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'matter_archive_status_parity_check'
          AND conrelid = 'public."matter"'::regclass
    ) THEN
        ALTER TABLE "matter"
            ADD CONSTRAINT "matter_archive_status_parity_check"
            CHECK (("status" = 'ARCHIVED') = ("archivedAt" IS NOT NULL));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'matter_closing_date_after_opening_date_check'
          AND conrelid = 'public."matter"'::regclass
    ) THEN
        ALTER TABLE "matter"
            ADD CONSTRAINT "matter_closing_date_after_opening_date_check"
            CHECK ("openingDate" IS NULL OR "closingDate" IS NULL OR "closingDate" >= "openingDate");
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'proceeding_no_self_parent_check'
          AND conrelid = 'public."proceeding"'::regclass
    ) THEN
        ALTER TABLE "proceeding"
            ADD CONSTRAINT "proceeding_no_self_parent_check"
            CHECK ("parentProceedingId" IS DISTINCT FROM "id");
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'hearing_no_self_supersede_check'
          AND conrelid = 'public."hearing"'::regclass
    ) THEN
        ALTER TABLE "hearing"
            ADD CONSTRAINT "hearing_no_self_supersede_check"
            CHECK ("supersedes_hearing_id" IS DISTINCT FROM "id");
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'hearing_link_distinct_hearings_check'
          AND conrelid = 'public."hearing_link"'::regclass
    ) THEN
        ALTER TABLE "hearing_link"
            ADD CONSTRAINT "hearing_link_distinct_hearings_check"
            CHECK ("from_hearing_id" <> "to_hearing_id");
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'hearing_result_no_self_supersede_check'
          AND conrelid = 'public."hearing_result"'::regclass
    ) THEN
        ALTER TABLE "hearing_result"
            ADD CONSTRAINT "hearing_result_no_self_supersede_check"
            CHECK ("supersedes_result_id" IS DISTINCT FROM "id");
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'hearing_result_revision_positive_check'
          AND conrelid = 'public."hearing_result"'::regclass
    ) THEN
        ALTER TABLE "hearing_result"
            ADD CONSTRAINT "hearing_result_revision_positive_check"
            CHECK ("revision" >= 1);
    END IF;

    ALTER TABLE "deadline" DROP CONSTRAINT IF EXISTS "deadline_completed_fields_check";
    ALTER TABLE "deadline"
        ADD CONSTRAINT "deadline_completed_fields_check"
        CHECK (
            "status" <> 'COMPLETED' OR (
                "completion_description" IS NOT NULL
                AND btrim("completion_description") <> ''
                AND "completed_date" IS NOT NULL
                AND "completed_at" IS NOT NULL
                AND "completed_by_id" IS NOT NULL
                AND btrim("completed_by_id") <> ''
            )
        );

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'deadline_cancelled_fields_check'
          AND conrelid = 'public."deadline"'::regclass
    ) THEN
        ALTER TABLE "deadline"
            ADD CONSTRAINT "deadline_cancelled_fields_check"
            CHECK (
                "status" <> 'CANCELLED' OR (
                    "cancellation_reason" IS NOT NULL
                    AND btrim("cancellation_reason") <> ''
                    AND "cancelled_at" IS NOT NULL
                )
            );
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'task_child_requires_matter_check'
          AND conrelid = 'public."task"'::regclass
    ) THEN
        ALTER TABLE "task"
            ADD CONSTRAINT "task_child_requires_matter_check"
            CHECK (("proceeding_id" IS NULL AND "hearing_id" IS NULL AND "deadline_id" IS NULL) OR "matter_id" IS NOT NULL);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'file_code_sequence_year_range_check'
          AND conrelid = 'public."file_code_sequence"'::regclass
    ) THEN
        ALTER TABLE "file_code_sequence"
            ADD CONSTRAINT "file_code_sequence_year_range_check"
            CHECK ("year" BETWEEN 2000 AND 9999);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'file_code_sequence_nextval_positive_check'
          AND conrelid = 'public."file_code_sequence"'::regclass
    ) THEN
        ALTER TABLE "file_code_sequence"
            ADD CONSTRAINT "file_code_sequence_nextval_positive_check"
            CHECK ("nextVal" >= 1);
    END IF;
END $$;
