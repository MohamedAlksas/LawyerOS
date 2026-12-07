-- T15b: Actual Refunds and Fee Adjustments Integrity Guards

-- 1. Require non-empty reason for FEE_ADJUSTMENT in addition to REVERSAL, REFUND, ADVANCE_TO_FEE
ALTER TABLE public."money_transaction"
    DROP CONSTRAINT IF EXISTS "money_transaction_reversal_reason_check",
    ADD CONSTRAINT "money_transaction_reversal_reason_check"
        CHECK (
            "kind" NOT IN (
                'REVERSAL'::"MoneyTransactionKind",
                'REFUND'::"MoneyTransactionKind",
                'ADVANCE_TO_FEE'::"MoneyTransactionKind",
                'FEE_ADJUSTMENT'::"MoneyTransactionKind"
            )
            OR ("reason" IS NOT NULL AND btrim("reason") <> '')
        );

-- 2. Update trg_money_line_integrity: reject CASH_CLEARING lines on FEE_ADJUSTMENT transactions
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

    IF v_tx."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind"
       AND v_acct."type" = 'CASH_CLEARING'::"MoneyAccountType" THEN
        RAISE EXCEPTION 'FEE_ADJUSTMENT money_line cannot target CASH_CLEARING (fee adjustments and reclassifications are non-cash)';
    END IF;

    IF v_tx."kind" = 'REFUND'::"MoneyTransactionKind"
       AND v_acct."type" <> 'CASH_CLEARING'::"MoneyAccountType"
       AND (NEW."original_line_id" IS NULL OR NEW."side" <> 'DEBIT'::"MoneyLineSide") THEN
        RAISE EXCEPTION 'REFUND non-cash money_line must be DEBIT and specify original_line_id';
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

-- 3. Update trg_advance_application_integrity: allow FEE_ADJUSTMENT CLIENT_ADVANCE CREDIT lines as advance source
CREATE OR REPLACE FUNCTION public.trg_advance_application_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_src RECORD;
    v_deb RECORD;
    v_tgt RECORD;
    v_rev RECORD;
    v_rev_tx RECORD;
