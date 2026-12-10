-- Codebase Review Remediation Migration:
-- 1. Enforce 0..1 PartyIdentity per Party via UNIQUE constraint on party_identity(partyId).
-- 2. Harden trg_proceeding_matter_immutable to reject matterId change when child proceedings exist.
-- 3. Harden trg_matter_party_finance_immutable & add power_of_attorney partyId guard for proceeding_party, expense, and matter_authorization.
-- 4. Harden trg_fee_agreement_integrity to enforce document READY/clean/unarchived status parity with trg_expense_integrity.
-- 5. Harden trg_money_line_integrity and trg_money_transaction_matter_parity for FEE_CHARGE, FEE_PAYMENT, EXPENSE_REIMBURSEMENT, ADVANCE_RECEIPT, ADVANCE_TO_FEE, and MIXED_RECEIPT account/side rules.

-- 1. Deduplicate any legacy extra party_identity rows (keep earliest createdAt, id) and enforce UNIQUE(partyId)
DELETE FROM public."party_identity" pi
USING (
    SELECT "id",
           ROW_NUMBER() OVER (PARTITION BY "partyId" ORDER BY "createdAt" ASC, "id" ASC) AS rn
    FROM public."party_identity"
) ranked
WHERE pi."id" = ranked."id"
  AND ranked.rn > 1;

DROP INDEX IF EXISTS public."party_identity_partyId_idx";
CREATE UNIQUE INDEX IF NOT EXISTS "party_identity_partyId_key"
    ON public."party_identity"("partyId");

