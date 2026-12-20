-- 0178 Financing: a lease (IFRS 16) or an asset bought on instalments (Purchases > Financing).
--
-- A financing is a schedule of instalments. Starting it posts one entry: Dr the asset (a right-of-use asset for a lease, or the ordinary asset account
-- for a purchase the company will own) / Cr the lease or financing liability for the amount financed, and Cr the bank for anything paid at the start.
-- Paying an instalment posts Dr the liability (the principal) and Dr "Bank interest and finance costs" (the interest) / Cr the bank. Nothing else moves
-- and no VAT is handled here: VAT the supplier charges is entered as an ordinary bill, so the VAT return does not change.
--
-- The schedule is built by the software from the amount (or the instalment), the rate and the term, and a person can edit it to match the bank's own
-- figures while it is a draft. Once started it never changes; only the payment of each instalment is recorded, in order, and a payment that is reversed
-- in the Journal makes its instalment due again. The liability account and the schedule are compared on screen so a difference shows.
-- The standard chart gets the four accounts; companies that already have a chart get them here.

INSERT INTO accounts (company_id, code, name, name_ar, type)
SELECT c.id, pick.code, v.name, v.name_ar, v.type::account_type
FROM companies c
CROSS JOIN (VALUES
  ('Right-of-use assets',              'أصول حق الاستخدام',           'asset',     1540, 1549),
  ('Lease liabilities',                'التزامات عقود الإيجار',        'liability', 2300, 2309),
  ('Financing liabilities',            'التزامات التمويل',             'liability', 2310, 2319),
  ('Bank interest and finance costs',  'فوائد بنكية وتكاليف تمويل',    'expense',   5460, 5469)
) AS v(name, name_ar, type, lo, hi)
CROSS JOIN LATERAL (SELECT min(n)::text AS code FROM generate_series(v.lo, v.hi) n
                     WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = n::text)) pick
WHERE pick.code IS NOT NULL
  AND EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.type = 'asset')
  AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.name = v.name);

CREATE TABLE financings (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  number              text NOT NULL,
  kind                text NOT NULL CHECK (kind IN ('lease', 'purchase')),
  name                text NOT NULL CHECK (btrim(name) <> ''),
  name_ar             text,
  contact_id          uuid REFERENCES contacts(id),
  start_date          date NOT NULL,
  term_months         int NOT NULL CHECK (term_months BETWEEN 1 AND 600),
  frequency           text NOT NULL CHECK (frequency IN ('monthly', 'quarterly', 'semiannual', 'annual')),
  timing              text NOT NULL DEFAULT 'arrears' CHECK (timing IN ('arrears', 'advance')),
  annual_rate_pct     numeric(9,6) NOT NULL CHECK (annual_rate_pct BETWEEN 0 AND 100),
  -- the liability recognised at the start: the principal of all the instalments
  financed            numeric(18,2) NOT NULL CHECK (financed > 0),
  -- paid in cash at the start (a down payment, initial costs): part of the asset's cost, not of the liability
  paid_at_start       numeric(18,2) NOT NULL DEFAULT 0 CHECK (paid_at_start >= 0),
  asset_account_id    uuid NOT NULL REFERENCES accounts(id),
  liability_account_id uuid NOT NULL REFERENCES accounts(id),
  interest_account_id uuid NOT NULL REFERENCES accounts(id),
  bank_account_id     uuid REFERENCES accounts(id),
  cost_centre_id      uuid REFERENCES cost_centres(id),
  register_asset      boolean NOT NULL DEFAULT false,
  useful_life_months  int CHECK (useful_life_months IS NULL OR useful_life_months BETWEEN 1 AND 1200),
  residual_value      numeric(18,2) NOT NULL DEFAULT 0 CHECK (residual_value >= 0),
  notes               text,
  status              text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active')),
  start_entry_id      uuid UNIQUE REFERENCES journal_entries(id),
  fixed_asset_id      uuid UNIQUE REFERENCES fixed_assets(id),
  created_by          uuid NOT NULL REFERENCES users(id) DEFAULT app_user_id(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number),
  CONSTRAINT financing_active_has_entry CHECK ((status = 'active') = (start_entry_id IS NOT NULL)),
  CONSTRAINT financing_term_periods CHECK (term_months % (CASE frequency WHEN 'monthly' THEN 1 WHEN 'quarterly' THEN 3 WHEN 'semiannual' THEN 6 ELSE 12 END) = 0)
);
CREATE INDEX financings_company ON financings (company_id, status);

