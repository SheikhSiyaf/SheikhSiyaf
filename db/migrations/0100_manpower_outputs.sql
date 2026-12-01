-- 0100 Manpower rental, step M3: what an approved timesheet creates, once.
--  (1) the worker's PAYROLL INPUT, picked up by the existing HRM payroll run (overtime hours and unpaid days), and a PAYROLL ADJUSTMENT when
--      the hours change after that month's payroll was posted (applied in the next payroll run, never by editing a posted one);
--  (2) the customer's INVOICE LINES, inside one draft invoice per customer and billing period (an ordinary draft in Sales); if the invoice was
--      already posted, a draft CREDIT NOTE for just those lines instead of an edit.
-- Both are linked to the timesheet. A timesheet has at most one live payroll input and one live set of lines per billing period.

CREATE TABLE manpower_payroll_inputs (
  timesheet_id   uuid PRIMARY KEY REFERENCES manpower_timesheets(id),
  company_id     uuid NOT NULL REFERENCES companies(id),
  contact_id     uuid NOT NULL REFERENCES contacts(id),      -- the worker (an HRM employee)
  month          date NOT NULL CHECK (month = date_trunc('month', month)::date),
  regular_hours  numeric(8,2) NOT NULL DEFAULT 0 CHECK (regular_hours >= 0),
  extra_hours    numeric(8,2) NOT NULL DEFAULT 0 CHECK (extra_hours >= 0),     -- overtime, rest-day and public-holiday hours: paid by the payroll engine's overtime rule
  unpaid_days    int NOT NULL DEFAULT 0 CHECK (unpaid_days >= 0),              -- unpaid leave and absence, in whole days
  sick_hours     numeric(8,2) NOT NULL DEFAULT 0 CHECK (sick_hours >= 0),      -- shown only: sick pay follows the HRM leave records
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'withdrawn')),
  late           boolean NOT NULL DEFAULT false,             -- approved after that month's payroll was posted: it went in as an adjustment instead
  created_at     timestamptz NOT NULL DEFAULT now(),
  withdrawn_at   timestamptz
);
CREATE INDEX manpower_payroll_inputs_pick ON manpower_payroll_inputs (contact_id, month) WHERE status = 'active' AND NOT late;

CREATE TABLE manpower_payroll_adjustments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  contact_id     uuid NOT NULL REFERENCES contacts(id),
  timesheet_id   uuid REFERENCES manpower_timesheets(id),
  month          date NOT NULL,                              -- the month the hours belong to
  amount         numeric(18,2) NOT NULL CHECK (amount <> 0), -- positive: pay more; negative: take back
  note           text NOT NULL,
  draft_run_id   uuid REFERENCES payroll_runs(id) ON DELETE SET NULL,   -- the draft payroll it is currently counted in
  applied_run_id uuid REFERENCES payroll_runs(id),                       -- the payroll that was posted with it: then it never changes
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX manpower_payroll_adjustments_open ON manpower_payroll_adjustments (contact_id) WHERE applied_run_id IS NULL;

CREATE TABLE manpower_invoice_lines (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq            bigint GENERATED ALWAYS AS IDENTITY,       -- the order the lines were made in, so an invoice always reads the same
  company_id     uuid NOT NULL REFERENCES companies(id),
  timesheet_id   uuid NOT NULL REFERENCES manpower_timesheets(id),
  customer_id    uuid NOT NULL REFERENCES contacts(id),
  contract_id    uuid NOT NULL REFERENCES manpower_contracts(id),
  period_from    date NOT NULL,
  period_to      date NOT NULL,
  line_kind      text NOT NULL CHECK (line_kind IN ('regular', 'overtime', 'restDay', 'holiday', 'minimum')),
  description    text NOT NULL,
  quantity       numeric(14,3) NOT NULL CHECK (quantity > 0),
  unit_price     numeric(18,2) NOT NULL CHECK (unit_price >= 0),
  document_id    uuid REFERENCES documents(id) ON DELETE SET NULL,      -- the invoice it sits in
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed', 'credited')),
  credit_document_id uuid REFERENCES documents(id) ON DELETE SET NULL,  -- the credit note, when the invoice had been posted
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (period_to >= period_from)
);
-- once only: a timesheet has one live line of each kind per billing period
CREATE UNIQUE INDEX manpower_invoice_lines_once ON manpower_invoice_lines (timesheet_id, period_from, line_kind) WHERE status = 'active';
CREATE INDEX manpower_invoice_lines_customer ON manpower_invoice_lines (company_id, customer_id, period_from) WHERE status = 'active';

CREATE FUNCTION before_manpower_output() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM manpower_timesheets t WHERE t.id = NEW.timesheet_id AND t.company_id = NEW.company_id) AND NEW.timesheet_id IS NOT NULL THEN
    RAISE EXCEPTION 'The timesheet belongs to another company.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER manpower_payroll_inputs_rules BEFORE INSERT OR UPDATE ON manpower_payroll_inputs FOR EACH ROW EXECUTE FUNCTION before_manpower_output();
CREATE TRIGGER manpower_invoice_lines_rules BEFORE INSERT OR UPDATE ON manpower_invoice_lines FOR EACH ROW EXECUTE FUNCTION before_manpower_output();
CREATE TRIGGER manpower_payroll_adjustments_rules BEFORE INSERT OR UPDATE ON manpower_payroll_adjustments FOR EACH ROW EXECUTE FUNCTION before_manpower_output();

-- an applied adjustment (counted in a posted payroll) never changes
CREATE FUNCTION before_manpower_adjustment_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.applied_run_id IS NOT NULL THEN RAISE EXCEPTION 'An adjustment counted in a posted payroll is never changed or removed.'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.applied_run_id IS NOT NULL AND (NEW.amount <> OLD.amount OR NEW.applied_run_id IS DISTINCT FROM OLD.applied_run_id OR NEW.contact_id <> OLD.contact_id) THEN
    RAISE EXCEPTION 'An adjustment counted in a posted payroll is never changed or removed.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER manpower_payroll_adjustments_final BEFORE UPDATE OR DELETE ON manpower_payroll_adjustments FOR EACH ROW EXECUTE FUNCTION before_manpower_adjustment_change();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['manpower_payroll_inputs', 'manpower_payroll_adjustments', 'manpower_invoice_lines'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_update', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO nusuh_app', t);
  END LOOP;
END $$;
CREATE POLICY manpower_payroll_adjustments_delete ON manpower_payroll_adjustments FOR DELETE USING (app_has_role(company_id, posting_roles()));
GRANT DELETE ON manpower_payroll_adjustments TO nusuh_app;