-- 2. Harden trg_proceeding_matter_immutable to also check child proceedings
CREATE OR REPLACE FUNCTION public.trg_proceeding_matter_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    IF NEW."matterId" IS DISTINCT FROM OLD."matterId" THEN
        IF EXISTS (SELECT 1 FROM public."expense" WHERE "proceeding_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."hearing" WHERE "proceeding_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."deadline" WHERE "proceeding_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."task" WHERE "proceeding_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."document" WHERE "proceeding_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."proceeding_party" WHERE "proceedingId" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."proceeding" WHERE "parentProceedingId" = OLD."id") THEN
            RAISE EXCEPTION 'Cannot modify matterId of proceeding (%) while referenced by child or financial records', OLD."id";
        END IF;
    END IF;
    RETURN NULL;
END;
$$;

-- 3. Harden trg_matter_party_finance_immutable & add power_of_attorney partyId guard
CREATE OR REPLACE FUNCTION public.trg_matter_party_finance_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    IF NEW."matterId" IS DISTINCT FROM OLD."matterId"
       OR NEW."role" IS DISTINCT FROM OLD."role"
       OR NEW."partyId" IS DISTINCT FROM OLD."partyId" THEN
        IF EXISTS (SELECT 1 FROM public."money_account" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."money_line" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."fee_agreement" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."fee_charge" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."expense" WHERE "client_matter_party_id" = OLD."id") THEN
            RAISE EXCEPTION 'Cannot modify matterId, role, or partyId of matter_party (%) while referenced by financial records', OLD."id";
        END IF;
    END IF;

    IF NEW."matterId" IS DISTINCT FROM OLD."matterId" THEN
        IF EXISTS (SELECT 1 FROM public."proceeding_party" WHERE "matterPartyId" = OLD."id") THEN
            RAISE EXCEPTION 'Cannot modify matterId of matter_party (%) while referenced by proceeding_party', OLD."id";
        END IF;
    END IF;

    IF OLD."role" = 'CLIENT'::"MatterPartyRole"
       AND (
           NEW."matterId" IS DISTINCT FROM OLD."matterId"
           OR NEW."role" IS DISTINCT FROM OLD."role"
           OR NEW."partyId" IS DISTINCT FROM OLD."partyId"
       ) THEN
        IF EXISTS (
            SELECT 1
            FROM public."matter_authorization" ma
            JOIN public."power_of_attorney" poa ON poa."id" = ma."powerOfAttorneyId"
            WHERE ma."matterId" = OLD."matterId"
              AND poa."partyId" = OLD."partyId"
        ) AND NOT EXISTS (
            SELECT 1
            FROM public."matter_party" mp
            WHERE mp."matterId" = OLD."matterId"
              AND mp."partyId" = OLD."partyId"
              AND mp."role" = 'CLIENT'::"MatterPartyRole"
              AND mp."id" <> OLD."id"
        ) THEN
            RAISE EXCEPTION 'Cannot modify CLIENT matter_party (%) while referenced by matter_authorization', OLD."id";
        END IF;
    END IF;

    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_power_of_attorney_party_parity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    IF NEW."partyId" IS DISTINCT FROM OLD."partyId" THEN
        IF EXISTS (
            SELECT 1
            FROM public."matter_authorization" ma
            WHERE ma."powerOfAttorneyId" = NEW."id"
              AND NOT EXISTS (
                  SELECT 1
                  FROM public."matter_party" mp
                  WHERE mp."matterId" = ma."matterId"
                    AND mp."partyId" = NEW."partyId"
                    AND mp."role" = 'CLIENT'::"MatterPartyRole"
              )
        ) THEN
            RAISE EXCEPTION 'power_of_attorney (%) partyId (%) is not a CLIENT on all authorized matters',
                NEW."id", NEW."partyId";
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "power_of_attorney_party_parity_tg" ON public."power_of_attorney";
CREATE TRIGGER "power_of_attorney_party_parity_tg"
    BEFORE UPDATE OF "partyId"
    ON public."power_of_attorney"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_power_of_attorney_party_parity();

-- 4. Harden trg_fee_agreement_integrity for document readiness & unarchived parity
CREATE OR REPLACE FUNCTION public.trg_fee_agreement_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_doc RECORD;
BEGIN
    PERFORM 1
    FROM public."matter_party"
    WHERE "id" = NEW."client_matter_party_id"
      AND "matterId" = NEW."matter_id"
      AND "role" = 'CLIENT'::"MatterPartyRole"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'fee_agreement client_matter_party_id (%) does not belong to a CLIENT on matter_id (%)',
            NEW."client_matter_party_id", NEW."matter_id";
    END IF;

    IF NEW."agreement_document_id" IS NOT NULL
       AND (TG_OP = 'INSERT' OR NEW."agreement_document_id" IS DISTINCT FROM OLD."agreement_document_id") THEN
        SELECT d."id", d."matter_id", d."archived_at", dv."upload_status", dv."scan_status"
        INTO v_doc
        FROM public."document" d
        LEFT JOIN public."document_version" dv ON dv."id" = d."current_version_id"
        WHERE d."id" = NEW."agreement_document_id"
        FOR SHARE OF d;

        IF NOT FOUND OR v_doc."matter_id" IS DISTINCT FROM NEW."matter_id" THEN
            RAISE EXCEPTION 'fee_agreement agreement_document_id (%) must belong to matter (%)',
                NEW."agreement_document_id", NEW."matter_id";
        END IF;

        IF v_doc."archived_at" IS NOT NULL THEN
            RAISE EXCEPTION 'fee_agreement agreement_document_id (%) cannot be archived', NEW."agreement_document_id";
        END IF;

        IF v_doc."upload_status" IS DISTINCT FROM 'READY'::"DocumentVersionUploadStatus"
           OR v_doc."scan_status" IS NULL
           OR v_doc."scan_status" NOT IN ('NOT_SCANNED_POLICY'::"DocumentScanStatus", 'CLEAN'::"DocumentScanStatus") THEN
            RAISE EXCEPTION 'fee_agreement agreement_document_id (%) current version must be READY and clean',
                NEW."agreement_document_id";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

-- 5A. Harden trg_money_line_integrity for standard operational transaction kinds
CREATE OR REPLACE FUNCTION public.trg_money_line_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_acct RECORD;
    v_tx RECORD;
    v_orig_line RECORD;
    v_refund_orig_kind "MoneyTransactionKind";
BEGIN
    SELECT "matter_id", "client_matter_party_id", "type"
    INTO v_acct
    FROM public."money_account"
    WHERE "id" = NEW."account_id";

    IF NOT FOUND THEN
        RAISE EXCEPTION 'money_line references unknown money_account (account_id=%)', NEW."account_id";
    END IF;

    IF NEW."matter_id" IS DISTINCT FROM v_acct."matter_id"
       OR NEW."client_matter_party_id" IS DISTINCT FROM v_acct."client_matter_party_id" THEN
        RAISE EXCEPTION 'money_line dimensions (matter_id=%, client_matter_party_id=%) must match money_account (account_id=%)',
            NEW."matter_id", NEW."client_matter_party_id", NEW."account_id";
    END IF;

    SELECT "matter_id", "kind", "reversal_of_id", "refund_of_id"
    INTO v_tx
    FROM public."money_transaction"
    WHERE "id" = NEW."transaction_id"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'money_line references unknown money_transaction (transaction_id=%)', NEW."transaction_id";
    END IF;

    IF v_tx."matter_id" IS NOT NULL
       AND NEW."matter_id" IS NOT NULL
       AND v_tx."matter_id" IS DISTINCT FROM NEW."matter_id" THEN
        RAISE EXCEPTION 'money_line matter_id (%) does not match money_transaction matter_id (%)',
            NEW."matter_id", v_tx."matter_id";
    END IF;

    IF NEW."matter_id" IS NOT NULL THEN
        PERFORM 1
        FROM public."matter_party"
        WHERE "id" = NEW."client_matter_party_id"
          AND "matterId" = NEW."matter_id"
          AND "role" = 'CLIENT'::"MatterPartyRole"
        FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_line client_matter_party_id (%) does not belong to a CLIENT on matter_id (%)',
                NEW."client_matter_party_id", NEW."matter_id";
        END IF;
    END IF;

    IF v_tx."kind" = 'FEE_CHARGE'::"MoneyTransactionKind" THEN
        IF NOT (
            (v_acct."type" = 'FEE_RECEIVABLE'::"MoneyAccountType" AND NEW."side" = 'DEBIT'::"MoneyLineSide")
            OR (v_acct."type" = 'FEE_BASIS'::"MoneyAccountType" AND NEW."side" = 'CREDIT'::"MoneyLineSide")
        ) THEN
            RAISE EXCEPTION 'FEE_CHARGE money_line has invalid account type (%) or side (%)', v_acct."type", NEW."side";
        END IF;
    END IF;

    IF v_tx."kind" = 'FEE_PAYMENT'::"MoneyTransactionKind" THEN
        IF NOT (
            (v_acct."type" = 'CASH_CLEARING'::"MoneyAccountType" AND NEW."side" = 'DEBIT'::"MoneyLineSide")
            OR (v_acct."type" = 'FEE_RECEIVABLE'::"MoneyAccountType" AND NEW."side" = 'CREDIT'::"MoneyLineSide")
        ) THEN
            RAISE EXCEPTION 'FEE_PAYMENT money_line has invalid account type (%) or side (%)', v_acct."type", NEW."side";
        END IF;
    END IF;

    IF v_tx."kind" = 'EXPENSE_REIMBURSEMENT'::"MoneyTransactionKind" THEN
        IF NOT (
            (v_acct."type" = 'CASH_CLEARING'::"MoneyAccountType" AND NEW."side" = 'DEBIT'::"MoneyLineSide")
            OR (v_acct."type" = 'EXPENSE_RECEIVABLE'::"MoneyAccountType" AND NEW."side" = 'CREDIT'::"MoneyLineSide")
        ) THEN
            RAISE EXCEPTION 'EXPENSE_REIMBURSEMENT money_line has invalid account type (%) or side (%)', v_acct."type", NEW."side";
        END IF;
    END IF;

    IF v_tx."kind" = 'ADVANCE_RECEIPT'::"MoneyTransactionKind" THEN
        IF NOT (
            (v_acct."type" = 'CASH_CLEARING'::"MoneyAccountType" AND NEW."side" = 'DEBIT'::"MoneyLineSide")
            OR (v_acct."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND NEW."side" = 'CREDIT'::"MoneyLineSide")
        ) THEN
            RAISE EXCEPTION 'ADVANCE_RECEIPT money_line has invalid account type (%) or side (%)', v_acct."type", NEW."side";
        END IF;
    END IF;

    IF v_tx."kind" = 'ADVANCE_TO_FEE'::"MoneyTransactionKind" THEN
        IF NOT (
            (v_acct."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND NEW."side" = 'DEBIT'::"MoneyLineSide")
            OR (v_acct."type" = 'FEE_RECEIVABLE'::"MoneyAccountType" AND NEW."side" = 'CREDIT'::"MoneyLineSide")
        ) THEN
            RAISE EXCEPTION 'ADVANCE_TO_FEE money_line has invalid account type (%) or side (%)', v_acct."type", NEW."side";
        END IF;
    END IF;

    IF v_tx."kind" = 'MIXED_RECEIPT'::"MoneyTransactionKind" THEN
        IF NOT (
            (v_acct."type" = 'CASH_CLEARING'::"MoneyAccountType" AND NEW."side" = 'DEBIT'::"MoneyLineSide")
            OR (
                v_acct."type" IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType", 'CLIENT_ADVANCE'::"MoneyAccountType")
                AND NEW."side" = 'CREDIT'::"MoneyLineSide"
            )
        ) THEN
            RAISE EXCEPTION 'MIXED_RECEIPT money_line has invalid account type (%) or side (%)', v_acct."type", NEW."side";
        END IF;
    END IF;

    IF v_tx."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind" THEN
        IF v_acct."type" = 'CASH_CLEARING'::"MoneyAccountType" THEN
            RAISE EXCEPTION 'FEE_ADJUSTMENT money_line cannot target CASH_CLEARING (fee adjustments and reclassifications are non-cash)';
        END IF;
        IF v_acct."type" NOT IN (
            'FEE_BASIS'::"MoneyAccountType",
            'FEE_RECEIVABLE'::"MoneyAccountType",
            'CLIENT_ADVANCE'::"MoneyAccountType"
        ) THEN
            RAISE EXCEPTION 'FEE_ADJUSTMENT money_line has unsupported account type (%)', v_acct."type";
        END IF;
        IF v_acct."type" = 'FEE_BASIS'::"MoneyAccountType" AND NEW."side" <> 'DEBIT'::"MoneyLineSide" THEN
            RAISE EXCEPTION 'FEE_ADJUSTMENT FEE_BASIS money_line must be DEBIT';
        END IF;
        IF v_acct."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND NEW."side" <> 'CREDIT'::"MoneyLineSide" THEN
            RAISE EXCEPTION 'FEE_ADJUSTMENT CLIENT_ADVANCE money_line must be CREDIT';
        END IF;
    END IF;

    IF v_tx."kind" = 'OPENING_BALANCE'::"MoneyTransactionKind" THEN
        IF v_acct."type" IN ('CASH_CLEARING'::"MoneyAccountType", 'FEE_BASIS'::"MoneyAccountType") THEN
            RAISE EXCEPTION 'OPENING_BALANCE money_line cannot target CASH_CLEARING or FEE_BASIS';
        END IF;
        IF v_acct."type" = 'FEE_RECEIVABLE'::"MoneyAccountType" AND NEW."side" <> 'DEBIT'::"MoneyLineSide" THEN
            RAISE EXCEPTION 'OPENING_BALANCE FEE_RECEIVABLE money_line must be DEBIT';
        END IF;
        IF v_acct."type" = 'EXPENSE_RECEIVABLE'::"MoneyAccountType" AND NEW."side" <> 'DEBIT'::"MoneyLineSide" THEN
            RAISE EXCEPTION 'OPENING_BALANCE EXPENSE_RECEIVABLE money_line must be DEBIT';
        END IF;
        IF v_acct."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND NEW."side" <> 'CREDIT'::"MoneyLineSide" THEN
            RAISE EXCEPTION 'OPENING_BALANCE CLIENT_ADVANCE money_line must be CREDIT';
        END IF;
        IF v_acct."type" NOT IN (
            'OPENING_BRIDGE'::"MoneyAccountType",
            'FEE_RECEIVABLE'::"MoneyAccountType",
            'EXPENSE_RECEIVABLE'::"MoneyAccountType",
            'CLIENT_ADVANCE'::"MoneyAccountType"
        ) THEN
            RAISE EXCEPTION 'OPENING_BALANCE money_line has unsupported account type (%)', v_acct."type";
        END IF;
    END IF;

    IF v_tx."kind" = 'REFUND'::"MoneyTransactionKind" THEN
        IF v_acct."type" = 'CASH_CLEARING'::"MoneyAccountType" THEN
            IF NEW."side" <> 'CREDIT'::"MoneyLineSide" OR NEW."original_line_id" IS NOT NULL THEN
                RAISE EXCEPTION 'REFUND CASH_CLEARING money_line must be CREDIT with NULL original_line_id';
            END IF;
        ELSE
            IF v_acct."type" NOT IN (
                'FEE_RECEIVABLE'::"MoneyAccountType",
                'EXPENSE_RECEIVABLE'::"MoneyAccountType",
                'CLIENT_ADVANCE'::"MoneyAccountType"
            ) THEN
                RAISE EXCEPTION 'REFUND non-cash money_line has unsupported account type (%)', v_acct."type";
            END IF;
            IF NEW."original_line_id" IS NULL OR NEW."side" <> 'DEBIT'::"MoneyLineSide" THEN
                RAISE EXCEPTION 'REFUND non-cash money_line must be DEBIT and specify original_line_id';
            END IF;
            SELECT "kind" INTO v_refund_orig_kind
            FROM public."money_transaction"
            WHERE "id" = v_tx."refund_of_id";
            IF v_refund_orig_kind IN ('OPENING_BALANCE'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
               AND v_acct."type" <> 'CLIENT_ADVANCE'::"MoneyAccountType" THEN
                RAISE EXCEPTION 'REFUND of % can only debit CLIENT_ADVANCE (got %)', v_refund_orig_kind, v_acct."type";
            END IF;
        END IF;
    END IF;

    IF v_tx."kind" = 'REVERSAL'::"MoneyTransactionKind"
       AND v_acct."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
       AND NEW."side" = 'DEBIT'::"MoneyLineSide"
       AND NEW."original_line_id" IS NULL THEN
        RAISE EXCEPTION 'REVERSAL CLIENT_ADVANCE DEBIT money_line must specify original_line_id';
    END IF;

    IF NEW."original_line_id" IS NOT NULL THEN
        IF v_tx."kind" NOT IN ('REVERSAL'::"MoneyTransactionKind", 'REFUND'::"MoneyTransactionKind") THEN
            RAISE EXCEPTION 'money_line original_line_id (%) is only allowed on REVERSAL or REFUND transactions (kind=%)',
                NEW."original_line_id", v_tx."kind";
        END IF;

        SELECT "id", "transaction_id", "account_id", "side", "amount_piastres"
        INTO v_orig_line
        FROM public."money_line"
        WHERE "id" = NEW."original_line_id"
        FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_line references unknown original_line_id (%)', NEW."original_line_id";
        END IF;

        IF v_tx."kind" = 'REVERSAL'::"MoneyTransactionKind"
           AND v_orig_line."transaction_id" IS DISTINCT FROM v_tx."reversal_of_id" THEN
            RAISE EXCEPTION 'REVERSAL money_line original_line_id (%) must belong to reversal_of_id (%)',
                NEW."original_line_id", v_tx."reversal_of_id";
        END IF;

        IF v_tx."kind" = 'REFUND'::"MoneyTransactionKind"
           AND v_orig_line."transaction_id" IS DISTINCT FROM v_tx."refund_of_id" THEN
            RAISE EXCEPTION 'REFUND money_line original_line_id (%) must belong to refund_of_id (%)',
                NEW."original_line_id", v_tx."refund_of_id";
        END IF;

        IF v_orig_line."account_id" IS DISTINCT FROM NEW."account_id"
           OR v_orig_line."side" = NEW."side" THEN
            RAISE EXCEPTION 'money_line original_line_id (%) must have same account_id and opposite side',
                NEW."original_line_id";
        END IF;

        IF v_tx."kind" = 'REVERSAL'::"MoneyTransactionKind"
           AND v_orig_line."amount_piastres" IS DISTINCT FROM NEW."amount_piastres" THEN
            RAISE EXCEPTION 'REVERSAL money_line original_line_id (%) must have exact original amount_piastres (%)',
                NEW."original_line_id", v_orig_line."amount_piastres";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

-- 5B. Harden trg_money_transaction_matter_parity for standard operational transaction kinds
CREATE OR REPLACE FUNCTION public.trg_money_transaction_matter_parity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_refund_orig_kind "MoneyTransactionKind";
BEGIN
    IF NEW."matter_id" IS NOT NULL
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           WHERE ml."transaction_id" = NEW."id"
             AND ml."matter_id" IS NOT NULL
             AND ml."matter_id" IS DISTINCT FROM NEW."matter_id"
       ) THEN
        RAISE EXCEPTION 'money_transaction matter_id (%) does not match existing money_line matter_id',
            NEW."matter_id";
    END IF;

    IF NEW."kind" NOT IN ('REVERSAL'::"MoneyTransactionKind", 'REFUND'::"MoneyTransactionKind")
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           WHERE ml."transaction_id" = NEW."id"
             AND ml."original_line_id" IS NOT NULL
       ) THEN
        RAISE EXCEPTION 'money_transaction (%) of kind (%) cannot contain money_line with original_line_id',
            NEW."id", NEW."kind";
    END IF;

    IF NEW."kind" = 'FEE_CHARGE'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           JOIN public."money_account" ma ON ma."id" = ml."account_id"
           WHERE ml."transaction_id" = NEW."id"
             AND NOT (
                 (ma."type" = 'FEE_RECEIVABLE'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide")
                 OR (ma."type" = 'FEE_BASIS'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide")
             )
       ) THEN
        RAISE EXCEPTION 'FEE_CHARGE money_transaction (%) contains invalid account type or side', NEW."id";
    END IF;

    IF NEW."kind" = 'FEE_PAYMENT'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           JOIN public."money_account" ma ON ma."id" = ml."account_id"
           WHERE ml."transaction_id" = NEW."id"
             AND NOT (
                 (ma."type" = 'CASH_CLEARING'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide")
                 OR (ma."type" = 'FEE_RECEIVABLE'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide")
             )
       ) THEN
        RAISE EXCEPTION 'FEE_PAYMENT money_transaction (%) contains invalid account type or side', NEW."id";
    END IF;

    IF NEW."kind" = 'EXPENSE_REIMBURSEMENT'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           JOIN public."money_account" ma ON ma."id" = ml."account_id"
           WHERE ml."transaction_id" = NEW."id"
             AND NOT (
                 (ma."type" = 'CASH_CLEARING'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide")
                 OR (ma."type" = 'EXPENSE_RECEIVABLE'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide")
             )
       ) THEN
        RAISE EXCEPTION 'EXPENSE_REIMBURSEMENT money_transaction (%) contains invalid account type or side', NEW."id";
    END IF;

    IF NEW."kind" = 'ADVANCE_RECEIPT'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           JOIN public."money_account" ma ON ma."id" = ml."account_id"
           WHERE ml."transaction_id" = NEW."id"
             AND NOT (
                 (ma."type" = 'CASH_CLEARING'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide")
                 OR (ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide")
             )
       ) THEN
        RAISE EXCEPTION 'ADVANCE_RECEIPT money_transaction (%) contains invalid account type or side', NEW."id";
    END IF;

    IF NEW."kind" = 'ADVANCE_TO_FEE'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           JOIN public."money_account" ma ON ma."id" = ml."account_id"
           WHERE ml."transaction_id" = NEW."id"
             AND NOT (
                 (ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide")
                 OR (ma."type" = 'FEE_RECEIVABLE'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide")
             )
       ) THEN
        RAISE EXCEPTION 'ADVANCE_TO_FEE money_transaction (%) contains invalid account type or side', NEW."id";
    END IF;

    IF NEW."kind" = 'MIXED_RECEIPT'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           JOIN public."money_account" ma ON ma."id" = ml."account_id"
           WHERE ml."transaction_id" = NEW."id"
             AND NOT (
                 (ma."type" = 'CASH_CLEARING'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide")
                 OR (
                     ma."type" IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType", 'CLIENT_ADVANCE'::"MoneyAccountType")
                     AND ml."side" = 'CREDIT'::"MoneyLineSide"
                 )
             )
       ) THEN
        RAISE EXCEPTION 'MIXED_RECEIPT money_transaction (%) contains invalid account type or side', NEW."id";
    END IF;

    IF NEW."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind" THEN
        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = NEW."id"
              AND ma."type" = 'CASH_CLEARING'::"MoneyAccountType"
        ) THEN
            RAISE EXCEPTION 'FEE_ADJUSTMENT money_transaction (%) cannot contain CASH_CLEARING money_line',
                NEW."id";
        END IF;
        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = NEW."id"
              AND (
                  ma."type" NOT IN (
                      'FEE_BASIS'::"MoneyAccountType",
                      'FEE_RECEIVABLE'::"MoneyAccountType",
                      'CLIENT_ADVANCE'::"MoneyAccountType"
                  )
                  OR (ma."type" = 'FEE_BASIS'::"MoneyAccountType" AND ml."side" <> 'DEBIT'::"MoneyLineSide")
                  OR (ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND ml."side" <> 'CREDIT'::"MoneyLineSide")
              )
        ) THEN
            RAISE EXCEPTION 'FEE_ADJUSTMENT money_transaction (%) contains invalid account type or side',
                NEW."id";
        END IF;
    END IF;

    IF NEW."kind" = 'OPENING_BALANCE'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           JOIN public."money_account" ma ON ma."id" = ml."account_id"
           WHERE ml."transaction_id" = NEW."id"
             AND (
                 ma."type" NOT IN (
                     'OPENING_BRIDGE'::"MoneyAccountType",
                     'FEE_RECEIVABLE'::"MoneyAccountType",
                     'EXPENSE_RECEIVABLE'::"MoneyAccountType",
                     'CLIENT_ADVANCE'::"MoneyAccountType"
                 )
                 OR (ma."type" IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType") AND ml."side" <> 'DEBIT'::"MoneyLineSide")
                 OR (ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND ml."side" <> 'CREDIT'::"MoneyLineSide")
             )
       ) THEN
        RAISE EXCEPTION 'OPENING_BALANCE money_transaction (%) contains invalid account type or side',
            NEW."id";
    END IF;

    IF NEW."kind" = 'REVERSAL'::"MoneyTransactionKind" THEN
        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = NEW."id"
              AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
              AND ml."side" = 'DEBIT'::"MoneyLineSide"
              AND ml."original_line_id" IS NULL
        ) THEN
            RAISE EXCEPTION 'REVERSAL money_transaction (%) CLIENT_ADVANCE DEBIT money_line must specify original_line_id',
                NEW."id";
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_line" orig ON orig."id" = ml."original_line_id"
            WHERE ml."transaction_id" = NEW."id"
              AND ml."original_line_id" IS NOT NULL
              AND (
                  orig."transaction_id" IS DISTINCT FROM NEW."reversal_of_id"
                  OR orig."account_id" IS DISTINCT FROM ml."account_id"
                  OR orig."side" = ml."side"
                  OR orig."amount_piastres" IS DISTINCT FROM ml."amount_piastres"
              )
        ) THEN
            RAISE EXCEPTION 'REVERSAL money_transaction (%) contains money_line original_line_id mismatch',
                NEW."id";
        END IF;
    END IF;

    IF NEW."kind" = 'REFUND'::"MoneyTransactionKind" THEN
        SELECT "kind" INTO v_refund_orig_kind
        FROM public."money_transaction"
        WHERE "id" = NEW."refund_of_id";

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = NEW."id"
              AND (
                  (ma."type" = 'CASH_CLEARING'::"MoneyAccountType" AND (ml."side" <> 'CREDIT'::"MoneyLineSide" OR ml."original_line_id" IS NOT NULL))
                  OR (
                      ma."type" <> 'CASH_CLEARING'::"MoneyAccountType"
                      AND (
                          ma."type" NOT IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType", 'CLIENT_ADVANCE'::"MoneyAccountType")
                          OR ml."side" <> 'DEBIT'::"MoneyLineSide"
                          OR ml."original_line_id" IS NULL
                          OR (v_refund_orig_kind IN ('OPENING_BALANCE'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind") AND ma."type" <> 'CLIENT_ADVANCE'::"MoneyAccountType")
                      )
                  )
              )
        ) THEN
            RAISE EXCEPTION 'REFUND money_transaction (%) contains invalid line account, side, or original_line_id',
                NEW."id";
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_line" orig ON orig."id" = ml."original_line_id"
            WHERE ml."transaction_id" = NEW."id"
              AND ml."original_line_id" IS NOT NULL
              AND (
                  orig."transaction_id" IS DISTINCT FROM NEW."refund_of_id"
                  OR orig."account_id" IS DISTINCT FROM ml."account_id"
                  OR orig."side" = ml."side"
              )
        ) THEN
            RAISE EXCEPTION 'REFUND money_transaction (%) contains money_line original_line_id mismatch',
                NEW."id";
        END IF;
    END IF;

    RETURN NULL;
END;
$$;
