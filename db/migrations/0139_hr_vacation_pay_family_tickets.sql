-- 0139 HR: the vacation pays out of the leave provision and stops the salary for its days; the air ticket can include family members.
-- A recorded vacation now carries the vacation pay (days x a day's pay) paid at the start, with how much of it came from the leave provision.
-- Payroll takes the vacation days off the month's salary (salary starts again on the return day) and keeps the number of days on the line.
-- Family: the contract may include tickets for family members; each member has their own ticket value, and the provision uses the total.

ALTER TABLE employee_profiles ADD COLUMN ticket_family boolean NOT NULL DEFAULT false;

CREATE TABLE employee_family_tickets (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  contact_id    uuid NOT NULL REFERENCES contacts(id),
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  relation      text NOT NULL CHECK (relation IN ('spouse', 'child', 'parent', 'other')),
  ticket_amount numeric(18,2) NOT NULL CHECK (ticket_amount >= 0),
  position      integer NOT NULL DEFAULT 0,             -- the order they were entered in
  created_by    uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX employee_family_tickets_employee ON employee_family_tickets (company_id, contact_id);

CREATE FUNCTION before_family_ticket() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NOT is_company_employee(NEW.company_id, NEW.contact_id) THEN RAISE EXCEPTION 'Choose an employee of this company.'; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.company_id <> OLD.company_id OR NEW.contact_id <> OLD.contact_id) THEN RAISE EXCEPTION 'A family member stays with their employee.'; END IF;
  IF TG_OP = 'INSERT' AND app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER employee_family_tickets_before BEFORE INSERT OR UPDATE OR DELETE ON employee_family_tickets FOR EACH ROW EXECUTE FUNCTION before_family_ticket();
CREATE TRIGGER employee_family_tickets_audit AFTER INSERT OR UPDATE OR DELETE ON employee_family_tickets FOR EACH ROW EXECUTE FUNCTION audit_row();

ALTER TABLE employee_family_tickets ENABLE ROW LEVEL SECURITY;
CREATE POLICY employee_family_tickets_read ON employee_family_tickets FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY employee_family_tickets_insert ON employee_family_tickets FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY employee_family_tickets_update ON employee_family_tickets FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY employee_family_tickets_delete ON employee_family_tickets FOR DELETE USING (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE, DELETE ON employee_family_tickets TO nusuh_app;

-- the vacation pay paid when the vacation is recorded, and how much of it came from the leave provision
ALTER TABLE employee_vacations
  ADD COLUMN vacation_pay        numeric(18,2) NOT NULL DEFAULT 0 CHECK (vacation_pay >= 0),
  ADD COLUMN pay_from_provision  numeric(18,2) NOT NULL DEFAULT 0 CHECK (pay_from_provision >= 0),
  ADD CONSTRAINT employee_vacations_pay_provision CHECK (pay_from_provision <= vacation_pay);
-- an entry exists exactly when something was paid
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint WHERE conrelid = 'employee_vacations'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%entry_id IS NULL%';
  IF c IS NULL THEN RAISE EXCEPTION 'employee_vacations entry check not found'; END IF;
  EXECUTE format('ALTER TABLE employee_vacations DROP CONSTRAINT %I', c);
END $$;
ALTER TABLE employee_vacations ADD CONSTRAINT employee_vacations_entry CHECK (((ticket_cost + vacation_pay) = 0) = (entry_id IS NULL));

-- the days of recorded vacation in the month, kept on the payroll line (informational: the salary for them is already taken off in `absence`)
ALTER TABLE payroll_lines ADD COLUMN vacation_days integer NOT NULL DEFAULT 0 CHECK (vacation_days >= 0);
