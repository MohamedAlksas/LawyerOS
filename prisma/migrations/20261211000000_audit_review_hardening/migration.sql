-- Audit & Code Review Hardening Migration:
-- 1. trg_fee_agreement_integrity: re-check agreement_document_id matter parity whenever matter_id changes on UPDATE.
-- 2. trg_money_line_integrity & trg_money_transaction_matter_parity: enforce account_type/side invariants for
--    FEE_CHARGE, FEE_PAYMENT, REIMBURSABLE_EXPENSE, and ADVANCE_SPEND.
-- 3. trg_assert_posted_transaction_balanced: require non-zero APPLY allocations on FEE_REDUCTION and
--    APPLY allocation completeness on FEE_PAYMENT, EXPENSE_REIMBURSEMENT, ADVANCE_TO_FEE, and MIXED_RECEIPT.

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
       AND (
           TG_OP = 'INSERT'
           OR NEW."agreement_document_id" IS DISTINCT FROM OLD."agreement_document_id"
           OR NEW."matter_id" IS DISTINCT FROM OLD."matter_id"
       ) THEN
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

    IF v_tx."kind" = 'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind" THEN
        IF NOT (
            (v_acct."type" IN ('EXPENSE_RECEIVABLE'::"MoneyAccountType", 'CLIENT_ADVANCE'::"MoneyAccountType") AND NEW."side" = 'DEBIT'::"MoneyLineSide")
            OR (v_acct."type" = 'CASH_CLEARING'::"MoneyAccountType" AND NEW."side" = 'CREDIT'::"MoneyLineSide")
        ) THEN
            RAISE EXCEPTION 'REIMBURSABLE_EXPENSE money_line has invalid account type (%) or side (%)', v_acct."type", NEW."side";
        END IF;
    END IF;

    IF v_tx."kind" = 'ADVANCE_SPEND'::"MoneyTransactionKind" THEN
        IF NOT (
            (v_acct."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND NEW."side" = 'DEBIT'::"MoneyLineSide")
            OR (v_acct."type" = 'CASH_CLEARING'::"MoneyAccountType" AND NEW."side" = 'CREDIT'::"MoneyLineSide")
        ) THEN
            RAISE EXCEPTION 'ADVANCE_SPEND money_line has invalid account type (%) or side (%)', v_acct."type", NEW."side";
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
    END IF;

    IF v_tx."kind" NOT IN ('REVERSAL'::"MoneyTransactionKind", 'REFUND'::"MoneyTransactionKind") THEN
        IF NEW."original_line_id" IS NOT NULL THEN
            RAISE EXCEPTION 'money_line original_line_id is only allowed on REVERSAL or REFUND transactions';
        END IF;
    ELSIF v_tx."kind" = 'REVERSAL'::"MoneyTransactionKind" THEN
        IF v_acct."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
           AND NEW."side" = 'DEBIT'::"MoneyLineSide"
           AND NEW."original_line_id" IS NULL THEN
            RAISE EXCEPTION 'REVERSAL CLIENT_ADVANCE DEBIT money_line must specify original_line_id';
        END IF;

        IF NEW."original_line_id" IS NOT NULL THEN
            SELECT "transaction_id", "account_id", "side", "amount_piastres"
            INTO v_orig_line
            FROM public."money_line"
            WHERE "id" = NEW."original_line_id";

            IF NOT FOUND THEN
                RAISE EXCEPTION 'REVERSAL money_line references unknown original_line_id (%)', NEW."original_line_id";
            END IF;

            IF v_orig_line."transaction_id" IS DISTINCT FROM v_tx."reversal_of_id"
               OR v_orig_line."account_id" IS DISTINCT FROM NEW."account_id"
               OR v_orig_line."side" = NEW."side"
               OR v_orig_line."amount_piastres" IS DISTINCT FROM NEW."amount_piastres" THEN
                RAISE EXCEPTION 'REVERSAL money_line original_line_id (%) does not mirror reversed transaction (%)',
                    NEW."original_line_id", v_tx."reversal_of_id";
            END IF;
        END IF;
    ELSIF v_tx."kind" = 'REFUND'::"MoneyTransactionKind" THEN
        SELECT "kind" INTO v_refund_orig_kind
        FROM public."money_transaction"
        WHERE "id" = v_tx."refund_of_id";

        IF v_acct."type" = 'CASH_CLEARING'::"MoneyAccountType" THEN
            IF NEW."side" <> 'CREDIT'::"MoneyLineSide" OR NEW."original_line_id" IS NOT NULL THEN
                RAISE EXCEPTION 'REFUND CASH_CLEARING money_line must be CREDIT without original_line_id';
            END IF;
        ELSE
            IF v_acct."type" NOT IN (
                'FEE_RECEIVABLE'::"MoneyAccountType",
                'EXPENSE_RECEIVABLE'::"MoneyAccountType",
                'CLIENT_ADVANCE'::"MoneyAccountType"
            )
               OR NEW."side" <> 'DEBIT'::"MoneyLineSide"
               OR NEW."original_line_id" IS NULL THEN
                RAISE EXCEPTION 'REFUND non-cash money_line must be DEBIT against FEE_RECEIVABLE, EXPENSE_RECEIVABLE, or CLIENT_ADVANCE with original_line_id';
            END IF;

            IF v_refund_orig_kind IN ('OPENING_BALANCE'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
               AND v_acct."type" <> 'CLIENT_ADVANCE'::"MoneyAccountType" THEN
                RAISE EXCEPTION 'REFUND of % transaction (%) can only target CLIENT_ADVANCE',
                    v_refund_orig_kind, v_tx."refund_of_id";
            END IF;

            SELECT "transaction_id", "account_id", "side", "amount_piastres"
            INTO v_orig_line
            FROM public."money_line"
            WHERE "id" = NEW."original_line_id";

            IF NOT FOUND THEN
                RAISE EXCEPTION 'REFUND money_line references unknown original_line_id (%)', NEW."original_line_id";
            END IF;

            IF v_orig_line."transaction_id" IS DISTINCT FROM v_tx."refund_of_id"
               OR v_orig_line."account_id" IS DISTINCT FROM NEW."account_id"
               OR v_orig_line."side" = NEW."side" THEN
                RAISE EXCEPTION 'REFUND money_line original_line_id (%) does not belong to refunded transaction (%)',
                    NEW."original_line_id", v_tx."refund_of_id";
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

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

    IF NEW."kind" = 'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           JOIN public."money_account" ma ON ma."id" = ml."account_id"
           WHERE ml."transaction_id" = NEW."id"
             AND NOT (
                 (ma."type" IN ('EXPENSE_RECEIVABLE'::"MoneyAccountType", 'CLIENT_ADVANCE'::"MoneyAccountType") AND ml."side" = 'DEBIT'::"MoneyLineSide")
                 OR (ma."type" = 'CASH_CLEARING'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide")
             )
       ) THEN
        RAISE EXCEPTION 'REIMBURSABLE_EXPENSE money_transaction (%) contains invalid account type or side', NEW."id";
    END IF;

    IF NEW."kind" = 'ADVANCE_SPEND'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           JOIN public."money_account" ma ON ma."id" = ml."account_id"
           WHERE ml."transaction_id" = NEW."id"
             AND NOT (
                 (ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide")
                 OR (ma."type" = 'CASH_CLEARING'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide")
             )
       ) THEN
        RAISE EXCEPTION 'ADVANCE_SPEND money_transaction (%) contains invalid account type or side', NEW."id";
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

CREATE OR REPLACE FUNCTION public.trg_assert_posted_transaction_balanced(p_tx_id TEXT)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_status "MoneyTransactionStatus";
    v_total BIGINT;
    v_kind "MoneyTransactionKind";
    v_reversal_of_id TEXT;
    v_refund_of_id TEXT;
    v_count INTEGER;
    v_debit BIGINT;
    v_credit BIGINT;
    v_non_bridge_count INTEGER;
    v_non_bridge_debit BIGINT;
    v_non_bridge_credit BIGINT;
    v_bridge_debit BIGINT;
    v_bridge_credit BIGINT;
    v_adj_release_sum BIGINT;
    v_adj_apply_sum BIGINT;
    v_settle_credit RECORD;
    v_settle_applied_sum BIGINT;
    v_orig RECORD;
    v_orig_tx_kind "MoneyTransactionKind";
    v_refunded_line_sum BIGINT;
    v_allocated_line_sum BIGINT;
    v_reclassified_line_sum BIGINT;
    v_line_net BIGINT;
    v_alloc_line RECORD;
    v_line_amount BIGINT;
    v_line_parent_tx_id TEXT;
    v_line_refunded BIGINT;
    v_line_reclassified BIGINT;
    v_cash_credit_count INTEGER;
    v_non_cash_debit_count INTEGER;
    v_this_tx_line_debit BIGINT;
    v_this_tx_release_sum BIGINT;
    v_adv_debit RECORD;
    v_adv_applied_sum BIGINT;
BEGIN
    SELECT "status", "total_amount_piastres", "kind", "reversal_of_id", "refund_of_id"
    INTO v_status, v_total, v_kind, v_reversal_of_id, v_refund_of_id
    FROM public."money_transaction"
    WHERE "id" = p_tx_id
    FOR SHARE;

    IF NOT FOUND OR v_status <> 'POSTED' THEN
        RETURN;
    END IF;

    SELECT
        COUNT(*)::INTEGER,
        COALESCE(SUM(CASE WHEN "side" = 'DEBIT' THEN "amount_piastres" ELSE 0 END), 0)::BIGINT,
        COALESCE(SUM(CASE WHEN "side" = 'CREDIT' THEN "amount_piastres" ELSE 0 END), 0)::BIGINT
    INTO v_count, v_debit, v_credit
    FROM public."money_line"
    WHERE "transaction_id" = p_tx_id;

    IF v_count < 2 OR v_debit <= 0 OR v_credit <= 0 OR v_debit <> v_credit OR v_debit <> v_total THEN
        RAISE EXCEPTION 'Posted money_transaction "%" is unbalanced or incomplete (lines=%, debits=%, credits=%, total=%)',
            p_tx_id, v_count, v_debit, v_credit, v_total;
    END IF;

    IF v_kind = 'OPENING_BALANCE'::"MoneyTransactionKind" THEN
        SELECT
            COUNT(*) FILTER (WHERE ma."type" <> 'OPENING_BRIDGE'::"MoneyAccountType")::INTEGER,
            COALESCE(SUM(CASE WHEN ma."type" <> 'OPENING_BRIDGE'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)::BIGINT,
            COALESCE(SUM(CASE WHEN ma."type" <> 'OPENING_BRIDGE'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)::BIGINT,
            COALESCE(SUM(CASE WHEN ma."type" = 'OPENING_BRIDGE'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)::BIGINT,
            COALESCE(SUM(CASE WHEN ma."type" = 'OPENING_BRIDGE'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)::BIGINT
        INTO v_non_bridge_count, v_non_bridge_debit, v_non_bridge_credit, v_bridge_debit, v_bridge_credit
        FROM public."money_line" ml
        JOIN public."money_account" ma ON ma."id" = ml."account_id"
        WHERE ml."transaction_id" = p_tx_id;

        IF v_non_bridge_count < 1
           OR v_non_bridge_debit <> v_bridge_credit
           OR v_non_bridge_credit <> v_bridge_debit THEN
            RAISE EXCEPTION 'Posted OPENING_BALANCE money_transaction "%" must balance client positions against OPENING_BRIDGE (non_bridge_lines=%, nb_debit=%, bridge_credit=%, nb_credit=%, bridge_debit=%)',
                p_tx_id, v_non_bridge_count, v_non_bridge_debit, v_bridge_credit, v_non_bridge_credit, v_bridge_debit;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" <> 'OPENING_BRIDGE'::"MoneyAccountType"
            GROUP BY ml."matter_id", ml."client_matter_party_id", ma."type"
            HAVING COUNT(*) > 1
        ) THEN
            RAISE EXCEPTION 'Posted OPENING_BALANCE money_transaction "%" cannot contain duplicate (matter_id, client_matter_party_id, account_type) lines',
                p_tx_id;
        END IF;

        PERFORM 1
        FROM public."money_account" ma
        WHERE ma."id" IN (
            SELECT DISTINCT ml."account_id"
            FROM public."money_line" ml
            WHERE ml."transaction_id" = p_tx_id
        )
          AND ma."type" <> 'OPENING_BRIDGE'::"MoneyAccountType"
        ORDER BY ma."id" ASC
        FOR NO KEY UPDATE;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml_new
            JOIN public."money_account" ma_new ON ma_new."id" = ml_new."account_id"
            JOIN public."money_line" ml_old ON ml_old."matter_id" = ml_new."matter_id"
                                           AND ml_old."client_matter_party_id" = ml_new."client_matter_party_id"
                                           AND ml_old."transaction_id" <> p_tx_id
            JOIN public."money_account" ma_old ON ma_old."id" = ml_old."account_id"
                                              AND ma_old."type" = ma_new."type"
            JOIN public."money_transaction" mt_old ON mt_old."id" = ml_old."transaction_id"
            WHERE ml_new."transaction_id" = p_tx_id
              AND ma_new."type" IN (
                  'FEE_RECEIVABLE'::"MoneyAccountType",
                  'EXPENSE_RECEIVABLE'::"MoneyAccountType",
                  'CLIENT_ADVANCE'::"MoneyAccountType"
              )
              AND mt_old."kind" = 'OPENING_BALANCE'::"MoneyTransactionKind"
              AND mt_old."status" = 'POSTED'::"MoneyTransactionStatus"
              AND NOT EXISTS (
                  SELECT 1
                  FROM public."money_transaction" rev
                  WHERE rev."reversal_of_id" = mt_old."id"
                    AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                    AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              )
        ) THEN
            RAISE EXCEPTION 'Duplicate active OPENING_BALANCE posting for same (matter_id, client_matter_party_id, account_type) on transaction "%"',
                p_tx_id;
        END IF;
    END IF;

    IF v_kind = 'FEE_ADJUSTMENT'::"MoneyTransactionKind" THEN
        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" = 'CASH_CLEARING'::"MoneyAccountType"
        ) THEN
            RAISE EXCEPTION 'Posted FEE_ADJUSTMENT money_transaction "%" cannot target CASH_CLEARING', p_tx_id;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND (
                  ma."type" NOT IN (
                      'FEE_BASIS'::"MoneyAccountType",
                      'FEE_RECEIVABLE'::"MoneyAccountType",
                      'CLIENT_ADVANCE'::"MoneyAccountType"
                  )
                  OR (ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND ml."side" <> 'CREDIT'::"MoneyLineSide")
              )
        ) THEN
            RAISE EXCEPTION 'Posted FEE_ADJUSTMENT money_transaction "%" contains invalid account type or side', p_tx_id;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
              AND ml."side" = 'CREDIT'::"MoneyLineSide"
        ) THEN
            IF EXISTS (
                SELECT 1
                FROM public."money_line" ml
                JOIN public."money_account" ma ON ma."id" = ml."account_id"
                WHERE ml."transaction_id" = p_tx_id
                  AND NOT (
                      (ma."type" = 'FEE_RECEIVABLE'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide")
                      OR (ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide")
                  )
            ) THEN
                RAISE EXCEPTION 'Posted RECLASSIFY_FEE_TO_ADVANCE money_transaction "%" must contain only FEE_RECEIVABLE DEBIT and CLIENT_ADVANCE CREDIT lines', p_tx_id;
            END IF;

            SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
            INTO v_adj_release_sum
            FROM public."money_allocation" ma
            WHERE ma."adjustment_transaction_id" = p_tx_id
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction";

            IF v_adj_release_sum <> v_total THEN
                RAISE EXCEPTION 'Posted RECLASSIFY_FEE_TO_ADVANCE money_transaction "%" must release allocations equal to total_amount_piastres (released=%, total=%)',
                    p_tx_id, v_adj_release_sum, v_total;
            END IF;
        ELSE
            IF EXISTS (
                SELECT 1
                FROM public."money_line" ml
                JOIN public."money_account" ma ON ma."id" = ml."account_id"
                WHERE ml."transaction_id" = p_tx_id
                  AND NOT (
                      (ma."type" = 'FEE_BASIS'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide")
                      OR (ma."type" = 'FEE_RECEIVABLE'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide")
                  )
            ) THEN
                RAISE EXCEPTION 'Posted FEE_REDUCTION money_transaction "%" must contain only FEE_BASIS DEBIT and FEE_RECEIVABLE CREDIT lines', p_tx_id;
            END IF;

            SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
            INTO v_adj_apply_sum
            FROM public."money_allocation" ma
            JOIN public."money_line" ml ON ml."id" = ma."settlement_line_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."action" = 'APPLY'::"MoneyAllocationAction";

            IF v_adj_apply_sum <> v_total THEN
                RAISE EXCEPTION 'Posted FEE_REDUCTION money_transaction "%" must apply allocations equal to total_amount_piastres (applied=%, total=%)',
                    p_tx_id, v_adj_apply_sum, v_total;
            END IF;
        END IF;
    END IF;

    IF v_kind IN (
        'FEE_PAYMENT'::"MoneyTransactionKind",
        'EXPENSE_REIMBURSEMENT'::"MoneyTransactionKind",
        'ADVANCE_TO_FEE'::"MoneyTransactionKind",
        'MIXED_RECEIPT'::"MoneyTransactionKind"
    ) THEN
        FOR v_settle_credit IN
            SELECT ml."id", ml."amount_piastres", ma."type" AS account_type
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType")
              AND ml."side" = 'CREDIT'::"MoneyLineSide"
            ORDER BY ml."id" ASC
        LOOP
            SELECT COALESCE(SUM(alloc."amount_piastres"), 0)::BIGINT
            INTO v_settle_applied_sum
            FROM public."money_allocation" alloc
            WHERE alloc."settlement_line_id" = v_settle_credit."id"
              AND alloc."action" = 'APPLY'::"MoneyAllocationAction";

            IF v_settle_applied_sum <> v_settle_credit."amount_piastres" THEN
                RAISE EXCEPTION 'Posted % money_transaction "%" % CREDIT line "%" must be fully matched by APPLY money_allocation rows (applied=%, line_amount=%)',
                    v_kind, p_tx_id, v_settle_credit."account_type", v_settle_credit."id", v_settle_applied_sum, v_settle_credit."amount_piastres";
            END IF;
        END LOOP;
    END IF;

    IF v_kind IN (
        'ADVANCE_SPEND'::"MoneyTransactionKind",
        'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind",
        'ADVANCE_TO_FEE'::"MoneyTransactionKind"
    ) THEN
        FOR v_adv_debit IN
            SELECT ml."id", ml."amount_piastres"
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
              AND ml."side" = 'DEBIT'::"MoneyLineSide"
            ORDER BY ml."id" ASC
        LOOP
            SELECT COALESCE(SUM(aa."amount_piastres"), 0)::BIGINT
            INTO v_adv_applied_sum
            FROM public."advance_application" aa
            WHERE aa."advance_debit_line_id" = v_adv_debit."id"
              AND aa."reversal_of_id" IS NULL;

            IF v_adv_applied_sum <> v_adv_debit."amount_piastres" THEN
                RAISE EXCEPTION 'Posted % money_transaction "%" CLIENT_ADVANCE DEBIT line "%" must be fully matched by advance_application rows (applied=%, line_amount=%)',
                    v_kind, p_tx_id, v_adv_debit."id", v_adv_applied_sum, v_adv_debit."amount_piastres";
            END IF;
        END LOOP;
    END IF;

    IF v_kind = 'REVERSAL'::"MoneyTransactionKind" THEN
        IF v_reversal_of_id IS NULL THEN
            RAISE EXCEPTION 'Posted REVERSAL money_transaction "%" must specify reversal_of_id', p_tx_id;
        END IF;

        IF EXISTS (
            WITH rev_totals AS (
                SELECT "account_id", "side", SUM("amount_piastres")::BIGINT AS total
                FROM public."money_line"
                WHERE "transaction_id" = p_tx_id
                GROUP BY "account_id", "side"
            ),
            orig_flipped AS (
                SELECT
                    "account_id",
                    CASE
                        WHEN "side" = 'DEBIT'::"MoneyLineSide" THEN 'CREDIT'::"MoneyLineSide"
                        ELSE 'DEBIT'::"MoneyLineSide"
                    END AS side,
                    SUM("amount_piastres")::BIGINT AS total
                FROM public."money_line"
                WHERE "transaction_id" = v_reversal_of_id
                GROUP BY "account_id", "side"
            )
            SELECT 1
            FROM rev_totals r
            FULL OUTER JOIN orig_flipped o
              ON r."account_id" = o."account_id"
             AND r."side" = o."side"
            WHERE r."total" IS DISTINCT FROM o."total"
        ) THEN
            RAISE EXCEPTION 'Posted REVERSAL money_transaction "%" lines must exactly mirror opposite side per-account sums of original transaction "%"',
                p_tx_id, v_reversal_of_id;
        END IF;

        FOR v_orig IN
            SELECT ml."id", ml."side", ma."type" AS account_type
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = v_reversal_of_id
              AND ma."type" IN (
                  'FEE_RECEIVABLE'::"MoneyAccountType",
                  'EXPENSE_RECEIVABLE'::"MoneyAccountType",
                  'CLIENT_ADVANCE'::"MoneyAccountType"
              )
            ORDER BY ml."id" ASC
            FOR NO KEY UPDATE OF ml
        LOOP
            IF v_orig."account_type" IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType") THEN
                SELECT COALESCE(SUM(
                    CASE WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres" ELSE -ma."amount_piastres" END
                ), 0)::BIGINT
                INTO v_line_net
                FROM public."money_allocation" ma
                LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
                WHERE ((v_orig."side" = 'DEBIT'::"MoneyLineSide" AND ma."receivable_line_id" = v_orig."id")
                   OR (v_orig."side" = 'CREDIT'::"MoneyLineSide" AND ma."settlement_line_id" = v_orig."id"))
                  AND NOT (
                      ma."action" = 'RELEASE'::"MoneyAllocationAction"
                      AND adj."kind" IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
                      AND EXISTS (
                          SELECT 1
                          FROM public."money_transaction" rev
                          WHERE rev."reversal_of_id" = adj."id"
                            AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                            AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                      )
                  );

                IF v_line_net <> 0 THEN
                    RAISE EXCEPTION 'Posted REVERSAL money_transaction "%" requires releasing all money_allocation rows on original line "%" (net=%)',
                        p_tx_id, v_orig."id", v_line_net;
                END IF;
            ELSIF v_orig."account_type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND v_orig."side" = 'DEBIT'::"MoneyLineSide" THEN
                SELECT COALESCE(SUM(
                    CASE WHEN "reversal_of_id" IS NULL THEN "amount_piastres" ELSE -"amount_piastres" END
                ), 0)::BIGINT
                INTO v_line_net
                FROM public."advance_application"
                WHERE "advance_debit_line_id" = v_orig."id";

                IF v_line_net <> 0 THEN
                    RAISE EXCEPTION 'Posted REVERSAL money_transaction "%" requires reversing all advance_application rows on original debit line "%" (net=%)',
                        p_tx_id, v_orig."id", v_line_net;
                END IF;
            ELSIF v_orig."account_type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND v_orig."side" = 'CREDIT'::"MoneyLineSide" THEN
                SELECT COALESCE(SUM(
                    CASE WHEN "reversal_of_id" IS NULL THEN "amount_piastres" ELSE -"amount_piastres" END
                ), 0)::BIGINT
                INTO v_line_net
                FROM public."advance_application"
                WHERE "advance_source_credit_line_id" = v_orig."id";

                IF v_line_net <> 0 THEN
                    RAISE EXCEPTION 'Posted REVERSAL money_transaction "%" cannot reverse consumed advance credit line "%" (active_spent=%)',
                        p_tx_id, v_orig."id", v_line_net;
                END IF;
            END IF;
        END LOOP;

        SELECT "kind" INTO v_orig_tx_kind
        FROM public."money_transaction"
        WHERE "id" = v_reversal_of_id;

        IF v_orig_tx_kind IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind") THEN
            PERFORM 1
            FROM public."money_transaction" mt
            WHERE mt."id" IN (
                SELECT DISTINCT ml."transaction_id"
                FROM public."money_allocation" ma
                JOIN public."money_line" ml
                  ON ml."id" = ma."receivable_line_id" OR ml."id" = ma."settlement_line_id"
                WHERE ma."adjustment_transaction_id" = v_reversal_of_id
                  AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
            )
            ORDER BY mt."id" ASC
            FOR SHARE;

            FOR v_alloc_line IN
                SELECT DISTINCT "line_id", "is_receivable"
                FROM (
                    SELECT "receivable_line_id" AS "line_id", true AS "is_receivable"
                    FROM public."money_allocation"
                    WHERE "adjustment_transaction_id" = v_reversal_of_id
                      AND "action" = 'RELEASE'::"MoneyAllocationAction"
                    UNION ALL
                    SELECT "settlement_line_id" AS "line_id", false AS "is_receivable"
                    FROM public."money_allocation"
                    WHERE "adjustment_transaction_id" = v_reversal_of_id
                      AND "action" = 'RELEASE'::"MoneyAllocationAction"
                ) t
                ORDER BY "line_id" ASC, "is_receivable" DESC
            LOOP
                SELECT "amount_piastres", "transaction_id"
                INTO v_line_amount, v_line_parent_tx_id
                FROM public."money_line"
                WHERE "id" = v_alloc_line."line_id"
                FOR NO KEY UPDATE;

                IF EXISTS (
                    SELECT 1
                    FROM public."money_transaction" rev
                    WHERE rev."reversal_of_id" = v_line_parent_tx_id
                      AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                      AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                ) THEN
                    RAISE EXCEPTION 'Reversal of % (%) cannot restore allocation onto already-reversed transaction (%)',
                        v_orig_tx_kind, v_reversal_of_id, v_line_parent_tx_id;
                END IF;

                IF v_alloc_line."is_receivable" THEN
                    SELECT COALESCE(SUM(
                        CASE WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres" ELSE -ma."amount_piastres" END
                    ), 0)::BIGINT
                    INTO v_line_net
                    FROM public."money_allocation" ma
                    LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
                    WHERE ma."receivable_line_id" = v_alloc_line."line_id"
                      AND NOT (
                          ma."action" = 'RELEASE'::"MoneyAllocationAction"
                          AND adj."kind" IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
                          AND EXISTS (
                              SELECT 1
                              FROM public."money_transaction" rev
                              WHERE rev."reversal_of_id" = adj."id"
                                AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                                AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                          )
                      );

                    IF v_line_net < 0 OR v_line_net > v_line_amount THEN
                        RAISE EXCEPTION 'Reversal of % (%) restores allocations exceeding receivable_line_id (%) bounds (% > %)',
                            v_orig_tx_kind, v_reversal_of_id, v_alloc_line."line_id", v_line_net, v_line_amount;
                    END IF;
                ELSE
                    SELECT COALESCE(SUM(
                        CASE WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres" ELSE -ma."amount_piastres" END
                    ), 0)::BIGINT
                    INTO v_line_net
                    FROM public."money_allocation" ma
                    LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
                    WHERE ma."settlement_line_id" = v_alloc_line."line_id"
                      AND NOT (
                          ma."action" = 'RELEASE'::"MoneyAllocationAction"
                          AND adj."kind" IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
                          AND EXISTS (
                              SELECT 1
                              FROM public."money_transaction" rev
                              WHERE rev."reversal_of_id" = adj."id"
                                AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                                AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                          )
                      );

                    SELECT COALESCE(SUM(ml."amount_piastres"), 0)::BIGINT
                    INTO v_line_refunded
                    FROM public."money_line" ml
                    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
                    WHERE ml."original_line_id" = v_alloc_line."line_id"
                      AND ml."side" = 'DEBIT'::"MoneyLineSide"
                      AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
                      AND mt."kind" = 'REFUND'::"MoneyTransactionKind"
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public."money_transaction" rev
                          WHERE rev."reversal_of_id" = mt."id"
                            AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                            AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                      );

                    SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
                    INTO v_line_reclassified
                    FROM public."money_allocation" ma
                    JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
                    WHERE ma."settlement_line_id" = v_alloc_line."line_id"
                      AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
                      AND adj."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind"
                      AND adj."status" = 'POSTED'::"MoneyTransactionStatus"
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public."money_transaction" rev
                          WHERE rev."reversal_of_id" = adj."id"
                            AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                            AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                      );

                    IF v_line_net < 0 OR (v_line_net + v_line_refunded + v_line_reclassified) > v_line_amount THEN
                        RAISE EXCEPTION 'Reversal of % (%) restores allocations exceeding settlement_line_id (%) bounds (% + % + % > %)',
                            v_orig_tx_kind, v_reversal_of_id, v_alloc_line."line_id", v_line_net, v_line_refunded, v_line_reclassified, v_line_amount;
                    END IF;
                END IF;
            END LOOP;
        END IF;
    END IF;

    IF v_kind = 'REFUND'::"MoneyTransactionKind" THEN
        IF v_refund_of_id IS NULL THEN
            RAISE EXCEPTION 'Posted REFUND money_transaction "%" must specify refund_of_id', p_tx_id;
        END IF;

        SELECT
            COUNT(*) FILTER (WHERE ma."type" = 'CASH_CLEARING'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide" AND ml."original_line_id" IS NULL)::INTEGER,
            COUNT(*) FILTER (WHERE ma."type" IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType", 'CLIENT_ADVANCE'::"MoneyAccountType") AND ml."side" = 'DEBIT'::"MoneyLineSide" AND ml."original_line_id" IS NOT NULL)::INTEGER
        INTO v_cash_credit_count, v_non_cash_debit_count
        FROM public."money_line" ml
        JOIN public."money_account" ma ON ma."id" = ml."account_id"
        WHERE ml."transaction_id" = p_tx_id;

        IF v_cash_credit_count < 1 OR v_non_cash_debit_count < 1 THEN
            RAISE EXCEPTION 'Posted REFUND money_transaction "%" must include at least one CASH_CLEARING CREDIT and one non-cash DEBIT line', p_tx_id;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND (
                  (ma."type" = 'CASH_CLEARING'::"MoneyAccountType" AND (ml."side" <> 'CREDIT'::"MoneyLineSide" OR ml."original_line_id" IS NOT NULL))
                  OR (ma."type" <> 'CASH_CLEARING'::"MoneyAccountType" AND (
                      ma."type" NOT IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType", 'CLIENT_ADVANCE'::"MoneyAccountType")
                      OR ml."side" <> 'DEBIT'::"MoneyLineSide"
                      OR ml."original_line_id" IS NULL
                  ))
              )
        ) THEN
            RAISE EXCEPTION 'Posted REFUND money_transaction "%" contains invalid line account, side, or original_line_id', p_tx_id;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_allocation" ma
            WHERE ma."adjustment_transaction_id" = p_tx_id
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
              AND NOT EXISTS (
                  SELECT 1
                  FROM public."money_line" ml
                  WHERE ml."transaction_id" = p_tx_id
                    AND ml."side" = 'DEBIT'::"MoneyLineSide"
                    AND ml."original_line_id" = ma."settlement_line_id"
              )
        ) THEN
            RAISE EXCEPTION 'Posted REFUND "%" contains RELEASE allocation targeting a line not refunded by this transaction', p_tx_id;
        END IF;

        FOR v_orig IN
            SELECT DISTINCT ml."original_line_id"
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ml."original_line_id" IS NOT NULL
              AND ma."type" IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType")
            ORDER BY ml."original_line_id" ASC
        LOOP
            SELECT "amount_piastres"
            INTO v_line_net
            FROM public."money_line"
            WHERE "id" = v_orig."original_line_id"
            FOR NO KEY UPDATE;

            SELECT COALESCE(SUM(ml."amount_piastres"), 0)::BIGINT
            INTO v_this_tx_line_debit
            FROM public."money_line" ml
            WHERE ml."transaction_id" = p_tx_id
              AND ml."side" = 'DEBIT'::"MoneyLineSide"
              AND ml."original_line_id" = v_orig."original_line_id";

            SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
            INTO v_this_tx_release_sum
            FROM public."money_allocation" ma
            WHERE ma."adjustment_transaction_id" = p_tx_id
              AND ma."settlement_line_id" = v_orig."original_line_id"
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction";

            IF v_this_tx_release_sum > v_this_tx_line_debit THEN
                RAISE EXCEPTION 'Posted REFUND "%" releases (%) exceeding its own DEBIT amount (%) on original line "%"',
                    p_tx_id, v_this_tx_release_sum, v_this_tx_line_debit, v_orig."original_line_id";
            END IF;

            SELECT COALESCE(SUM(ml."amount_piastres"), 0)::BIGINT
            INTO v_refunded_line_sum
            FROM public."money_line" ml
            JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
            WHERE ml."original_line_id" = v_orig."original_line_id"
              AND ml."side" = 'DEBIT'::"MoneyLineSide"
              AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
              AND mt."kind" = 'REFUND'::"MoneyTransactionKind"
              AND NOT EXISTS (
                  SELECT 1
                  FROM public."money_transaction" rev
                  WHERE rev."reversal_of_id" = mt."id"
                    AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                    AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              );

            SELECT COALESCE(SUM(
                CASE WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres" ELSE -ma."amount_piastres" END
            ), 0)::BIGINT
            INTO v_allocated_line_sum
            FROM public."money_allocation" ma
            LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
            WHERE ma."settlement_line_id" = v_orig."original_line_id"
              AND NOT (
                  ma."action" = 'RELEASE'::"MoneyAllocationAction"
                  AND adj."kind" IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
                  AND EXISTS (
                      SELECT 1
                      FROM public."money_transaction" rev
                      WHERE rev."reversal_of_id" = adj."id"
                        AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                        AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                  )
              );

            SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
            INTO v_reclassified_line_sum
            FROM public."money_allocation" ma
            JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
            WHERE ma."settlement_line_id" = v_orig."original_line_id"
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
              AND adj."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind"
              AND adj."status" = 'POSTED'::"MoneyTransactionStatus"
              AND NOT EXISTS (
                  SELECT 1
                  FROM public."money_transaction" rev
                  WHERE rev."reversal_of_id" = adj."id"
                    AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                    AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              );

            IF v_refunded_line_sum + v_allocated_line_sum + v_reclassified_line_sum > v_line_net THEN
                RAISE EXCEPTION 'Posted REFUND "%" exceeds remaining unallocated balance on original line "%" (refunded=%, allocated=%, reclassified=%, line_amount=%)',
                    p_tx_id, v_orig."original_line_id", v_refunded_line_sum, v_allocated_line_sum, v_reclassified_line_sum, v_line_net;
            END IF;
        END LOOP;
    END IF;
END;
$$;

-- 4. #46: Add index on import_source_link.import_row_id
CREATE INDEX IF NOT EXISTS "import_source_link_import_row_id_idx"
    ON public."import_source_link"("import_row_id");

-- 5. #48: Extend trg_matter_party_finance_immutable to guard DELETE (finance immutability + matter_authorization) and fix UPDATE return
CREATE OR REPLACE FUNCTION public.trg_matter_party_finance_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF EXISTS (SELECT 1 FROM public."money_account" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."money_line" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."fee_agreement" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."fee_charge" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."expense" WHERE "client_matter_party_id" = OLD."id") THEN
            RAISE EXCEPTION 'Cannot delete matter_party (%) while referenced by financial records', OLD."id";
        END IF;

        IF OLD."role" = 'CLIENT'::"MatterPartyRole"
           AND EXISTS (SELECT 1 FROM public."matter" m WHERE m."id" = OLD."matterId")
           AND EXISTS (SELECT 1 FROM public."party" p WHERE p."id" = OLD."partyId") THEN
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
                RAISE EXCEPTION 'Cannot delete CLIENT matter_party (%) while referenced by matter_authorization', OLD."id";
            END IF;
        END IF;

        RETURN OLD;
    END IF;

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

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_matter_party_finance_immutable ON public."matter_party";

CREATE TRIGGER trg_matter_party_finance_immutable
    BEFORE UPDATE OF "matterId", "role", "partyId" OR DELETE ON public."matter_party"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_matter_party_finance_immutable();

-- 6. #42: Enforce unique nameNormalized across all rows on reference tables
DO $$
DECLARE
    v_issue_lines TEXT[];
    v_line TEXT;
BEGIN
    v_issue_lines := ARRAY[]::TEXT[];

    -- Guard against NULL or blank/whitespace nameNormalized across all rows (active and inactive)
    FOR v_line IN
        SELECT format(
            'table=%s kind=NULL_OR_BLANK id=%s isActive=%s name=%L nameNormalized=%L',
            t.tbl, t.id, t."isActive", t.name, t."nameNormalized"
        )
        FROM (
            SELECT 'court'::TEXT AS tbl, "id", "isActive", "name", "nameNormalized"
            FROM public."court"
            WHERE TRIM(COALESCE("nameNormalized", '')) = ''
            UNION ALL
            SELECT 'practice_area'::TEXT AS tbl, "id", "isActive", "name", "nameNormalized"
            FROM public."practice_area"
            WHERE TRIM(COALESCE("nameNormalized", '')) = ''
            UNION ALL
            SELECT 'storage_location'::TEXT AS tbl, "id", "isActive", "name", "nameNormalized"
            FROM public."storage_location"
            WHERE TRIM(COALESCE("nameNormalized", '')) = ''
        ) t
        ORDER BY t.tbl, t."id"
    LOOP
        v_issue_lines := array_append(v_issue_lines, v_line);
    END LOOP;

    -- Guard against duplicate non-blank nameNormalized across all rows (active and inactive)
    FOR v_line IN
        SELECT format(
            'table=%s kind=DUPLICATE nameNormalized=%L count=%s rows=[%s]',
            d.tbl, d."nameNormalized", d.cnt, d.rows_info
        )
        FROM (
            SELECT
                'court'::TEXT AS tbl,
                "nameNormalized",
                COUNT(*)::INT AS cnt,
                string_agg(format('id=%s(isActive=%s,name=%L)', "id", "isActive", "name"), ', ' ORDER BY "id") AS rows_info
            FROM public."court"
            WHERE TRIM(COALESCE("nameNormalized", '')) <> ''
            GROUP BY "nameNormalized"
            HAVING COUNT(*) > 1
            UNION ALL
            SELECT
                'practice_area'::TEXT AS tbl,
                "nameNormalized",
                COUNT(*)::INT AS cnt,
                string_agg(format('id=%s(isActive=%s,name=%L)', "id", "isActive", "name"), ', ' ORDER BY "id") AS rows_info
            FROM public."practice_area"
            WHERE TRIM(COALESCE("nameNormalized", '')) <> ''
            GROUP BY "nameNormalized"
            HAVING COUNT(*) > 1
            UNION ALL
            SELECT
                'storage_location'::TEXT AS tbl,
                "nameNormalized",
                COUNT(*)::INT AS cnt,
                string_agg(format('id=%s(isActive=%s,name=%L)', "id", "isActive", "name"), ', ' ORDER BY "id") AS rows_info
            FROM public."storage_location"
            WHERE TRIM(COALESCE("nameNormalized", '')) <> ''
            GROUP BY "nameNormalized"
            HAVING COUNT(*) > 1
        ) d
        ORDER BY d.tbl, d."nameNormalized"
    LOOP
        v_issue_lines := array_append(v_issue_lines, v_line);
    END LOOP;

    IF array_length(v_issue_lines, 1) IS NOT NULL THEN
        RAISE EXCEPTION E'Cannot enforce unique nameNormalized indexes on reference tables (court, practice_area, storage_location). Conflicts or NULL/blank values detected:\n%\n\nRecovery: Run `npx tsx scripts/Check-ReferenceNameDuplicates.ts` to inspect linked matter/proceeding counts, then manually consolidate or disambiguate the conflicting reference rows and backfill "nameNormalized" before re-running this migration.',
            array_to_string(v_issue_lines, E'\n');
    END IF;
END;
$$;

DROP INDEX IF EXISTS public."court_nameNormalized_idx";
DROP INDEX IF EXISTS public."practice_area_nameNormalized_idx";
DROP INDEX IF EXISTS public."storage_location_nameNormalized_idx";

CREATE UNIQUE INDEX IF NOT EXISTS "court_nameNormalized_key"
    ON public."court"("nameNormalized");
CREATE UNIQUE INDEX IF NOT EXISTS "practice_area_nameNormalized_key"
    ON public."practice_area"("nameNormalized");
CREATE UNIQUE INDEX IF NOT EXISTS "storage_location_nameNormalized_key"
    ON public."storage_location"("nameNormalized");

-- 7. P1-02: Track staging payload redaction timestamp on import_batch and allow EXPIRED batches to retain pending-deletion staging_storage_key until physical unlink succeeds (import_batch_cleaned_no_storage_chk remains intact)
ALTER TABLE public."import_batch" ADD COLUMN IF NOT EXISTS "staging_payload_redacted_at" TIMESTAMPTZ(3);
ALTER TABLE public."import_batch" DROP CONSTRAINT IF EXISTS "import_batch_expired_no_storage_chk";
