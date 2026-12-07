-- T15 Deep Audit Remediation:
-- C1: Prevent reversing REFUND/FEE_ADJUSTMENT from resurrecting allocations onto an already-reversed receivable or settlement (with FOR SHARE parent tx locks).
-- C2: Restrict REFUND lines to CASH_CLEARING CREDIT (original_line_id IS NULL) and non-cash DEBIT on FEE_RECEIVABLE/EXPENSE_RECEIVABLE/CLIENT_ADVANCE.
-- C3: Validate FEE_ADJUSTMENT RELEASE allocations semantically, block double-allocation on RECLASSIFY_FEE_TO_ADVANCE DEBIT lines, and enforce commit-time RELEASE sum.
-- H1: Restore single-source-of-truth trg_advance_application_bounds delegation and remove duplicated CLIENT_ADVANCE refund loop (eliminating AB-BA deadlock).
-- H2: Revalidate kind-specific line invariants in trg_money_transaction_matter_parity on DRAFT -> POSTED / kind UPDATE.
-- M6: Harden OPENING_BALANCE commit validation (non-bridge lock only, intra-tx duplicate guard, exact bridge symmetry).
-- L5: Refine money_transaction_opening_balance_source_idx and restrict OPENING_BALANCE refund guard to CLIENT_ADVANCE.

-- 1. Refine partial index on money_transaction for OPENING_BALANCE duplicate-source lookup (L5)
DROP INDEX IF EXISTS public."money_transaction_opening_balance_source_idx";
CREATE INDEX "money_transaction_opening_balance_source_idx"
    ON public."money_transaction" ("matter_id", "reference")
    WHERE "kind" = 'OPENING_BALANCE'::"MoneyTransactionKind"
      AND "reference" IS NOT NULL;

-- 2. Restrict OPENING_BALANCE refund guard to CLIENT_ADVANCE (L5)
CREATE OR REPLACE FUNCTION public.trg_money_transaction_reversal_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_orig RECORD;
    v_refunded_sum BIGINT;
