-- 0101 Manpower rental, step M4: advance salary. Separate from the existing employee loans and beside them.
-- A request is approved by someone with the approval right (never the person who asked), paid by bank or cash (Dr 1155 Employee salary advances,
-- Cr bank or cash), and recovered by the HRM payroll run (a new "advance" deduction on each payroll line, Cr 1155 when the payroll is posted).
-- A signed request (a PDF or picture) is kept with each advance and must be attached before it is paid.

CREATE TABLE manpower_advances (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  contact_id       uuid NOT NULL REFERENCES contacts(id),          -- the worker (an HRM employee)
  number           text NOT NULL,
  requested_on     date NOT NULL,
  amount           numeric(18,2) NOT NULL CHECK (amount > 0),
  reason           text,
  status           text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected', 'paid', 'cleared', 'cancelled')),
  plan_kind        text NOT NULL CHECK (plan_kind IN ('fixed', 'percent')),
  plan_value       numeric(18,2) NOT NULL CHECK (plan_value > 0),  -- a fixed amount a month, or a percentage of net pay
  override_reason  text,                                           -- why a new advance was allowed while an earlier one is unpaid
  consent_name     text NOT NULL CHECK (btrim(consent_name) <> ''),
  consent_on       date NOT NULL,
  requested_by     uuid NOT NULL REFERENCES users(id),
  decided_by       uuid REFERENCES users(id),
  decided_at       timestamptz,
  rejection_reason text,
  paid_on          date,
  paid_from        uuid REFERENCES accounts(id),
  payment_entry_id uuid UNIQUE REFERENCES journal_entries(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number),
  CHECK (plan_kind = 'fixed' OR plan_value <= 100),
  CHECK ((status IN ('paid', 'cleared')) = (payment_entry_id IS NOT NULL)),
  CHECK (status NOT IN ('approved', 'rejected', 'paid', 'cleared') OR decided_by IS NOT NULL),
  CHECK (decided_by IS NULL OR decided_by <> requested_by)          -- nobody approves their own request
);
CREATE INDEX manpower_advances_worker ON manpower_advances (contact_id, status);

CREATE TABLE manpower_advance_files (                                -- the signed request: the picture or PDF itself, never copied into the audit log
  advance_id    uuid PRIMARY KEY REFERENCES manpower_advances(id),
  company_id    uuid NOT NULL REFERENCES companies(id),
  file_name     text NOT NULL,
  content_type  text NOT NULL CHECK (content_type IN ('application/pdf', 'image/png', 'image/jpeg')),
  bytes         bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 2000000),
  uploaded_by   uuid REFERENCES users(id),
  uploaded_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE manpower_advance_recoveries (                           -- what has been taken back, from a posted payroll or the final settlement
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  advance_id    uuid NOT NULL REFERENCES manpower_advances(id),
  run_id        uuid REFERENCES payroll_runs(id),
  settlement_id uuid REFERENCES eos_settlements(id),
  month         date NOT NULL,
  amount        numeric(18,2) NOT NULL CHECK (amount > 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((run_id IS NULL) <> (settlement_id IS NULL)),
  UNIQUE (advance_id, run_id)
);

CREATE FUNCTION before_manpower_advance() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM employee_profiles p WHERE p.contact_id = NEW.contact_id AND p.company_id = NEW.company_id) THEN RAISE EXCEPTION 'The worker must be an employee in HRM first.'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.amount <> OLD.amount OR NEW.contact_id <> OLD.contact_id OR NEW.company_id <> OLD.company_id THEN
      IF OLD.status <> 'requested' THEN RAISE EXCEPTION 'An advance that has been decided does not change.'; END IF;
    END IF;
    IF OLD.status IN ('paid', 'cleared') AND (NEW.paid_on IS DISTINCT FROM OLD.paid_on OR NEW.payment_entry_id IS DISTINCT FROM OLD.payment_entry_id) THEN
      RAISE EXCEPTION 'A paid advance does not change.';
    END IF;
    IF OLD.status IN ('rejected', 'cancelled', 'cleared') AND NEW.status <> OLD.status THEN RAISE EXCEPTION 'This advance is closed.'; END IF;
    IF NOT ((OLD.status, NEW.status) IN (('requested', 'approved'), ('requested', 'rejected'), ('requested', 'cancelled'), ('approved', 'paid'), ('approved', 'cancelled'), ('paid', 'cleared'))) AND NEW.status <> OLD.status THEN
      RAISE EXCEPTION 'A % advance cannot become %.', OLD.status, NEW.status;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER manpower_advances_rules BEFORE INSERT OR UPDATE ON manpower_advances FOR EACH ROW EXECUTE FUNCTION before_manpower_advance();

-- the payroll run and the final settlement carry the recovery
ALTER TABLE payroll_lines ADD COLUMN advance numeric(18,2) NOT NULL DEFAULT 0 CHECK (advance >= 0);
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'payroll_lines'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%net = (%' LOOP
    EXECUTE format('ALTER TABLE payroll_lines DROP CONSTRAINT %I', c.conname);
  END LOOP;
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'eos_settlements'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%total_due =%' LOOP
    EXECUTE format('ALTER TABLE eos_settlements DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE payroll_lines ADD CONSTRAINT payroll_lines_net_sum_check CHECK (net = gross - absence - sick - insurance_employee - loan - advance - other_deductions);
ALTER TABLE eos_settlements ADD COLUMN advance_recovered numeric(18,2) NOT NULL DEFAULT 0 CHECK (advance_recovered >= 0);
ALTER TABLE eos_settlements ADD CONSTRAINT eos_settlements_total_due_check CHECK (total_due = eos_amount + leave_pay - loan_recovered - advance_recovered);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['manpower_advances', 'manpower_advance_files', 'manpower_advance_recoveries'] LOOP
    IF t <> 'manpower_advance_files' THEN EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t); END IF;
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_update', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO nusuh_app', t);
  END LOOP;
END $$;
