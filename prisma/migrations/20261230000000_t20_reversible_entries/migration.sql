-- Retain the original row, identifier, business status and uniqueness reservations.
BEGIN;
ALTER TABLE "matter"
  ADD COLUMN "trashed_at" TIMESTAMPTZ(3),
  ADD COLUMN "trashed_by_id" TEXT,
  ADD COLUMN "trash_reason" TEXT,
  ADD CONSTRAINT "matter_trash_complete" CHECK (
    num_nonnulls(trashed_at, trashed_by_id, trash_reason) IN (0,3)
    AND length(btrim(trash_reason)) BETWEEN 1 AND 250
  );
CREATE INDEX "matter_bin" ON "matter" (trashed_at DESC, id) WHERE trashed_at IS NOT NULL;

ALTER TABLE "party"
  ADD COLUMN "trashed_at" TIMESTAMPTZ(3),
  ADD COLUMN "trashed_by_id" TEXT,
  ADD COLUMN "trash_reason" TEXT,
  ADD CONSTRAINT "party_trash_complete" CHECK (
    num_nonnulls(trashed_at, trashed_by_id, trash_reason) IN (0,3)
    AND length(btrim(trash_reason)) BETWEEN 1 AND 250
  );
CREATE INDEX "party_bin" ON "party" (trashed_at DESC, id) WHERE trashed_at IS NOT NULL;

ALTER TABLE "proceeding"
  ADD COLUMN "trashed_at" TIMESTAMPTZ(3),
  ADD COLUMN "trashed_by_id" TEXT,
  ADD COLUMN "trash_reason" TEXT,
  ADD CONSTRAINT "proceeding_trash_complete" CHECK (
    num_nonnulls(trashed_at, trashed_by_id, trash_reason) IN (0,3)
    AND length(btrim(trash_reason)) BETWEEN 1 AND 250
  );
CREATE INDEX "proceeding_bin" ON "proceeding" (trashed_at DESC, id) WHERE trashed_at IS NOT NULL;

ALTER TABLE "hearing"
  ADD COLUMN "trashed_at" TIMESTAMPTZ(3),
  ADD COLUMN "trashed_by_id" TEXT,
  ADD COLUMN "trash_reason" TEXT,
  ADD CONSTRAINT "hearing_trash_complete" CHECK (
    num_nonnulls(trashed_at, trashed_by_id, trash_reason) IN (0,3)
    AND length(btrim(trash_reason)) BETWEEN 1 AND 250
  );
CREATE INDEX "hearing_bin" ON "hearing" (trashed_at DESC, id) WHERE trashed_at IS NOT NULL;

ALTER TABLE "task"
  ADD COLUMN "trashed_at" TIMESTAMPTZ(3),
  ADD COLUMN "trashed_by_id" TEXT,
  ADD COLUMN "trash_reason" TEXT,
  ADD CONSTRAINT "task_trash_complete" CHECK (
    num_nonnulls(trashed_at, trashed_by_id, trash_reason) IN (0,3)
    AND length(btrim(trash_reason)) BETWEEN 1 AND 250
  );
CREATE INDEX "task_bin" ON "task" (trashed_at DESC, id) WHERE trashed_at IS NOT NULL;

ALTER TABLE "deadline"
  ADD COLUMN "trashed_at" TIMESTAMPTZ(3),
  ADD COLUMN "trashed_by_id" TEXT,
  ADD COLUMN "trash_reason" TEXT,
  ADD CONSTRAINT "deadline_trash_complete" CHECK (
    num_nonnulls(trashed_at, trashed_by_id, trash_reason) IN (0,3)
    AND length(btrim(trash_reason)) BETWEEN 1 AND 250
  );
CREATE INDEX "deadline_bin" ON "deadline" (trashed_at DESC, id) WHERE trashed_at IS NOT NULL;

-- A concurrent child insert must serialize against the parent lifecycle command.
-- Trigger arguments are fixed relation/column pairs, never request input.
CREATE FUNCTION public.recovery_require_visible_parent() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  parent_id text;
  visible boolean;
  i integer;