BEGIN
    IF NEW."reversal_of_id" IS NOT NULL THEN
        SELECT "kind", "status", "matter_id", "total_amount_piastres"
        INTO v_orig
        FROM public."money_transaction"
        WHERE "id" = NEW."reversal_of_id"
        FOR NO KEY UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_transaction reversal_of_id (%) does not exist', NEW."reversal_of_id";
        END IF;

        IF v_orig."kind" = 'REVERSAL'::"MoneyTransactionKind" THEN
            RAISE EXCEPTION 'Cannot reverse a REVERSAL money_transaction (reversal_of_id=%)', NEW."reversal_of_id";
        END IF;

        IF v_orig."status" <> 'POSTED'::"MoneyTransactionStatus" THEN
            RAISE EXCEPTION 'Cannot reverse a non-POSTED money_transaction (reversal_of_id=%, status=%)',
                NEW."reversal_of_id", v_orig."status";
        END IF;

        IF v_orig."matter_id" IS DISTINCT FROM NEW."matter_id" THEN
            RAISE EXCEPTION 'Reversal money_transaction matter_id (%) must match original matter_id (%)',
                NEW."matter_id", v_orig."matter_id";
        END IF;

        IF v_orig."total_amount_piastres" <> NEW."total_amount_piastres" THEN
            RAISE EXCEPTION 'Reversal money_transaction total_amount_piastres (%) must match original total_amount_piastres (%)',
                NEW."total_amount_piastres", v_orig."total_amount_piastres";
        END IF;

        IF EXISTS (
            SELECT 1 FROM public."money_transaction" mt
            WHERE mt."refund_of_id" = NEW."reversal_of_id"
              AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
              AND mt."id" <> NEW."id"
              AND NOT EXISTS (
                  SELECT 1 FROM public."money_transaction" rev
                  WHERE rev."reversal_of_id" = mt."id"
                    AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              )
        ) THEN
            RAISE EXCEPTION 'Cannot reverse money_transaction (%) that already has a REFUND', NEW."reversal_of_id";
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_allocation" ma ON ma."settlement_line_id" = ml."id"
            JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
            WHERE ml."transaction_id" = NEW."reversal_of_id"
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
              AND adj."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind"
              AND adj."status" = 'POSTED'::"MoneyTransactionStatus"
              AND adj."id" <> NEW."id"
              AND NOT EXISTS (
                  SELECT 1 FROM public."money_transaction" rev
                  WHERE rev."reversal_of_id" = adj."id"
                    AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                    AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              )
        ) THEN
            RAISE EXCEPTION 'Cannot reverse money_transaction (%) that has an active FEE_ADJUSTMENT reclassification', NEW."reversal_of_id";
        END IF;
    END IF;

    IF NEW."refund_of_id" IS NOT NULL THEN
        SELECT "kind", "status", "matter_id", "total_amount_piastres"
        INTO v_orig
        FROM public."money_transaction"
        WHERE "id" = NEW."refund_of_id"
        FOR NO KEY UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_transaction refund_of_id (%) does not exist', NEW."refund_of_id";
        END IF;

        IF v_orig."kind" NOT IN (
            'FEE_PAYMENT'::"MoneyTransactionKind",
            'EXPENSE_REIMBURSEMENT'::"MoneyTransactionKind",
            'ADVANCE_RECEIPT'::"MoneyTransactionKind",
            'MIXED_RECEIPT'::"MoneyTransactionKind",
            'OPENING_BALANCE'::"MoneyTransactionKind",
            'FEE_ADJUSTMENT'::"MoneyTransactionKind"
        ) THEN
            RAISE EXCEPTION 'Cannot refund a % money_transaction (refund_of_id=%)', v_orig."kind", NEW."refund_of_id";
        END IF;

        IF v_orig."kind" = 'OPENING_BALANCE'::"MoneyTransactionKind"
           AND NOT EXISTS (
               SELECT 1
               FROM public."money_line" ml
               JOIN public."money_account" ma ON ma."id" = ml."account_id"
               WHERE ml."transaction_id" = NEW."refund_of_id"
                 AND ml."side" = 'CREDIT'::"MoneyLineSide"
                 AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
           ) THEN
            RAISE EXCEPTION 'Cannot refund OPENING_BALANCE money_transaction (%) without a CLIENT_ADVANCE CREDIT line',
                NEW."refund_of_id";
        END IF;

        IF v_orig."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind"
           AND NOT EXISTS (
               SELECT 1
               FROM public."money_line" ml
               JOIN public."money_account" ma ON ma."id" = ml."account_id"
               WHERE ml."transaction_id" = NEW."refund_of_id"
                 AND ml."side" = 'CREDIT'::"MoneyLineSide"
                 AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
           ) THEN
            RAISE EXCEPTION 'Cannot refund FEE_ADJUSTMENT money_transaction (%) without a CLIENT_ADVANCE CREDIT line',
                NEW."refund_of_id";
        END IF;

        IF v_orig."status" <> 'POSTED'::"MoneyTransactionStatus" THEN
            RAISE EXCEPTION 'Cannot refund a non-POSTED money_transaction (refund_of_id=%, status=%)',
                NEW."refund_of_id", v_orig."status";
        END IF;

        IF v_orig."matter_id" IS NOT NULL AND v_orig."matter_id" IS DISTINCT FROM NEW."matter_id" THEN
            RAISE EXCEPTION 'Refund money_transaction matter_id (%) must match original matter_id (%)',
                NEW."matter_id", v_orig."matter_id";
        END IF;

        IF EXISTS (
            SELECT 1 FROM public."money_transaction"
            WHERE "reversal_of_id" = NEW."refund_of_id"
              AND "status" = 'POSTED'::"MoneyTransactionStatus"
              AND "id" <> NEW."id"
        ) THEN
            RAISE EXCEPTION 'Cannot refund money_transaction (%) that already has a REVERSAL', NEW."refund_of_id";
        END IF;

        IF NEW."total_amount_piastres" > v_orig."total_amount_piastres" THEN
            RAISE EXCEPTION 'Refund amount (%) exceeds original transaction amount (%) for refund_of_id (%)',
                NEW."total_amount_piastres", v_orig."total_amount_piastres", NEW."refund_of_id";
        END IF;

        SELECT COALESCE(SUM(mt."total_amount_piastres"), 0)::BIGINT
        INTO v_refunded_sum
        FROM public."money_transaction" mt
        WHERE mt."refund_of_id" = NEW."refund_of_id"
          AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
          AND mt."id" <> NEW."id"
          AND NOT EXISTS (
              SELECT 1 FROM public."money_transaction" rev
              WHERE rev."reversal_of_id" = mt."id"
                AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
          );

        IF NEW."status" = 'POSTED'::"MoneyTransactionStatus" THEN
            v_refunded_sum := v_refunded_sum + NEW."total_amount_piastres";
        END IF;

        IF v_refunded_sum > v_orig."total_amount_piastres" THEN
            RAISE EXCEPTION 'Cumulative refunds (%) exceed original transaction amount (%) for refund_of_id (%)',
                v_refunded_sum, v_orig."total_amount_piastres", NEW."refund_of_id";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

