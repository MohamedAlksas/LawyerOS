-- Forward hardening migration from full-codebase review:
-- 1. Normalized search columns for Party.additionalPhonesNormalized, Court/PracticeArea/StorageLocation.nameNormalized,
--    and Proceeding.circuitNormalized / registerTypeNormalized.
-- 2. Enforce original_line_id on REFUND non-cash lines and REVERSAL CLIENT_ADVANCE DEBIT lines.
-- 3. Extend trg_money_transaction_matter_parity to validate original_line_id on DRAFT reversal_of_id/refund_of_id updates.
-- 4. Account for unreversed REFUNDs in trg_money_allocation_bounds and enforce per-line REFUND/REVERSAL invariants at commit time.

-- 1a. Party.additionalPhonesNormalized
ALTER TABLE public."party"
    ADD COLUMN "additionalPhonesNormalized" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE public."party" p
SET "additionalPhonesNormalized" = COALESCE((
    SELECT ARRAY(
        SELECT DISTINCT norm_phone
        FROM unnest(p."additionalPhones") AS raw_phone
        CROSS JOIN LATERAL (
            SELECT CASE
                WHEN digits_only LIKE '0020%' AND length(digits_only) > 4 THEN
                    CASE WHEN substr(digits_only, 5) LIKE '0%' THEN substr(digits_only, 5) ELSE '0' || substr(digits_only, 5) END
                WHEN raw_clean ~ '^\s*\+' AND digits_only LIKE '20%' AND length(digits_only) > 2 THEN
                    CASE WHEN substr(digits_only, 3) LIKE '0%' THEN substr(digits_only, 3) ELSE '0' || substr(digits_only, 3) END
                WHEN digits_only LIKE '20%' AND length(digits_only) >= 10 THEN
                    CASE WHEN substr(digits_only, 3) LIKE '0%' THEN substr(digits_only, 3) ELSE '0' || substr(digits_only, 3) END
                ELSE digits_only
            END AS norm_phone
            FROM (
                SELECT
                    regexp_replace(raw_phone, '[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '', 'g') AS raw_clean,
                    regexp_replace(
                        translate(raw_phone, '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'),
                        '\D',
                        '',
                        'g'
                    ) AS digits_only
            ) d
        ) n
        WHERE norm_phone <> ''
    )
), ARRAY[]::TEXT[])
WHERE cardinality(p."additionalPhones") > 0;

CREATE INDEX "party_additionalPhonesNormalized_idx"
    ON public."party" USING GIN ("additionalPhonesNormalized");

-- 1b. Court / PracticeArea / StorageLocation nameNormalized
ALTER TABLE public."court" ADD COLUMN "nameNormalized" TEXT;
ALTER TABLE public."practice_area" ADD COLUMN "nameNormalized" TEXT;
ALTER TABLE public."storage_location" ADD COLUMN "nameNormalized" TEXT;

UPDATE public."court"
SET "nameNormalized" = trim(regexp_replace(regexp_replace(translate(lower(regexp_replace("name", '[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '', 'g')), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآٱةىئؤ', '01234567890123456789ااااهييو'), '[ً-ٰٟـ]', '', 'g'), '\s+', ' ', 'g'));

UPDATE public."practice_area"
SET "nameNormalized" = trim(regexp_replace(regexp_replace(translate(lower(regexp_replace("name", '[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '', 'g')), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآٱةىئؤ', '01234567890123456789ااااهييو'), '[ً-ٰٟـ]', '', 'g'), '\s+', ' ', 'g'));

UPDATE public."storage_location"
SET "nameNormalized" = trim(regexp_replace(regexp_replace(translate(lower(regexp_replace("name", '[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '', 'g')), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآٱةىئؤ', '01234567890123456789ااااهييو'), '[ً-ٰٟـ]', '', 'g'), '\s+', ' ', 'g'));

CREATE INDEX "court_nameNormalized_idx" ON public."court"("nameNormalized");
CREATE INDEX "practice_area_nameNormalized_idx" ON public."practice_area"("nameNormalized");
CREATE INDEX "storage_location_nameNormalized_idx" ON public."storage_location"("nameNormalized");

-- 1c. Proceeding.circuitNormalized & Proceeding.registerTypeNormalized
ALTER TABLE public."proceeding"
    ADD COLUMN "circuitNormalized" TEXT,
    ADD COLUMN "registerTypeNormalized" TEXT;

UPDATE public."proceeding"
SET
    "circuitNormalized" = CASE
        WHEN "circuit" IS NULL THEN NULL
        ELSE NULLIF(trim(regexp_replace(regexp_replace(translate(lower(regexp_replace("circuit", '[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '', 'g')), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآٱةىئؤ', '01234567890123456789ااااهييو'), '[ً-ٰٟـ]', '', 'g'), '\s+', ' ', 'g')), '')
    END,
    "registerTypeNormalized" = CASE
        WHEN "registerType" IS NULL THEN NULL
        ELSE NULLIF(trim(regexp_replace(regexp_replace(translate(lower(regexp_replace("registerType", '[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '', 'g')), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآٱةىئؤ', '01234567890123456789ااااهييو'), '[ً-ٰٟـ]', '', 'g'), '\s+', ' ', 'g')), '')
    END
WHERE "circuit" IS NOT NULL OR "registerType" IS NOT NULL;

CREATE INDEX "proceeding_circuitNormalized_idx" ON public."proceeding"("circuitNormalized");
CREATE INDEX "proceeding_registerTypeNormalized_idx" ON public."proceeding"("registerTypeNormalized");

-- 2. Harden trg_money_line_integrity: require original_line_id on REFUND non-cash lines and REVERSAL CLIENT_ADVANCE DEBIT lines
CREATE OR REPLACE FUNCTION public.trg_money_line_integrity()
RETURNS trigger
LANGUAGE plpgsql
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

        SELECT "id", "transaction_id", "account_id", "side"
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
    END IF;

    RETURN NEW;
END;
$$;

-- 3. Extend trg_money_transaction_matter_parity to also revalidate original_line_id on reversal_of_id/refund_of_id updates
CREATE OR REPLACE FUNCTION public.trg_money_transaction_matter_parity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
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

    IF NEW."kind" = 'REVERSAL'::"MoneyTransactionKind"
       AND EXISTS (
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

    IF NEW."kind" = 'REVERSAL'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           JOIN public."money_line" orig ON orig."id" = ml."original_line_id"
           WHERE ml."transaction_id" = NEW."id"
             AND ml."original_line_id" IS NOT NULL
             AND orig."transaction_id" IS DISTINCT FROM NEW."reversal_of_id"
       ) THEN
        RAISE EXCEPTION 'REVERSAL money_transaction (%) contains money_line original_line_id not belonging to reversal_of_id (%)',
            NEW."id", NEW."reversal_of_id";
    END IF;

    IF NEW."kind" = 'REFUND'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           JOIN public."money_line" orig ON orig."id" = ml."original_line_id"
           WHERE ml."transaction_id" = NEW."id"
             AND ml."original_line_id" IS NOT NULL
             AND orig."transaction_id" IS DISTINCT FROM NEW."refund_of_id"
       ) THEN
        RAISE EXCEPTION 'REFUND money_transaction (%) contains money_line original_line_id not belonging to refund_of_id (%)',
            NEW."id", NEW."refund_of_id";
    END IF;

    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_money_transaction_matter_parity ON public."money_transaction";

CREATE TRIGGER trg_money_transaction_matter_parity
    AFTER UPDATE OF "matter_id", "status", "reversal_of_id", "refund_of_id", "kind" ON public."money_transaction"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_money_transaction_matter_parity();

-- 4. Update trg_money_allocation_bounds to account for unreversed REFUND debits on settlement_line_id
CREATE OR REPLACE FUNCTION public.trg_money_allocation_bounds()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_line RECORD;
    v_recv_amount BIGINT;
    v_settle_amount BIGINT;
    v_recv_net BIGINT;
    v_settle_net BIGINT;
    v_settle_refunded BIGINT;
BEGIN
    FOR v_line IN
        SELECT "id", "amount_piastres"
        FROM public."money_line"
        WHERE "id" IN (NEW."receivable_line_id", NEW."settlement_line_id")
        ORDER BY "id" ASC
        FOR NO KEY UPDATE
    LOOP
        IF v_line."id" = NEW."receivable_line_id" THEN
            v_recv_amount := v_line."amount_piastres";
        END IF;
        IF v_line."id" = NEW."settlement_line_id" THEN
            v_settle_amount := v_line."amount_piastres";
        END IF;
    END LOOP;

    IF v_recv_amount IS NULL THEN
        RAISE EXCEPTION 'money_allocation references unknown receivable_line_id (%)', NEW."receivable_line_id";
    END IF;

    IF v_settle_amount IS NULL THEN
        RAISE EXCEPTION 'money_allocation references unknown settlement_line_id (%)', NEW."settlement_line_id";
    END IF;

    SELECT COALESCE(SUM(
        CASE WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres"
             ELSE -ma."amount_piastres"
        END
    ), 0)::BIGINT
    INTO v_recv_net
    FROM public."money_allocation" ma
    LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
    WHERE ma."receivable_line_id" = NEW."receivable_line_id"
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

    IF v_recv_net < 0 OR v_recv_net > v_recv_amount THEN
        RAISE EXCEPTION 'Net allocation (%) for receivable_line_id (%) is out of bounds [0, %]',
            v_recv_net, NEW."receivable_line_id", v_recv_amount;
    END IF;

    SELECT COALESCE(SUM(
        CASE WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres"
             ELSE -ma."amount_piastres"
        END
    ), 0)::BIGINT
    INTO v_settle_net
    FROM public."money_allocation" ma
    LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
    WHERE ma."settlement_line_id" = NEW."settlement_line_id"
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
    INTO v_settle_refunded
    FROM public."money_line" ml
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."original_line_id" = NEW."settlement_line_id"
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

    IF v_settle_net < 0 OR (v_settle_net + v_settle_refunded) > v_settle_amount THEN
        RAISE EXCEPTION 'Net allocation (%) + unreversed refunds (%) for settlement_line_id (%) is out of bounds [0, %]',
            v_settle_net, v_settle_refunded, NEW."settlement_line_id", v_settle_amount;
    END IF;

    RETURN NULL;
END;
$$;

-- 5. Harden trg_assert_posted_transaction_balanced with commit-time REFUND/REVERSAL allocation & advance_application release guards
CREATE OR REPLACE FUNCTION public.trg_assert_posted_transaction_balanced(p_tx_id TEXT)
RETURNS void
LANGUAGE plpgsql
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

        -- Any reversed receivable or settlement line must have zero remaining net money_allocation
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
END;
$$;


-- 5. Persist inline_preview_safe on document_version for safe inline PDF preview gating
ALTER TABLE public."document_version"
    ADD COLUMN IF NOT EXISTS "inline_preview_safe" BOOLEAN;
