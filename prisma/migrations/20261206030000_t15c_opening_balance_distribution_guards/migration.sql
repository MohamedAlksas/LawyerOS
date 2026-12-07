-- T15c: Opening Balance & Multi-Client Distribution Integrity Guards

-- 1. Partial index on money_transaction for OPENING_BALANCE duplicate-source lookup
CREATE INDEX IF NOT EXISTS "money_transaction_opening_balance_source_idx"
    ON public."money_transaction" ("kind", "matter_id", "reference")
    WHERE "kind" = 'OPENING_BALANCE'::"MoneyTransactionKind";

-- 2. Update trg_money_line_integrity: preserve all T15a/T15b checks and enforce OPENING_BALANCE line restrictions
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

-- 3. Update trg_assert_posted_transaction_balanced: preserve all T15a/T15b checks and enforce OPENING_BALANCE bridge & uniqueness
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
    v_orig RECORD;
    v_orig_tx_kind "MoneyTransactionKind";
    v_refunded_line_sum BIGINT;
    v_allocated_line_sum BIGINT;
    v_line_net BIGINT;
    v_alloc_line RECORD;
    v_line_amount BIGINT;
    v_line_refunded BIGINT;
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
        IF NOT EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" = 'OPENING_BRIDGE'::"MoneyAccountType"
        ) THEN
            RAISE EXCEPTION 'Posted OPENING_BALANCE money_transaction "%" must include at least one OPENING_BRIDGE balancing line',
                p_tx_id;
        END IF;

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
                      AND adj."kind" = 'REFUND'::"MoneyTransactionKind"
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

        IF v_orig_tx_kind = 'REFUND'::"MoneyTransactionKind" THEN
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
                SELECT "amount_piastres" INTO v_line_amount
                FROM public."money_line"
                WHERE "id" = v_alloc_line."line_id"
                FOR NO KEY UPDATE;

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
                          AND adj."kind" = 'REFUND'::"MoneyTransactionKind"
                          AND EXISTS (
                              SELECT 1
                              FROM public."money_transaction" rev
                              WHERE rev."reversal_of_id" = adj."id"
                                AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                                AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                          )
                      );

                    IF v_line_net < 0 OR v_line_net > v_line_amount THEN
                        RAISE EXCEPTION 'Reversal of REFUND (%) restores allocations exceeding receivable_line_id (%) bounds (% > %)',
                            v_reversal_of_id, v_alloc_line."line_id", v_line_net, v_line_amount;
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
                          AND adj."kind" = 'REFUND'::"MoneyTransactionKind"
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

                    IF v_line_net < 0 OR (v_line_net + v_line_refunded) > v_line_amount THEN
                        RAISE EXCEPTION 'Reversal of REFUND (%) restores allocations exceeding settlement_line_id (%) bounds (% + % > %)',
                            v_reversal_of_id, v_alloc_line."line_id", v_line_net, v_line_refunded, v_line_amount;
                    END IF;
                END IF;
            END LOOP;
        END IF;
    END IF;

    IF v_kind = 'REFUND'::"MoneyTransactionKind" THEN
        IF v_refund_of_id IS NULL THEN
            RAISE EXCEPTION 'Posted REFUND money_transaction "%" must specify refund_of_id', p_tx_id;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" <> 'CASH_CLEARING'::"MoneyAccountType"
              AND ml."original_line_id" IS NULL
        ) THEN
            RAISE EXCEPTION 'Posted REFUND money_transaction "%" non-cash lines must specify original_line_id', p_tx_id;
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
                  AND adj."kind" = 'REFUND'::"MoneyTransactionKind"
                  AND EXISTS (
                      SELECT 1
                      FROM public."money_transaction" rev
                      WHERE rev."reversal_of_id" = adj."id"
                        AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                        AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                  )
              );

            IF v_refunded_line_sum + v_allocated_line_sum > v_line_net THEN
                RAISE EXCEPTION 'Posted REFUND "%" exceeds remaining unallocated balance on original line "%" (refunded=%, allocated=%, line_amount=%)',
                    p_tx_id, v_orig."original_line_id", v_refunded_line_sum, v_allocated_line_sum, v_line_net;
            END IF;
        END LOOP;
    END IF;
END;
$$;

