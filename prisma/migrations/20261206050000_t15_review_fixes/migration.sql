-- T15 Review Fixes: allow REFUND of FEE_ADJUSTMENT only when it created a CLIENT_ADVANCE CREDIT line (RECLASSIFY_FEE_TO_ADVANCE)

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
                 AND ma."type" IN (
                     'CLIENT_ADVANCE'::"MoneyAccountType",
                     'FEE_RECEIVABLE'::"MoneyAccountType",
                     'EXPENSE_RECEIVABLE'::"MoneyAccountType"
                 )
           ) THEN
            RAISE EXCEPTION 'Cannot refund OPENING_BALANCE money_transaction (%) without a CLIENT_ADVANCE or receivable CREDIT line',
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