BEGIN
    SELECT ml."id", ml."transaction_id", ml."side", ml."matter_id", ml."client_matter_party_id",
           ma."type" AS account_type, mt."status" AS tx_status, mt."kind" AS tx_kind
    INTO v_src
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."id" = NEW."advance_source_credit_line_id"
    FOR SHARE OF mt;

    IF NOT FOUND
       OR v_src."tx_status" <> 'POSTED'::"MoneyTransactionStatus"
       OR v_src."account_type" <> 'CLIENT_ADVANCE'::"MoneyAccountType"
       OR v_src."side" <> 'CREDIT'::"MoneyLineSide"
       OR v_src."tx_kind" NOT IN (
           'ADVANCE_RECEIPT'::"MoneyTransactionKind",
           'MIXED_RECEIPT'::"MoneyTransactionKind",
           'OPENING_BALANCE'::"MoneyTransactionKind",
           'FEE_ADJUSTMENT'::"MoneyTransactionKind"
       ) THEN
        RAISE EXCEPTION 'advance_source_credit_line_id (%) must be a POSTED CLIENT_ADVANCE CREDIT line from ADVANCE_RECEIPT/MIXED_RECEIPT/OPENING_BALANCE/FEE_ADJUSTMENT',
            NEW."advance_source_credit_line_id";
    END IF;

    SELECT ml."id", ml."transaction_id", ml."side", ml."matter_id", ml."client_matter_party_id",
           ma."type" AS account_type, mt."status" AS tx_status, mt."kind" AS tx_kind
    INTO v_deb
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."id" = NEW."advance_debit_line_id"
    FOR SHARE OF mt;

    IF NOT FOUND
       OR v_deb."tx_status" <> 'POSTED'::"MoneyTransactionStatus"
       OR v_deb."account_type" <> 'CLIENT_ADVANCE'::"MoneyAccountType"
       OR v_deb."side" <> 'DEBIT'::"MoneyLineSide"
       OR v_deb."tx_kind" NOT IN (
           'ADVANCE_SPEND'::"MoneyTransactionKind",
           'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind",
           'ADVANCE_TO_FEE'::"MoneyTransactionKind"
       ) THEN
        RAISE EXCEPTION 'advance_debit_line_id (%) must be a POSTED CLIENT_ADVANCE DEBIT line on ADVANCE_SPEND/REIMBURSABLE_EXPENSE/ADVANCE_TO_FEE',
            NEW."advance_debit_line_id";
    END IF;

    IF v_src."transaction_id" = v_deb."transaction_id" THEN
        RAISE EXCEPTION 'advance_application source and debit lines cannot belong to the same transaction';
    END IF;

    IF v_deb."matter_id" IS DISTINCT FROM v_src."matter_id"
       OR v_deb."client_matter_party_id" IS DISTINCT FROM v_src."client_matter_party_id" THEN
        RAISE EXCEPTION 'advance_application source and debit lines must belong to the same client and matter';
    END IF;

    SELECT ml."id", ml."transaction_id", ml."side", ml."matter_id", ml."client_matter_party_id",
           ma."type" AS account_type
    INTO v_tgt
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    WHERE ml."id" = NEW."target_line_id";

    IF NOT FOUND OR v_tgt."transaction_id" <> v_deb."transaction_id" THEN
        RAISE EXCEPTION 'advance_application target_line_id (%) must belong to the same transaction as advance_debit_line_id',
            NEW."target_line_id";
    END IF;

    IF v_deb."tx_kind" = 'ADVANCE_TO_FEE'::"MoneyTransactionKind" THEN
        IF v_tgt."account_type" <> 'FEE_RECEIVABLE'::"MoneyAccountType"
           OR v_tgt."side" <> 'CREDIT'::"MoneyLineSide"
           OR v_tgt."matter_id" IS DISTINCT FROM v_deb."matter_id"
           OR v_tgt."client_matter_party_id" IS DISTINCT FROM v_deb."client_matter_party_id" THEN
            RAISE EXCEPTION 'ADVANCE_TO_FEE target_line_id (%) must be a matching FEE_RECEIVABLE CREDIT line',
                NEW."target_line_id";
        END IF;
    ELSE
        IF v_tgt."account_type" <> 'CASH_CLEARING'::"MoneyAccountType"
           OR v_tgt."side" <> 'CREDIT'::"MoneyLineSide" THEN
            RAISE EXCEPTION 'Advance spend target_line_id (%) must be a CASH_CLEARING CREDIT line',
                NEW."target_line_id";
        END IF;
    END IF;

    IF NEW."reversal_of_id" IS NOT NULL THEN
        SELECT "id", "advance_source_credit_line_id", "advance_debit_line_id",
               "target_line_id", "amount_piastres", "reversal_of_id"
        INTO v_rev
        FROM public."advance_application"
        WHERE "id" = NEW."reversal_of_id"
        FOR SHARE;

        IF NOT FOUND OR v_rev."reversal_of_id" IS NOT NULL THEN
            RAISE EXCEPTION 'advance_application reversal_of_id (%) must reference an original non-reversal application',
                NEW."reversal_of_id";
        END IF;

        IF v_rev."advance_source_credit_line_id" <> NEW."advance_source_credit_line_id"
           OR v_rev."advance_debit_line_id" <> NEW."advance_debit_line_id"
           OR v_rev."target_line_id" <> NEW."target_line_id"
           OR v_rev."amount_piastres" <> NEW."amount_piastres" THEN
            RAISE EXCEPTION 'advance_application reversal (%) must match original application lines and amount',
                NEW."reversal_of_id";
        END IF;

        SELECT "id", "status", "kind", "reversal_of_id"
        INTO v_rev_tx
        FROM public."money_transaction"
        WHERE "id" = NEW."reversal_transaction_id"
        FOR SHARE;

        IF NOT FOUND
           OR v_rev_tx."status" <> 'POSTED'::"MoneyTransactionStatus"
           OR v_rev_tx."kind" <> 'REVERSAL'::"MoneyTransactionKind"
           OR v_rev_tx."reversal_of_id" IS DISTINCT FROM v_deb."transaction_id" THEN
            RAISE EXCEPTION 'advance_application reversal_transaction_id (%) must be a POSTED REVERSAL of debit transaction (%)',
                NEW."reversal_transaction_id", v_deb."transaction_id";
        END IF;
    ELSE
        IF EXISTS (
            SELECT 1 FROM public."money_transaction"
            WHERE "reversal_of_id" = v_src."transaction_id"
              AND "status" = 'POSTED'::"MoneyTransactionStatus"
        ) THEN
            RAISE EXCEPTION 'advance_application source transaction (%) already has a POSTED REVERSAL',
                v_src."transaction_id";
        END IF;

        IF EXISTS (
            SELECT 1 FROM public."money_transaction"
            WHERE "reversal_of_id" = v_deb."transaction_id"
              AND "status" = 'POSTED'::"MoneyTransactionStatus"
        ) THEN
            RAISE EXCEPTION 'advance_application debit transaction (%) already has a POSTED REVERSAL',
                v_deb."transaction_id";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;
