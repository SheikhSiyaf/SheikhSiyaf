-- 0118 Staff asset register and staff costs (HRM).
--   hr_assets: things handed to an employee (laptop, phone, vehicle, tools, uniform). Returning sets returned_on; rows are never deleted.
--   hr_staff_costs: what the company paid to employ someone (Iqama fee, work permit, visa, ticket, insurance, training). recover_months says over how
--   many months the company would claim it back if the person leaves early (straight line); 0 = not claimable. A cost is voided, never deleted.
-- These are records for HR. Nothing here posts to the ledger or touches pay or the final settlement; the actual expense is booked the usual way.
CREATE TABLE hr_assets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  employee_id uuid NOT NULL REFERENCES contacts(id),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  category    text NOT NULL CHECK (category IN ('laptop', 'phone', 'vehicle', 'tools', 'uniform', 'card_keys', 'other')),
  serial_no   text CHECK (serial_no IS NULL OR length(serial_no) <= 60),
  value       numeric(18,2) NOT NULL DEFAULT 0 CHECK (value >= 0),
  issued_on   date NOT NULL,
  returned_on date,
  note        text CHECK (note IS NULL OR length(note) <= 300),
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (returned_on IS NULL OR returned_on >= issued_on)
);
CREATE INDEX hr_assets_employee ON hr_assets (company_id, employee_id);

CREATE TABLE hr_staff_costs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  employee_id    uuid NOT NULL REFERENCES contacts(id),
  kind           text NOT NULL CHECK (kind IN ('iqama_fee', 'work_permit', 'visa', 'ticket', 'insurance', 'training', 'relocation', 'other')),
  cost_date      date NOT NULL,
  amount         numeric(18,2) NOT NULL CHECK (amount > 0),
  description    text CHECK (description IS NULL OR length(description) <= 200),
  recover_months integer NOT NULL DEFAULT 0 CHECK (recover_months BETWEEN 0 AND 120),
  voided_at      timestamptz,
  void_reason    text CHECK (void_reason IS NULL OR length(void_reason) <= 200),
  created_by     uuid REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hr_staff_costs_employee ON hr_staff_costs (company_id, employee_id);

CREATE FUNCTION before_hr_staff_record() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = NEW.employee_id AND c.company_id = NEW.company_id AND c.is_employee) THEN
    RAISE EXCEPTION 'Choose an employee of this company.';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.company_id <> OLD.company_id OR NEW.employee_id <> OLD.employee_id THEN RAISE EXCEPTION 'That stays with its company and employee.'; END IF;
    IF TG_TABLE_NAME = 'hr_staff_costs' THEN
      IF OLD.voided_at IS NOT NULL THEN RAISE EXCEPTION 'A voided cost is never changed.'; END IF;
      IF (NEW.kind, NEW.cost_date, NEW.amount) IS DISTINCT FROM (OLD.kind, OLD.cost_date, OLD.amount) THEN RAISE EXCEPTION 'A cost is not edited; void it and enter it again.'; END IF;
    END IF;
  ELSIF app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hr_assets_before BEFORE INSERT OR UPDATE ON hr_assets FOR EACH ROW EXECUTE FUNCTION before_hr_staff_record();
CREATE TRIGGER hr_staff_costs_before BEFORE INSERT OR UPDATE ON hr_staff_costs FOR EACH ROW EXECUTE FUNCTION before_hr_staff_record();
CREATE TRIGGER hr_assets_audit AFTER INSERT OR UPDATE ON hr_assets FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER hr_staff_costs_audit AFTER INSERT OR UPDATE ON hr_staff_costs FOR EACH ROW EXECUTE FUNCTION audit_row();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hr_assets', 'hr_staff_costs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_update', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO nusuh_app', t);
  END LOOP;
END $$;