CREATE TABLE financing_instalments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  financing_id  uuid NOT NULL REFERENCES financings(id),
  no            int NOT NULL CHECK (no >= 1),
  due_date      date NOT NULL,
  payment       numeric(18,2) NOT NULL CHECK (payment > 0),
  interest      numeric(18,2) NOT NULL CHECK (interest >= 0),
  principal     numeric(18,2) NOT NULL CHECK (principal >= 0),
  -- what is still owed after this instalment
  balance       numeric(18,2) NOT NULL CHECK (balance >= 0),
  entry_id      uuid REFERENCES journal_entries(id),
  paid_on       date,
  paid_by       uuid REFERENCES users(id),
  UNIQUE (financing_id, no),
  CONSTRAINT instalment_split CHECK (principal = payment - interest),
  CONSTRAINT instalment_paid_both CHECK ((entry_id IS NULL) = (paid_on IS NULL))
);
CREATE INDEX financing_instalments_due ON financing_instalments (company_id, due_date) WHERE entry_id IS NULL;

/** The schedule of a financing, checked: every balance follows from the one before, the principal adds up to the amount financed, the count fits the term. */
CREATE FUNCTION financing_schedule_ok(p_id uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE f financings; r record; bal numeric(18,2); n int := 0; prev date;
BEGIN
  SELECT * INTO f FROM financings WHERE id = p_id;
  IF f.id IS NULL THEN RETURN false; END IF;
  bal := f.financed;
  FOR r IN SELECT * FROM financing_instalments WHERE financing_id = p_id ORDER BY no LOOP
    n := n + 1;
    IF r.no <> n OR (prev IS NOT NULL AND r.due_date <= prev) THEN RETURN false; END IF;
    bal := bal - r.principal;
    IF bal < 0 OR r.balance <> bal THEN RETURN false; END IF;
    prev := r.due_date;
  END LOOP;
  RETURN n = f.term_months / (CASE f.frequency WHEN 'monthly' THEN 1 WHEN 'quarterly' THEN 3 WHEN 'semiannual' THEN 6 ELSE 12 END) AND bal = 0;
END $$;

CREATE FUNCTION before_financing_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a accounts; l accounts; i accounts; b accounts;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'A financing that has started is never deleted.'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'active' THEN
    IF (NEW.id, NEW.company_id, NEW.number, NEW.kind, NEW.contact_id, NEW.start_date, NEW.term_months, NEW.frequency, NEW.timing, NEW.annual_rate_pct, NEW.financed,
        NEW.paid_at_start, NEW.asset_account_id, NEW.liability_account_id, NEW.interest_account_id, NEW.bank_account_id, NEW.cost_centre_id, NEW.register_asset,
        NEW.useful_life_months, NEW.residual_value, NEW.status, NEW.start_entry_id, NEW.fixed_asset_id, NEW.created_by, NEW.created_at)
       IS DISTINCT FROM
       (OLD.id, OLD.company_id, OLD.number, OLD.kind, OLD.contact_id, OLD.start_date, OLD.term_months, OLD.frequency, OLD.timing, OLD.annual_rate_pct, OLD.financed,
        OLD.paid_at_start, OLD.asset_account_id, OLD.liability_account_id, OLD.interest_account_id, OLD.bank_account_id, OLD.cost_centre_id, OLD.register_asset,
        OLD.useful_life_months, OLD.residual_value, OLD.status, OLD.start_entry_id, OLD.fixed_asset_id, OLD.created_by, OLD.created_at) THEN
      RAISE EXCEPTION 'A financing that has started does not change; only its name and notes can. Reverse it in the Journal if it was a mistake.';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.company_id <> OLD.company_id THEN RAISE EXCEPTION 'A financing never moves to another company.'; END IF;

  SELECT * INTO a FROM accounts WHERE id = NEW.asset_account_id;
  SELECT * INTO l FROM accounts WHERE id = NEW.liability_account_id;
  SELECT * INTO i FROM accounts WHERE id = NEW.interest_account_id;
  IF a.id IS NULL OR l.id IS NULL OR i.id IS NULL OR a.company_id <> NEW.company_id OR l.company_id <> NEW.company_id OR i.company_id <> NEW.company_id
     OR a.type <> 'asset' OR l.type <> 'liability' OR i.type <> 'expense' THEN
    RAISE EXCEPTION 'A financing uses an asset account, a liability account and an expense account of its own company.';
  END IF;
  IF NEW.bank_account_id IS NOT NULL THEN
    SELECT * INTO b FROM accounts WHERE id = NEW.bank_account_id;
    IF b.id IS NULL OR b.company_id <> NEW.company_id OR NOT b.is_bank THEN RAISE EXCEPTION 'The bank account must be one of the company''s own bank or cash accounts.'; END IF;
  END IF;
  IF NEW.contact_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = NEW.contact_id AND c.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'That supplier belongs to a different company.';
  END IF;
  IF NEW.cost_centre_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cost_centres c WHERE c.id = NEW.cost_centre_id AND c.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'That cost centre belongs to a different company.';
  END IF;
  IF NEW.paid_at_start > 0 AND NEW.status = 'active' AND NEW.bank_account_id IS NULL THEN RAISE EXCEPTION 'Choose the bank account the first payment came from.'; END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'A financing starts as a draft.'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'draft' AND NEW.status = 'active' THEN
    IF NOT financing_schedule_ok(NEW.id) THEN RAISE EXCEPTION 'The schedule must clear the amount financed on its last instalment.'; END IF;
    IF NOT EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = NEW.start_entry_id AND e.company_id = NEW.company_id AND e.source_type = 'financing_start' AND e.source_id = NEW.id) THEN
      RAISE EXCEPTION 'A financing starts with its own entry.';
    END IF;
  ELSIF NEW.status <> OLD.status OR NEW.start_entry_id IS DISTINCT FROM OLD.start_entry_id THEN
    RAISE EXCEPTION 'A financing cannot go back to a draft.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER financings_before_change BEFORE INSERT OR UPDATE OR DELETE ON financings FOR EACH ROW EXECUTE FUNCTION before_financing_change();

