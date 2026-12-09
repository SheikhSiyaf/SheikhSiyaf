-- 0138 HR: contract leave and air-ticket terms, leave and air-ticket provisions booked by payroll, and the vacation record.
-- Contract terms (employee_profiles): a vacation every N months of D days, an air ticket worth A every M months. The law is the floor and is
-- enforced here: 21 days a year (D * 12 >= 21 * N). An employee without terms has no leave or ticket provision, so books already posted do not move.
-- Payroll books each person's provision as target minus held (the same way end-of-service works) and never puts it on the payslip or in the bank file.

ALTER TABLE employee_profiles
  ADD COLUMN leave_cycle_months  integer CHECK (leave_cycle_months BETWEEN 6 AND 60),
  ADD COLUMN leave_cycle_days    integer CHECK (leave_cycle_days BETWEEN 1 AND 120),
  ADD COLUMN ticket_cycle_months integer CHECK (ticket_cycle_months BETWEEN 6 AND 60),
  ADD COLUMN ticket_amount       numeric(18,2) NOT NULL DEFAULT 0 CHECK (ticket_amount >= 0),
  ADD CONSTRAINT employee_profiles_leave_terms CHECK ((leave_cycle_months IS NULL) = (leave_cycle_days IS NULL)
    AND (leave_cycle_days IS NULL OR leave_cycle_days * 12 >= 21 * leave_cycle_months)),
  ADD CONSTRAINT employee_profiles_ticket_terms CHECK (ticket_amount = 0 OR ticket_cycle_months IS NOT NULL);

-- What payroll booked for the month, per person. Signed: a negative number releases provision (leave taken, a bigger or smaller wage).
-- They are not part of gross or net, so the payslip and the bank file never see them.
ALTER TABLE payroll_lines
  ADD COLUMN leave_accrual  numeric(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN ticket_accrual numeric(18,2) NOT NULL DEFAULT 0;

-- Accounts: every company's chart gets them (new companies from the chart template). A code that already exists is left as it is.
-- 2240 and 5225 are the accounts the Manpower module already uses for its own leave accrual, so they keep one meaning.
CREATE FUNCTION add_hr_provision_accounts(p_company uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO accounts (company_id, code, name, name_ar, type, cost_centre_required)
  SELECT p_company, v.code, v.name, v.name_ar, v.type::account_type, false
  FROM (VALUES
    ('2240', 'Leave provision',        'مخصص الإجازات',             'liability'),
    ('2245', 'Air ticket provision',   'مخصص تذاكر السفر',          'liability'),
    ('5225', 'Leave accrual expense',  'مصروف مخصص الإجازات',       'expense'),
    ('5226', 'Air ticket expense',     'مصروف تذاكر السفر',         'expense')
  ) v(code, name, name_ar, type)
  ON CONFLICT (company_id, code) DO NOTHING
$$;
REVOKE ALL ON FUNCTION add_hr_provision_accounts(uuid) FROM PUBLIC;
SELECT add_hr_provision_accounts(id) FROM companies;

-- Vacations: a vacation taken (its leave request is approved at the same time) and the air ticket bought for it. Never edited.
CREATE TABLE employee_vacations (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies(id),
  contact_id            uuid NOT NULL REFERENCES contacts(id),
  leave_id              uuid NOT NULL UNIQUE REFERENCES leave_requests(id),
  start_date            date NOT NULL,
  end_date              date NOT NULL,
  days                  integer NOT NULL CHECK (days > 0),
  ticket_cost           numeric(18,2) NOT NULL DEFAULT 0 CHECK (ticket_cost >= 0),
  ticket_from_provision numeric(18,2) NOT NULL DEFAULT 0 CHECK (ticket_from_provision >= 0 AND ticket_from_provision <= ticket_cost),
  paid_from             uuid REFERENCES accounts(id),
  entry_id              uuid REFERENCES journal_entries(id),
  created_by            uuid REFERENCES users(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date AND days = end_date - start_date + 1),
  CHECK ((ticket_cost = 0) = (entry_id IS NULL))
);
CREATE INDEX employee_vacations_employee ON employee_vacations (company_id, contact_id, start_date);

CREATE FUNCTION before_employee_vacation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'A vacation record is never changed or removed.'; END IF;
  IF NOT is_company_employee(NEW.company_id, NEW.contact_id) THEN RAISE EXCEPTION 'Choose an employee of this company.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM leave_requests l WHERE l.id = NEW.leave_id AND l.company_id = NEW.company_id AND l.contact_id = NEW.contact_id
                 AND l.kind = 'annual' AND l.status = 'approved' AND l.start_date = NEW.start_date AND l.end_date = NEW.end_date) THEN
    RAISE EXCEPTION 'A vacation belongs to an approved annual leave for the same days.';
  END IF;
  IF app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER employee_vacations_before BEFORE INSERT OR UPDATE OR DELETE ON employee_vacations FOR EACH ROW EXECUTE FUNCTION before_employee_vacation();
CREATE TRIGGER employee_vacations_audit AFTER INSERT ON employee_vacations FOR EACH ROW EXECUTE FUNCTION audit_row();

ALTER TABLE employee_vacations ENABLE ROW LEVEL SECURITY;
CREATE POLICY employee_vacations_read ON employee_vacations FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY employee_vacations_insert ON employee_vacations FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT ON employee_vacations TO nusuh_app;

-- The employee's own page shows the same leave balance as HR: the peek function now also hands over the contract terms.
DO $$
DECLARE def text; fixed text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'employee_link_peek';
  fixed := replace(def, '''annualLeaveDays'', p.annual_leave_days,', '''annualLeaveDays'', p.annual_leave_days, ''leaveCycleMonths'', p.leave_cycle_months, ''leaveCycleDays'', p.leave_cycle_days,');
  IF fixed = def THEN RAISE EXCEPTION 'employee_link_peek was not changed'; END IF;
  EXECUTE fixed;
END $$;
