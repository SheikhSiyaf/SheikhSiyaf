-- Logistics, step L5: international transport (zero-rated, chosen by the accountant), an optional link from a driver to an employee, storage billing by the
-- square metre for warehousing customers (3PL), and the trip sheet. Logistics stays on its own: nothing here needs Inventory, HRM, CRM or Assets to be switched on.

-- ---------------------------------------------------------------------------
-- 1. International transport. A job is marked international; the invoice made from it is zero-rated with the reason on the document itself, so the
--    company-wide default reason (export of goods) is not used for it. Which jobs qualify is the accountant's decision, never automatic.
-- ---------------------------------------------------------------------------
ALTER TABLE logistics_jobs ADD COLUMN international boolean NOT NULL DEFAULT false;
ALTER TABLE documents ADD COLUMN zero_reason_code text, ADD COLUMN zero_reason text;
ALTER TABLE documents ADD CONSTRAINT documents_zero_reason_pair CHECK ((zero_reason_code IS NULL) = (zero_reason IS NULL));

-- ---------------------------------------------------------------------------
-- 2. A driver may be linked to an employee (an employee is a contact with a profile). Pay stays in payroll; the link only saves typing the same person twice.
-- ---------------------------------------------------------------------------
ALTER TABLE logistics_drivers ADD COLUMN employee_contact_id uuid REFERENCES contacts(id);
CREATE UNIQUE INDEX logistics_drivers_employee ON logistics_drivers (company_id, employee_contact_id) WHERE employee_contact_id IS NOT NULL;
CREATE FUNCTION logistics_driver_employee() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.employee_contact_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM employee_profiles p WHERE p.contact_id = NEW.employee_contact_id AND p.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'Choose an employee of this company.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER logistics_drivers_employee BEFORE INSERT OR UPDATE ON logistics_drivers FOR EACH ROW EXECUTE FUNCTION logistics_driver_employee();

-- ---------------------------------------------------------------------------
-- 3. Storage by the square metre. A contract says who stores how many sqm at what monthly rate; a bill row records what one month (or part of a month)
--    came to, the sqm and rate used then, and the invoice it went on. A month is billed once (unique), and a billed row never changes.
-- ---------------------------------------------------------------------------
CREATE TABLE logistics_storage_contracts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  customer_id  uuid NOT NULL REFERENCES contacts(id),
  name         text NOT NULL CHECK (btrim(name) <> ''),
  name_ar      text,
  sqm          numeric(12,2) NOT NULL CHECK (sqm > 0),
  rate_per_sqm numeric(18,2) NOT NULL CHECK (rate_per_sqm >= 0),
  vat_code     text NOT NULL DEFAULT 'standard' CHECK (vat_code IN ('standard', 'zero', 'exempt', 'out_of_scope')),
  start_date   date NOT NULL,
  end_date     date,
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  notes        text,
  created_by   uuid NOT NULL REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  CHECK (end_date IS NULL OR end_date >= start_date)
);
CREATE TABLE logistics_storage_bills (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  contract_id  uuid NOT NULL,
  period_start date NOT NULL,
  period_end   date NOT NULL,
  days         int  NOT NULL CHECK (days BETWEEN 1 AND 31),
  sqm          numeric(12,2) NOT NULL,
  rate_per_sqm numeric(18,2) NOT NULL,
  amount       numeric(18,2) NOT NULL CHECK (amount >= 0),
  document_id  uuid NOT NULL REFERENCES documents(id),
  created_by   uuid NOT NULL REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (contract_id, period_start),
  FOREIGN KEY (company_id, contract_id) REFERENCES logistics_storage_contracts (company_id, id),
  CHECK (period_end >= period_start)
);
CREATE FUNCTION logistics_storage_customer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = NEW.customer_id AND c.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'The customer belongs to another company.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER logistics_storage_contracts_company BEFORE INSERT OR UPDATE ON logistics_storage_contracts FOR EACH ROW EXECUTE FUNCTION logistics_storage_customer();
CREATE FUNCTION before_logistics_storage_bill_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'A billed storage month cannot be changed.' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER logistics_storage_bills_fixed BEFORE UPDATE ON logistics_storage_bills FOR EACH ROW EXECUTE FUNCTION before_logistics_storage_bill_change();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['logistics_storage_contracts', 'logistics_storage_bills'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_insert', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO nusuh_app', t);
  END LOOP;
  CREATE POLICY logistics_storage_contracts_update ON logistics_storage_contracts FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
  GRANT UPDATE ON logistics_storage_contracts TO nusuh_app;
END $$;

-- the Storage revenue account (4140), added to a company's chart while it has the module, like the other Logistics accounts
CREATE OR REPLACE FUNCTION add_logistics_accounts(p_company uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO accounts (company_id, code, name, name_ar, type, cost_centre_required)
  SELECT p_company, v.code, v.name, v.name_ar, v.type::account_type, v.cc
  FROM (VALUES
    ('4130', 'Freight revenue',                   'إيرادات الشحن',                 'income',  false),
    ('4140', 'Storage revenue',                   'إيرادات التخزين',                'income',  false),
    ('5310', 'Vehicle fuel',                      'وقود المركبات',                  'expense', true),
    ('5320', 'Vehicle maintenance and tyres',     'صيانة المركبات والإطارات',        'expense', true),
    ('5330', 'Tolls and permits',                 'الرسوم والتصاريح',               'expense', true),
    ('5340', 'Driver trip allowances',            'بدلات رحلات السائقين',            'expense', true),
    ('5350', 'Subcontracted freight cost',        'تكلفة الشحن من الباطن',          'expense', true)
  ) v(code, name, name_ar, type, cc)
  WHERE EXISTS (SELECT 1 FROM companies c WHERE c.id = p_company AND 'Logistics' = ANY (c.modules))
  ON CONFLICT (company_id, code) DO NOTHING
$$;
SELECT add_logistics_accounts(id) FROM companies WHERE 'Logistics' = ANY (modules);