CREATE FUNCTION before_financing_instalment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE f financings; e journal_entries;
BEGIN
  SELECT * INTO f FROM financings WHERE id = coalesce(NEW.financing_id, OLD.financing_id);
  IF f.id IS NULL THEN RAISE EXCEPTION 'That financing does not exist.'; END IF;
  IF TG_OP = 'DELETE' THEN
    IF f.status <> 'draft' THEN RAISE EXCEPTION 'The schedule of a financing that has started is never deleted.'; END IF;
    RETURN OLD;
  END IF;
  IF NEW.company_id <> f.company_id THEN RAISE EXCEPTION 'That belongs to a different company.'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF f.status <> 'draft' THEN RAISE EXCEPTION 'The schedule of a financing that has started does not change.'; END IF;
    IF NEW.entry_id IS NOT NULL THEN RAISE EXCEPTION 'An instalment is paid after the financing has started.'; END IF;
    RETURN NEW;
  END IF;
  IF f.status = 'draft' THEN
    IF NEW.entry_id IS NOT NULL THEN RAISE EXCEPTION 'An instalment is paid after the financing has started.'; END IF;
    RETURN NEW;
  END IF;
  -- started: only the payment can change
  IF (NEW.id, NEW.company_id, NEW.financing_id, NEW.no, NEW.due_date, NEW.payment, NEW.interest, NEW.principal, NEW.balance)
     IS DISTINCT FROM (OLD.id, OLD.company_id, OLD.financing_id, OLD.no, OLD.due_date, OLD.payment, OLD.interest, OLD.principal, OLD.balance) THEN
    RAISE EXCEPTION 'The schedule of a financing that has started does not change.';
  END IF;
  IF NEW.entry_id IS DISTINCT FROM OLD.entry_id THEN
    IF NEW.entry_id IS NULL THEN RAISE EXCEPTION 'A payment is undone by reversing its entry in the Journal.'; END IF;
    IF OLD.entry_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id = OLD.entry_id) THEN
      RAISE EXCEPTION 'This instalment is already paid.';
    END IF;
    SELECT * INTO e FROM journal_entries WHERE id = NEW.entry_id;
    IF e.id IS NULL OR e.company_id <> NEW.company_id OR e.source_type IS DISTINCT FROM 'financing_payment' OR e.source_id IS DISTINCT FROM NEW.id THEN
      RAISE EXCEPTION 'An instalment is paid by its own entry.';
    END IF;
    IF EXISTS (SELECT 1 FROM financing_instalments p WHERE p.financing_id = NEW.financing_id AND p.no < NEW.no
                 AND (p.entry_id IS NULL OR EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id = p.entry_id))) THEN
      RAISE EXCEPTION 'Pay the earlier instalments first.';
    END IF;
    NEW.paid_by := coalesce(NEW.paid_by, app_user_id());
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER financing_instalments_before_change BEFORE INSERT OR UPDATE OR DELETE ON financing_instalments FOR EACH ROW EXECUTE FUNCTION before_financing_instalment();

CREATE TRIGGER financings_audit             AFTER INSERT OR UPDATE OR DELETE ON financings             FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER financing_instalments_audit  AFTER INSERT OR UPDATE OR DELETE ON financing_instalments  FOR EACH ROW EXECUTE FUNCTION audit_row();

-- Row-level security: members read; the posting titles write
ALTER TABLE financings ENABLE ROW LEVEL SECURITY;
CREATE POLICY financings_read   ON financings FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY financings_insert ON financings FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY financings_update ON financings FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY financings_delete ON financings FOR DELETE USING (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE, DELETE ON financings TO nusuh_app;

ALTER TABLE financing_instalments ENABLE ROW LEVEL SECURITY;
CREATE POLICY financing_instalments_read   ON financing_instalments FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY financing_instalments_insert ON financing_instalments FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY financing_instalments_update ON financing_instalments FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY financing_instalments_delete ON financing_instalments FOR DELETE USING (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE, DELETE ON financing_instalments TO nusuh_app;
