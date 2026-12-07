-- T15 Full Review Remediation:
-- 1. Exclude reversed REFUNDs in trg_advance_application_bounds so reversed advance refunds restore spendable capacity.
-- 2. Lock touched money_account rows during OPENING_BALANCE commit validation.
-- 3. Enforce per-source CLIENT_ADVANCE refund capacity cap in trg_assert_posted_transaction_balanced.

CREATE OR REPLACE FUNCTION public.trg_advance_application_bounds()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_line RECORD;
    v_src_amount BIGINT;
    v_src_used BIGINT;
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

    SELECT (
        COALESCE((
            SELECT SUM(CASE WHEN "reversal_of_id" IS NULL THEN "amount_piastres" ELSE -"amount_piastres" END)
            FROM public."advance_application"
            WHERE "advance_source_credit_line_id" = NEW."advance_source_credit_line_id"
        ), 0)
        +
        COALESCE((
            SELECT SUM(ml."amount_piastres")
            FROM public."money_line" ml
            JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
            WHERE ml."original_line_id" = NEW."advance_source_credit_line_id"
              AND ml."side" = 'DEBIT'::"MoneyLineSide"
              AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
              AND mt."kind" IN ('REFUND'::"MoneyTransactionKind", 'REVERSAL'::"MoneyTransactionKind")
              AND NOT EXISTS (
                  SELECT 1
                  FROM public."money_transaction" rev
                  WHERE rev."reversal_of_id" = mt."id"
                    AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                    AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              )
        ), 0)
    )::BIGINT
    INTO v_src_used;

    IF v_src_used < 0 OR v_src_used > v_src_amount THEN
        RAISE EXCEPTION 'advance_source_credit_line_id (%) net applied (%) out of bounds [0, %]',
            NEW."advance_source_credit_line_id", v_src_used, v_src_amount;
    END IF;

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
    v_reclassified_line_sum BIGINT;
    v_line_net BIGINT;
    v_alloc_line RECORD;
    v_line_amount BIGINT;
    v_line_refunded BIGINT;
    v_line_reclassified BIGINT;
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

        PERFORM 1
        FROM public."money_account" ma
        WHERE ma."id" IN (
            SELECT DISTINCT ml."account_id"
            FROM public."money_line" ml
            WHERE ml."transaction_id" = p_tx_id
        )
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

        FOR v_orig IN
            SELECT DISTINCT ml."original_line_id"
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ml."original_line_id" IS NOT NULL
              AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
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
                CASE WHEN "reversal_of_id" IS NULL THEN "amount_piastres" ELSE -"amount_piastres" END
            ), 0)::BIGINT
            INTO v_allocated_line_sum
            FROM public."advance_application"
            WHERE "advance_source_credit_line_id" = v_orig."original_line_id";

            IF v_refunded_line_sum + v_allocated_line_sum > v_line_net THEN
                RAISE EXCEPTION 'Posted REFUND "%" exceeds remaining advance source capacity on original line "%" (refunded=%, spent=%, line_amount=%)',
                    p_tx_id, v_orig."original_line_id", v_refunded_line_sum, v_allocated_line_sum, v_line_net;
            END IF;
        END LOOP;
    END IF;
END;
$$;