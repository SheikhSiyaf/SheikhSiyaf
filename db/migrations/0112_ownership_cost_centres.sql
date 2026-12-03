-- 0112 Ownership by cost centre.
-- An owner can hold a different percentage in each cost centre (a branch, a project). When a profit is shared or a dividend
-- declared by cost centre, each cost centre's amount is shared by that cost centre's own percentages. A cost centre without
-- its own percentages, and anything with no cost centre, uses the company-wide percentages already in ownership_holdings.
-- The percentages are kept by date like the company-wide ones: a change is new rows from its date, the earlier rows stay.
-- A cost centre whose latest rows all say 0 has gone back to the company-wide percentages.

CREATE TABLE ownership_cc_holdings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  owner_id uuid NOT NULL REFERENCES owners(id),
  cost_centre_id uuid NOT NULL REFERENCES cost_centres(id),
  effective_from date NOT NULL,
  percent numeric(7,4) NOT NULL CHECK (percent >= 0 AND percent <= 100),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, cost_centre_id, effective_from)
);
CREATE INDEX ownership_cc_holdings_company ON ownership_cc_holdings (company_id, cost_centre_id, effective_from);

CREATE FUNCTION before_cc_holding_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NOT EXISTS (SELECT 1 FROM owners WHERE id = NEW.owner_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'That owner belongs to a different company.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM cost_centres WHERE id = NEW.cost_centre_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'That cost centre belongs to a different company.';
  END IF;
  IF TG_OP = 'INSERT' AND app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ownership_cc_holdings_before_change BEFORE INSERT OR UPDATE OR DELETE ON ownership_cc_holdings FOR EACH ROW EXECUTE FUNCTION before_cc_holding_change();
CREATE TRIGGER ownership_cc_holdings_audit AFTER INSERT OR UPDATE OR DELETE ON ownership_cc_holdings FOR EACH ROW EXECUTE FUNCTION audit_row();

ALTER TABLE ownership_cc_holdings ENABLE ROW LEVEL SECURITY;
CREATE POLICY ownership_cc_holdings_read ON ownership_cc_holdings FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY ownership_cc_holdings_insert ON ownership_cc_holdings FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY ownership_cc_holdings_update ON ownership_cc_holdings FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY ownership_cc_holdings_delete ON ownership_cc_holdings FOR DELETE USING (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE, DELETE ON ownership_cc_holdings TO nusuh_app;

-- Which cost centre a movement belongs to (profit shares and dividends declared by cost centre). Empty for everything else.
ALTER TABLE owner_transactions ADD COLUMN cost_centre_id uuid REFERENCES cost_centres(id);
CREATE INDEX owner_transactions_cc ON owner_transactions (company_id, cost_centre_id) WHERE cost_centre_id IS NOT NULL;

CREATE OR REPLACE FUNCTION before_owner_transaction() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r owner_transactions%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'An owner movement is never changed. Reverse it instead.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM owners WHERE id = NEW.owner_id AND company_id = NEW.company_id) THEN RAISE EXCEPTION 'That owner belongs to a different company.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.journal_entry_id AND company_id = NEW.company_id) THEN RAISE EXCEPTION 'That entry belongs to a different company.'; END IF;
  IF NEW.account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND company_id = NEW.company_id AND is_bank) THEN
    RAISE EXCEPTION 'Choose a bank or cash account of this company.';
  END IF;
  IF NEW.cost_centre_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cost_centres WHERE id = NEW.cost_centre_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'That cost centre belongs to a different company.';
  END IF;
  IF NEW.reverses_id IS NOT NULL THEN
    SELECT * INTO r FROM owner_transactions WHERE id = NEW.reverses_id;
    IF NOT FOUND OR r.company_id <> NEW.company_id OR r.owner_id <> NEW.owner_id OR r.kind <> NEW.kind OR r.amount <> NEW.amount OR r.reverses_id IS NOT NULL
       OR r.cost_centre_id IS DISTINCT FROM NEW.cost_centre_id THEN
      RAISE EXCEPTION 'A reversal must match the movement it reverses.';
    END IF;
  END IF;
  IF app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;
