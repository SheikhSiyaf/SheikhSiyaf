-- 0102 Manpower rental, step M5: month-end accruals posted to the ledger, and pass-through charges billed to the customer.
-- (1) manpower_accruals: one row per company, month and kind. Each is posted once; posted entries are never edited.
--       leave:    Dr 5225 Leave accrual expense / Cr 2240 Leave provision (the days earned in the month x the daily wage)
--       unbilled: Dr 1170 Unbilled revenue / Cr 4110 Manpower rental revenue for approved work not yet on a posted invoice, reversed on the
--                 first day of the next month (the invoice then carries the revenue)
--       labour:   Dr 5010 Direct labour cost / Cr 5200 Salaries, and Dr 5215 / Cr 5210 for the employer's insurance, for the posted payroll of
--                 workers who were on an assignment that month
-- (2) manpower_charges: a cost that the customer agreed to pay on top (mobilisation, uniform, visas...). Only on a contract that allows it.
--     A billable charge goes into the customer's draft invoice (with its mark-up) as a line on account 4120 Recharge income; an absorbed one stays a cost.

CREATE TABLE manpower_accruals (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id),
  month              date NOT NULL CHECK (month = date_trunc('month', month)::date),
  kind               text NOT NULL CHECK (kind IN ('leave', 'unbilled', 'labour')),
  amount             numeric(18,2) NOT NULL CHECK (amount >= 0),
  entry_id           uuid REFERENCES journal_entries(id),            -- null when there was nothing to post
  reversal_entry_id  uuid REFERENCES journal_entries(id),
  created_by         uuid REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, month, kind)
);

CREATE TABLE manpower_charges (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq             bigint GENERATED ALWAYS AS IDENTITY,
  company_id      uuid NOT NULL REFERENCES companies(id),
  contract_id     uuid NOT NULL REFERENCES manpower_contracts(id),
  customer_id     uuid NOT NULL REFERENCES contacts(id),
  worker_id       uuid REFERENCES contacts(id),
  charge_type_id  uuid NOT NULL REFERENCES manpower_charge_types(id),
  charge_date     date NOT NULL,
  description     text,
  cost            numeric(18,2) NOT NULL CHECK (cost > 0),
  markup_pct      numeric(6,2) NOT NULL DEFAULT 0 CHECK (markup_pct >= 0),   -- the type's mark-up when the charge was made
  billable        boolean NOT NULL,                                          -- the type's choice when the charge was made
  billed_amount   numeric(18,2) NOT NULL CHECK (billed_amount >= 0),         -- what the customer is charged (0 when absorbed)
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'billed', 'absorbed', 'cancelled')),
  document_id     uuid REFERENCES documents(id) ON DELETE SET NULL,
  created_by      uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'billed') = (document_id IS NOT NULL) OR status = 'cancelled')
);
CREATE INDEX manpower_charges_customer ON manpower_charges (company_id, customer_id, charge_date);

CREATE FUNCTION before_manpower_charge() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE k manpower_contracts;
BEGIN
  SELECT * INTO k FROM manpower_contracts WHERE id = NEW.contract_id;
  IF k.company_id <> NEW.company_id THEN RAISE EXCEPTION 'The contract belongs to another company.'; END IF;
  IF NOT k.pass_through THEN RAISE EXCEPTION 'This customer has not agreed to pass-through charges on this contract.'; END IF;
  IF NEW.customer_id <> k.customer_id THEN RAISE EXCEPTION 'The charge goes to the contract''s customer.'; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IN ('billed', 'absorbed') AND (NEW.cost <> OLD.cost OR NEW.billed_amount <> OLD.billed_amount OR NEW.contract_id <> OLD.contract_id) THEN
    RAISE EXCEPTION 'A charge that has been billed does not change.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER manpower_charges_rules BEFORE INSERT OR UPDATE ON manpower_charges FOR EACH ROW EXECUTE FUNCTION before_manpower_charge();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['manpower_accruals', 'manpower_charges'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_update', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO nusuh_app', t);
  END LOOP;
END $$;
