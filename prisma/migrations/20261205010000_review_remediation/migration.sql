-- Forward remediation migration:
-- Exclude reversed REFUND transactions from trg_advance_application_bounds and enforce
-- per-source-line bounds symmetrically when REFUND/REVERSAL debit money_lines are posted.

CREATE OR REPLACE FUNCTION public.trg_assert_advance_source_line_bounds(
    p_source_credit_line_id TEXT,
    p_lock_line BOOLEAN DEFAULT true
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_src_amount BIGINT;
    v_src_used BIGINT;
BEGIN
    IF p_lock_line THEN
        SELECT "amount_piastres"
        INTO v_src_amount
        FROM public."money_line"
        WHERE "id" = p_source_credit_line_id
        FOR NO KEY UPDATE;
    ELSE
        SELECT "amount_piastres"
        INTO v_src_amount
        FROM public."money_line"
        WHERE "id" = p_source_credit_line_id;
    END IF;

    IF v_src_amount IS NULL THEN
        RAISE EXCEPTION 'advance_source_credit_line_id (%) not found', p_source_credit_line_id;
    END IF;

    SELECT (
        COALESCE((
            SELECT SUM(CASE WHEN "reversal_of_id" IS NULL THEN "amount_piastres" ELSE -"amount_piastres" END)
            FROM public."advance_application"
            WHERE "advance_source_credit_line_id" = p_source_credit_line_id
        ), 0)
        +
        COALESCE((
            SELECT SUM(ml."amount_piastres")
            FROM public."money_line" ml
            JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
            WHERE ml."original_line_id" = p_source_credit_line_id
              AND ml."side" = 'DEBIT'::"MoneyLineSide"
              AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
              AND mt."kind" IN ('REFUND'::"MoneyTransactionKind", 'REVERSAL'::"MoneyTransactionKind")
              AND NOT EXISTS (
                  SELECT 1
                  FROM public."money_transaction" drev
                  WHERE drev."reversal_of_id" = mt."id"
                    AND drev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                    AND drev."status" = 'POSTED'::"MoneyTransactionStatus"
              )
        ), 0)
    )::BIGINT
    INTO v_src_used;

    IF v_src_used < 0 OR v_src_used > v_src_amount THEN
        RAISE EXCEPTION 'advance_source_credit_line_id (%) net applied (%) out of bounds [0, %]',
            p_source_credit_line_id, v_src_used, v_src_amount;
    END IF;
END;
$$;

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

CREATE OR REPLACE FUNCTION public.trg_assert_tx_client_advances_non_negative(p_tx_id TEXT)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_status "MoneyTransactionStatus";
    v_acct RECORD;
    v_orig RECORD;
    v_balance BIGINT;
BEGIN
    SELECT "status"
    INTO v_status
    FROM public."money_transaction"
    WHERE "id" = p_tx_id;

    IF NOT FOUND OR v_status <> 'POSTED'::"MoneyTransactionStatus" THEN
        RETURN;
    END IF;

    FOR v_acct IN
        SELECT DISTINCT ma."id"
        FROM public."money_line" ml
        JOIN public."money_account" ma ON ma."id" = ml."account_id"
        WHERE ml."transaction_id" = p_tx_id
          AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
        ORDER BY ma."id" ASC
    LOOP
        PERFORM 1
        FROM public."money_account"
        WHERE "id" = v_acct."id"
        FOR NO KEY UPDATE;

        SELECT (
            COALESCE(SUM(CASE WHEN ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0) -
            COALESCE(SUM(CASE WHEN ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)
        )
        INTO v_balance
        FROM public."money_line" ml
        JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
        WHERE ml."account_id" = v_acct."id"
          AND mt."status" = 'POSTED'::"MoneyTransactionStatus";

        IF v_balance < 0 THEN
            RAISE EXCEPTION 'CLIENT_ADVANCE account (%) cannot become negative (%)',
                v_acct."id", v_balance;
        END IF;
    END LOOP;

    FOR v_orig IN
        SELECT DISTINCT ml."original_line_id"
        FROM public."money_line" ml
        JOIN public."money_account" ma ON ma."id" = ml."account_id"
        WHERE ml."transaction_id" = p_tx_id
          AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
          AND ml."side" = 'DEBIT'::"MoneyLineSide"
          AND ml."original_line_id" IS NOT NULL
        ORDER BY ml."original_line_id" ASC
    LOOP
        PERFORM public.trg_assert_advance_source_line_bounds(v_orig."original_line_id", true);
    END LOOP;
END;
$$;
