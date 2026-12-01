-- [DB Hardening] Move matter_id and matter_party finance parity guards to AFTER UPDATE
-- so they execute after heap_update acquires the exclusive tuple lock (closing MVCC bypass).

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

    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_money_transaction_matter_parity ON public."money_transaction";

CREATE TRIGGER trg_money_transaction_matter_parity
    AFTER UPDATE OF "matter_id", "status" ON public."money_transaction"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_money_transaction_matter_parity();

CREATE OR REPLACE FUNCTION public.trg_matter_party_finance_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    IF NEW."matterId" IS DISTINCT FROM OLD."matterId"
       OR NEW."role" IS DISTINCT FROM OLD."role" THEN
        IF EXISTS (SELECT 1 FROM public."money_account" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."money_line" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."fee_agreement" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."fee_charge" WHERE "client_matter_party_id" = OLD."id") THEN
            RAISE EXCEPTION 'Cannot modify matterId or role of matter_party (%) while referenced by financial records', OLD."id";
        END IF;
    END IF;
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_matter_party_finance_immutable ON public."matter_party";

CREATE TRIGGER trg_matter_party_finance_immutable
    AFTER UPDATE OF "matterId", "role" ON public."matter_party"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_matter_party_finance_immutable();

-- [DB Hardening] Enforce per-line fee_charge/money_line amount parity at deferred commit time
CREATE OR REPLACE FUNCTION public.trg_assert_fee_agreement_charges(p_agreement_id TEXT)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_ag RECORD;
    v_tx RECORD;
    v_charge_count INTEGER;
    v_charge_sum BIGINT;
    v_mismatch_count INTEGER;
BEGIN
    SELECT "id", "status", "matter_id", "client_matter_party_id", "total_amount_piastres", "approved_transaction_id"
    INTO v_ag
    FROM public."fee_agreement"
    WHERE "id" = p_agreement_id;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF v_ag."status" <> 'APPROVED'::"FeeAgreementStatus" THEN
        IF EXISTS (
            SELECT 1
            FROM public."fee_charge"
            WHERE "fee_agreement_id" = p_agreement_id
        ) THEN
            RAISE EXCEPTION 'fee_charge rows are only allowed for APPROVED fee_agreement (fee_agreement_id=%, status=%)',
                p_agreement_id, v_ag."status";
        END IF;
        RETURN;
    END IF;

    SELECT "status", "kind", "matter_id", "total_amount_piastres"
    INTO v_tx
    FROM public."money_transaction"
    WHERE "id" = v_ag."approved_transaction_id"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Approved fee_agreement (%) references unknown approved_transaction_id (%)',
            p_agreement_id, v_ag."approved_transaction_id";
    END IF;

    IF v_tx."status" <> 'POSTED'::"MoneyTransactionStatus"
       OR v_tx."kind" <> 'FEE_CHARGE'::"MoneyTransactionKind"
       OR v_tx."matter_id" IS DISTINCT FROM v_ag."matter_id"
       OR v_tx."total_amount_piastres" <> v_ag."total_amount_piastres" THEN
        RAISE EXCEPTION 'Approved fee_agreement (%) approved_transaction_id (%) must be a POSTED FEE_CHARGE for matching matter_id and total_amount_piastres',
            p_agreement_id, v_ag."approved_transaction_id";
    END IF;

    SELECT
        COUNT(*)::INTEGER,
        COALESCE(SUM(fc."amount_piastres"), 0)::BIGINT,
        COUNT(*) FILTER (
            WHERE fc."matter_id" IS DISTINCT FROM v_ag."matter_id"
               OR fc."client_matter_party_id" IS DISTINCT FROM v_ag."client_matter_party_id"
               OR ml."transaction_id" IS DISTINCT FROM v_ag."approved_transaction_id"
               OR fc."amount_piastres" <> ml."amount_piastres"
        )::INTEGER
    INTO v_charge_count, v_charge_sum, v_mismatch_count
    FROM public."fee_charge" fc
    JOIN public."money_line" ml ON ml."id" = fc."receivable_line_id"
    WHERE fc."fee_agreement_id" = p_agreement_id;

    IF v_mismatch_count > 0 THEN
        RAISE EXCEPTION 'fee_charge rows for fee_agreement (%) must match agreement (matter_id, client_matter_party_id) and approved_transaction_id',
            p_agreement_id;
    END IF;

    IF v_charge_count = 0 OR v_charge_sum <> v_ag."total_amount_piastres" THEN
        RAISE EXCEPTION 'Approved fee_agreement (%) requires SUM(fee_charge.amount_piastres) = total_amount_piastres (count=%, sum=%, total=%)',
            p_agreement_id, v_charge_count, v_charge_sum, v_ag."total_amount_piastres";
    END IF;
END;
$$;