-- 3. Harden trg_money_line_integrity for REFUND account/side restrictions (C2)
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

    IF v_tx."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind"
       AND v_acct."type" = 'CASH_CLEARING'::"MoneyAccountType" THEN
        RAISE EXCEPTION 'FEE_ADJUSTMENT money_line cannot target CASH_CLEARING (fee adjustments and reclassifications are non-cash)';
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

-- 4. Revalidate kind-specific line invariants on money_transaction UPDATE (H2)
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

    IF NEW."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           JOIN public."money_account" ma ON ma."id" = ml."account_id"
           WHERE ml."transaction_id" = NEW."id"
             AND ma."type" = 'CASH_CLEARING'::"MoneyAccountType"
       ) THEN
        RAISE EXCEPTION 'FEE_ADJUSTMENT money_transaction (%) cannot contain CASH_CLEARING money_line',
            NEW."id";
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

-- 5. Harden trg_money_allocation_integrity for FEE_ADJUSTMENT RELEASE & double-allocation prevention (C3)
CREATE OR REPLACE FUNCTION public.trg_money_allocation_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_recv RECORD;
    v_settle RECORD;
    v_adj RECORD;
    v_target RECORD;
    v_released_sum BIGINT;
    v_adj_release_sum BIGINT;
BEGIN
    SELECT ml."id", ml."transaction_id", ml."side", ml."matter_id", ml."client_matter_party_id", ma."type",
           mt."status" AS tx_status, mt."kind" AS tx_kind
    INTO v_recv
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."id" = NEW."receivable_line_id"
    FOR SHARE OF mt;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'money_allocation references unknown receivable_line_id (%)', NEW."receivable_line_id";
    END IF;

    IF v_recv."tx_status" <> 'POSTED'::"MoneyTransactionStatus" THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) must belong to a POSTED money_transaction',
            NEW."receivable_line_id";
    END IF;

    IF v_recv."type" NOT IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType")
       OR v_recv."side" <> 'DEBIT'::"MoneyLineSide" THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) must be a DEBIT line on FEE_RECEIVABLE or EXPENSE_RECEIVABLE',
            NEW."receivable_line_id";
    END IF;

    IF v_recv."tx_kind" NOT IN (
        'FEE_CHARGE'::"MoneyTransactionKind",
        'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind",
        'OPENING_BALANCE'::"MoneyTransactionKind",
        'FEE_ADJUSTMENT'::"MoneyTransactionKind"
    ) THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) belongs to unsupported receivable kind (%)',
            NEW."receivable_line_id", v_recv."tx_kind";
    END IF;

    IF v_recv."tx_kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml2
           JOIN public."money_account" ma2 ON ma2."id" = ml2."account_id"
           WHERE ml2."transaction_id" = v_recv."transaction_id"
             AND ma2."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
       ) THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) from RECLASSIFY_FEE_TO_ADVANCE cannot be allocated directly',
            NEW."receivable_line_id";
    END IF;

    IF v_recv."type" = 'FEE_RECEIVABLE'::"MoneyAccountType"
       AND v_recv."tx_kind" = 'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind" THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) kind REIMBURSABLE_EXPENSE cannot target FEE_RECEIVABLE',
            NEW."receivable_line_id";
    END IF;

    IF v_recv."type" = 'EXPENSE_RECEIVABLE'::"MoneyAccountType"
       AND v_recv."tx_kind" IN (
           'FEE_CHARGE'::"MoneyTransactionKind",
           'FEE_ADJUSTMENT'::"MoneyTransactionKind"
       ) THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) kind (%) cannot target EXPENSE_RECEIVABLE',
            NEW."receivable_line_id", v_recv."tx_kind";
    END IF;

    SELECT ml."id", ml."transaction_id", ml."side", ml."matter_id", ml."client_matter_party_id", ma."type",
           mt."status" AS tx_status, mt."kind" AS tx_kind
    INTO v_settle
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."id" = NEW."settlement_line_id"
    FOR SHARE OF mt;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'money_allocation references unknown settlement_line_id (%)', NEW."settlement_line_id";
    END IF;

    IF v_settle."tx_status" <> 'POSTED'::"MoneyTransactionStatus" THEN
        RAISE EXCEPTION 'money_allocation settlement_line_id (%) must belong to a POSTED money_transaction',
            NEW."settlement_line_id";
    END IF;

    IF v_recv."matter_id" IS NULL
       OR v_recv."client_matter_party_id" IS NULL
       OR v_settle."matter_id" IS NULL
       OR v_settle."client_matter_party_id" IS NULL THEN
        RAISE EXCEPTION 'money_allocation lines must have non-null (matter_id, client_matter_party_id) scope';
    END IF;

    IF v_recv."matter_id" IS DISTINCT FROM v_settle."matter_id"
       OR v_recv."client_matter_party_id" IS DISTINCT FROM v_settle."client_matter_party_id" THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) and settlement_line_id (%) must share (matter_id, client_matter_party_id)',
            NEW."receivable_line_id", NEW."settlement_line_id";
    END IF;

    IF v_recv."transaction_id" = v_settle."transaction_id" THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) and settlement_line_id (%) cannot belong to the same transaction',
            NEW."receivable_line_id", NEW."settlement_line_id";
    END IF;

    IF v_settle."type" IS DISTINCT FROM v_recv."type"
       OR v_settle."side" <> 'CREDIT'::"MoneyLineSide" THEN
        RAISE EXCEPTION 'money_allocation settlement_line_id (%) must be a CREDIT line on matching % account',
            NEW."settlement_line_id", v_recv."type";
    END IF;

    IF v_settle."tx_kind" NOT IN (
        'FEE_PAYMENT'::"MoneyTransactionKind",
        'EXPENSE_REIMBURSEMENT'::"MoneyTransactionKind",
        'ADVANCE_TO_FEE'::"MoneyTransactionKind",
        'MIXED_RECEIPT'::"MoneyTransactionKind",
        'FEE_ADJUSTMENT'::"MoneyTransactionKind"
    ) THEN
        RAISE EXCEPTION 'money_allocation settlement_line_id (%) belongs to unsupported settlement kind (%)',
            NEW."settlement_line_id", v_settle."tx_kind";
    END IF;

    IF v_recv."type" = 'FEE_RECEIVABLE'::"MoneyAccountType"
       AND v_settle."tx_kind" = 'EXPENSE_REIMBURSEMENT'::"MoneyTransactionKind" THEN
        RAISE EXCEPTION 'money_allocation settlement_line_id (%) kind EXPENSE_REIMBURSEMENT cannot settle FEE_RECEIVABLE',
            NEW."settlement_line_id";
    END IF;

    IF v_recv."type" = 'EXPENSE_RECEIVABLE'::"MoneyAccountType"
       AND v_settle."tx_kind" IN (
           'FEE_PAYMENT'::"MoneyTransactionKind",
           'ADVANCE_TO_FEE'::"MoneyTransactionKind",
           'FEE_ADJUSTMENT'::"MoneyTransactionKind"
       ) THEN
        RAISE EXCEPTION 'money_allocation settlement_line_id (%) kind (%) cannot settle EXPENSE_RECEIVABLE',
            NEW."settlement_line_id", v_settle."tx_kind";
    END IF;

    IF NEW."action" = 'RELEASE'::"MoneyAllocationAction" THEN
        IF NEW."releases_allocation_id" IS NULL THEN
            RAISE EXCEPTION 'money_allocation RELEASE requires releases_allocation_id';
        END IF;

        IF NEW."adjustment_transaction_id" IS NULL THEN
            RAISE EXCEPTION 'money_allocation RELEASE requires adjustment_transaction_id';
        END IF;

        SELECT "id", "status", "kind", "matter_id", "total_amount_piastres", "reversal_of_id", "refund_of_id"
        INTO v_adj
        FROM public."money_transaction"
        WHERE "id" = NEW."adjustment_transaction_id"
        FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_allocation RELEASE references unknown adjustment_transaction_id (%)',
                NEW."adjustment_transaction_id";
        END IF;

        IF v_adj."status" <> 'POSTED'::"MoneyTransactionStatus"
           OR v_adj."kind" NOT IN (
               'REVERSAL'::"MoneyTransactionKind",
               'REFUND'::"MoneyTransactionKind",
               'FEE_ADJUSTMENT'::"MoneyTransactionKind"
           ) THEN
            RAISE EXCEPTION 'money_allocation RELEASE adjustment_transaction_id (%) must be a POSTED REVERSAL, REFUND, or FEE_ADJUSTMENT',
                NEW."adjustment_transaction_id";
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_transaction" rev
            WHERE rev."reversal_of_id" = v_adj."id"
              AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
              AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
        ) THEN
            RAISE EXCEPTION 'money_allocation RELEASE adjustment_transaction_id (%) already has a POSTED REVERSAL',
                NEW."adjustment_transaction_id";
        END IF;

        IF v_adj."matter_id" IS NOT NULL AND v_adj."matter_id" IS DISTINCT FROM v_recv."matter_id" THEN
            RAISE EXCEPTION 'money_allocation RELEASE adjustment_transaction_id (%) matter_id (%) does not match allocation matter_id (%)',
                NEW."adjustment_transaction_id", v_adj."matter_id", v_recv."matter_id";
        END IF;

        IF v_adj."kind" = 'REVERSAL'::"MoneyTransactionKind"
           AND v_adj."reversal_of_id" IS DISTINCT FROM v_settle."transaction_id" THEN
            RAISE EXCEPTION 'money_allocation RELEASE REVERSAL adjustment_transaction_id (%) must reverse settlement transaction (%)',
                NEW."adjustment_transaction_id", v_settle."transaction_id";
        END IF;

        IF v_adj."kind" = 'REFUND'::"MoneyTransactionKind"
           AND v_adj."refund_of_id" IS DISTINCT FROM v_settle."transaction_id" THEN
            RAISE EXCEPTION 'money_allocation RELEASE REFUND adjustment_transaction_id (%) must refund settlement transaction (%)',
                NEW."adjustment_transaction_id", v_settle."transaction_id";
        END IF;

        IF v_adj."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind" THEN
            IF v_recv."type" <> 'FEE_RECEIVABLE'::"MoneyAccountType"
               OR v_settle."tx_kind" NOT IN ('FEE_PAYMENT'::"MoneyTransactionKind", 'MIXED_RECEIPT'::"MoneyTransactionKind") THEN
                RAISE EXCEPTION 'money_allocation RELEASE FEE_ADJUSTMENT (%) requires FEE_RECEIVABLE and FEE_PAYMENT/MIXED_RECEIPT settlement',
                    NEW."adjustment_transaction_id";
            END IF;

            IF NOT EXISTS (
                SELECT 1
                FROM public."money_line" ml_adv
                JOIN public."money_account" ma_adv ON ma_adv."id" = ml_adv."account_id"
                WHERE ml_adv."transaction_id" = v_adj."id"
                  AND ma_adv."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
                  AND ml_adv."side" = 'CREDIT'::"MoneyLineSide"
                  AND ml_adv."matter_id" = v_recv."matter_id"
                  AND ml_adv."client_matter_party_id" = v_recv."client_matter_party_id"
            ) OR NOT EXISTS (
                SELECT 1
                FROM public."money_line" ml_fee
                JOIN public."money_account" ma_fee ON ma_fee."id" = ml_fee."account_id"
                WHERE ml_fee."transaction_id" = v_adj."id"
                  AND ma_fee."type" = 'FEE_RECEIVABLE'::"MoneyAccountType"
                  AND ml_fee."side" = 'DEBIT'::"MoneyLineSide"
                  AND ml_fee."matter_id" = v_recv."matter_id"
                  AND ml_fee."client_matter_party_id" = v_recv."client_matter_party_id"
            ) THEN
                RAISE EXCEPTION 'money_allocation RELEASE FEE_ADJUSTMENT (%) must be a matching RECLASSIFY_FEE_TO_ADVANCE for (matter_id=%, client_matter_party_id=%)',
                    NEW."adjustment_transaction_id", v_recv."matter_id", v_recv."client_matter_party_id";
            END IF;

            SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
            INTO v_adj_release_sum
            FROM public."money_allocation" ma
            WHERE ma."adjustment_transaction_id" = v_adj."id"
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
              AND ma."id" <> NEW."id";

            IF v_adj_release_sum + NEW."amount_piastres" > v_adj."total_amount_piastres" THEN
                RAISE EXCEPTION 'money_allocation RELEASE cumulative sum (% + %) exceeds FEE_ADJUSTMENT total (%)',
                    v_adj_release_sum, NEW."amount_piastres", v_adj."total_amount_piastres";
            END IF;
        END IF;

        SELECT "id", "action", "receivable_line_id", "settlement_line_id", "amount_piastres"
        INTO v_target
        FROM public."money_allocation"
        WHERE "id" = NEW."releases_allocation_id"
        FOR NO KEY UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_allocation RELEASE references unknown releases_allocation_id (%)',
                NEW."releases_allocation_id";
        END IF;

        IF v_target."action" <> 'APPLY'::"MoneyAllocationAction" THEN
            RAISE EXCEPTION 'money_allocation RELEASE target (%) must have action APPLY',
                NEW."releases_allocation_id";
        END IF;

        IF v_target."receivable_line_id" IS DISTINCT FROM NEW."receivable_line_id"
           OR v_target."settlement_line_id" IS DISTINCT FROM NEW."settlement_line_id" THEN
            RAISE EXCEPTION 'money_allocation RELEASE (%) must match target APPLY (receivable_line_id, settlement_line_id)',
                NEW."releases_allocation_id";
        END IF;

        SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
        INTO v_released_sum
        FROM public."money_allocation" ma
        LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
        WHERE ma."action" = 'RELEASE'::"MoneyAllocationAction"
          AND ma."releases_allocation_id" = NEW."releases_allocation_id"
          AND ma."id" <> NEW."id"
          AND NOT (
              adj."kind" IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
              AND EXISTS (
                  SELECT 1
                  FROM public."money_transaction" rev
                  WHERE rev."reversal_of_id" = adj."id"
                    AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                    AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              )
          );

        IF v_released_sum + NEW."amount_piastres" > v_target."amount_piastres" THEN
            RAISE EXCEPTION 'money_allocation RELEASE cumulative sum (% + %) exceeds target APPLY amount (%) for allocation (%)',
                v_released_sum, NEW."amount_piastres", v_target."amount_piastres", NEW."releases_allocation_id";
        END IF;
    ELSE
        IF EXISTS (
            SELECT 1 FROM public."money_transaction"
            WHERE "reversal_of_id" = v_recv."transaction_id"
              AND "status" = 'POSTED'::"MoneyTransactionStatus"
        ) THEN
            RAISE EXCEPTION 'money_allocation APPLY receivable transaction (%) already has a POSTED REVERSAL',
                v_recv."transaction_id";
        END IF;

        IF EXISTS (
            SELECT 1 FROM public."money_transaction"
            WHERE "reversal_of_id" = v_settle."transaction_id"
              AND "status" = 'POSTED'::"MoneyTransactionStatus"
        ) THEN
            RAISE EXCEPTION 'money_allocation APPLY settlement transaction (%) already has a POSTED REVERSAL',
                v_settle."transaction_id";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