BEGIN
  FOR i IN 0..TG_NARGS-1 BY 2 LOOP
    parent_id := to_jsonb(NEW)->>TG_ARGV[i+1];
    IF parent_id IS NULL OR (TG_OP = 'UPDATE' AND parent_id IS NOT DISTINCT FROM (to_jsonb(OLD)->>TG_ARGV[i+1])) THEN
      CONTINUE;
    END IF;
    EXECUTE format('SELECT trashed_at IS NULL FROM public.%I WHERE id = $1 FOR SHARE', TG_ARGV[i])
      INTO visible USING parent_id;
    IF visible IS FALSE THEN
      RAISE EXCEPTION 'Parent entry is unavailable' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.recovery_guard_hidden() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF OLD.trashed_at IS NOT NULL AND (NEW.trashed_at IS NOT NULL OR
      (to_jsonb(OLD) - ARRAY['trashed_at','trashed_by_id','trash_reason','version','updatedAt','updated_at','updatedById','updated_by_id'])
      IS DISTINCT FROM
      (to_jsonb(NEW) - ARRAY['trashed_at','trashed_by_id','trash_reason','version','updatedAt','updated_at','updatedById','updated_by_id'])) THEN
    RAISE EXCEPTION 'Restore entry before editing' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER recovery_hidden BEFORE UPDATE ON "matter"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_guard_hidden();
CREATE TRIGGER recovery_hidden BEFORE UPDATE ON "party"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_guard_hidden();
CREATE TRIGGER recovery_hidden BEFORE UPDATE ON "proceeding"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_guard_hidden();
CREATE TRIGGER recovery_hidden BEFORE UPDATE ON "hearing"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_guard_hidden();
CREATE TRIGGER recovery_hidden BEFORE UPDATE ON "task"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_guard_hidden();
CREATE TRIGGER recovery_hidden BEFORE UPDATE ON "deadline"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_guard_hidden();
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "partyId" ON "party_identity"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('party','partyId');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "partyId", "matterId" ON "communication_note"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('party','partyId', 'matter','matterId');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "partyId" ON "power_of_attorney"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('party','partyId');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matterId" ON "matter_note_revision"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matterId');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matterId", "partyId" ON "matter_party"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matterId', 'party','partyId');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matterId", "parentProceedingId" ON "proceeding"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matterId', 'proceeding','parentProceedingId');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "proceedingId" ON "proceeding_party"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('proceeding','proceedingId');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matterId" ON "matter_authorization"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matterId');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "proceeding_id", "supersedes_hearing_id" ON "hearing"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('proceeding','proceeding_id', 'hearing','supersedes_hearing_id');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "hearing_id" ON "hearing_result"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('hearing','hearing_id');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "from_hearing_id", "to_hearing_id" ON "hearing_link"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('hearing','from_hearing_id', 'hearing','to_hearing_id');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matter_id", "proceeding_id", "hearing_id", "deadline_id" ON "task"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matter_id', 'proceeding','proceeding_id', 'hearing','hearing_id', 'deadline','deadline_id');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matter_id", "proceeding_id" ON "deadline"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matter_id', 'proceeding','proceeding_id');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matter_id" ON "reminder_delivery"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matter_id');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matter_id", "party_id", "proceeding_id", "hearing_id" ON "document"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matter_id', 'party','party_id', 'proceeding','proceeding_id', 'hearing','hearing_id');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matter_id" ON "money_account"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matter_id');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matter_id", "payer_party_id", "payee_party_id" ON "money_transaction"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matter_id', 'party','payer_party_id', 'party','payee_party_id');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matter_id" ON "money_line"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matter_id');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matter_id" ON "fee_agreement"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matter_id');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matter_id" ON "fee_charge"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matter_id');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matter_id", "proceeding_id" ON "expense"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matter_id', 'proceeding','proceeding_id');
CREATE TRIGGER recovery_links BEFORE INSERT OR UPDATE OF "matter_id", "party_id", "proceeding_id", "hearing_id" ON "upload_attempt"
  FOR EACH ROW EXECUTE FUNCTION public.recovery_require_visible_parent('matter','matter_id', 'party','party_id', 'proceeding','proceeding_id', 'hearing','hearing_id');
COMMIT;