-- 6. Restore single-source-of-truth trg_advance_application_bounds delegation (H1)
CREATE OR REPLACE FUNCTION public.trg_advance_application_bounds()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_line RECORD;
    v_src_amount BIGINT;
    v_deb_amount BIGINT;
    v_deb_used BIGINT;
    v_tgt_amount BIGINT;
    v_tgt_used BIGINT;
BEGIN
    FOR v_line IN
        SELECT "id", "amount_piastres"
        FROM public."money_line"
        WHERE "id" IN (NEW."advance_source_credit_line_id", NEW."advance_debit_line_id", NEW."target_line_id")
        ORDER BY "id" ASC
        FOR NO KEY UPDATE
    LOOP
        IF v_line."id" = NEW."advance_source_credit_line_id" THEN
            v_src_amount := v_line."amount_piastres";
        END IF;
        IF v_line."id" = NEW."advance_debit_line_id" THEN
            v_deb_amount := v_line."amount_piastres";
        END IF;
        IF v_line."id" = NEW."target_line_id" THEN
            v_tgt_amount := v_line."amount_piastres";
        END IF;
    END LOOP;

    IF v_src_amount IS NULL THEN
        RAISE EXCEPTION 'advance_application references unknown advance_source_credit_line_id (%)',
            NEW."advance_source_credit_line_id";
    END IF;

    IF v_deb_amount IS NULL THEN
        RAISE EXCEPTION 'advance_application references unknown advance_debit_line_id (%)',
            NEW."advance_debit_line_id";
    END IF;

    IF v_tgt_amount IS NULL THEN
        RAISE EXCEPTION 'advance_application references unknown target_line_id (%)',
            NEW."target_line_id";
    END IF;

    PERFORM public.trg_assert_advance_source_line_bounds(NEW."advance_source_credit_line_id", false);

    SELECT COALESCE(SUM(
        CASE WHEN "reversal_of_id" IS NULL THEN "amount_piastres" ELSE -"amount_piastres" END
    ), 0)::BIGINT
    INTO v_deb_used
    FROM public."advance_application"
    WHERE "advance_debit_line_id" = NEW."advance_debit_line_id";

    IF v_deb_used < 0 OR v_deb_used > v_deb_amount THEN
        RAISE EXCEPTION 'advance_debit_line_id (%) net applied (%) out of bounds [0, %]',
            NEW."advance_debit_line_id", v_deb_used, v_deb_amount;
    END IF;

    SELECT COALESCE(SUM(
        CASE WHEN "reversal_of_id" IS NULL THEN "amount_piastres" ELSE -"amount_piastres" END
    ), 0)::BIGINT
    INTO v_tgt_used
    FROM public."advance_application"
    WHERE "target_line_id" = NEW."target_line_id";

    IF v_tgt_used < 0 OR v_tgt_used > v_tgt_amount THEN
        RAISE EXCEPTION 'target_line_id (%) net applied (%) out of bounds [0, %]',
            NEW."target_line_id", v_tgt_used, v_tgt_amount;
    END IF;

    RETURN NULL;
END;
$$;

-- 7. Harden trg_assert_posted_transaction_balanced (C1, C2, C3, H1, M6)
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
              AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
              AND ml."side" = 'CREDIT'::"MoneyLineSide"
        ) THEN
            SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
            INTO v_adj_release_sum
            FROM public."money_allocation" ma
            WHERE ma."adjustment_transaction_id" = p_tx_id
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction";

            IF v_adj_release_sum <> v_total THEN
                RAISE EXCEPTION 'Posted RECLASSIFY_FEE_TO_ADVANCE money_transaction "%" must release allocations equal to total_amount_piastres (released=%, total=%)',
                    p_tx_id, v_adj_release_sum, v_total;
            END IF;
        END IF;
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
