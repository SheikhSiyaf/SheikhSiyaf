-- 0098 Manpower rental, step M1: the module, its accounts, the rules, contracts with rate cards, assignments, charge types.
-- Manpower is an OPTIONAL MODULE. A company that does not have it gets none of its accounts (no 4110, no 1155, ...); when the module is switched
-- on the accounts are added to that company's chart, and they stay (a posted account is never removed).
-- Workers are HRM employees (contacts + employee_profiles) and customers are existing contacts: nothing is duplicated.
-- Pay data is kept in its own table (manpower_assignment_pay) so the API can hide it from people without HRM access.

-- ---------------------------------------------------------------------------
-- The module: the list of modules, role keys, pricing and order lists. Each function that spells the list out is rewritten from its own
-- current definition, so nothing else in it changes.
-- ---------------------------------------------------------------------------
ALTER TABLE companies DROP CONSTRAINT companies_modules_check;
ALTER TABLE companies ADD CONSTRAINT companies_modules_check
  CHECK (modules <@ ARRAY['Inventory', 'Restaurant', 'Assets', 'Projects', 'HRM', 'CRM', 'Rentals', 'Rooms', 'Manpower']);

DO $$
DECLARE f record; def text; fixed text;
BEGIN
  FOR f IN SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.prokind = 'f'
             AND (pg_get_functiondef(p.oid) LIKE '%''Projects'', ''HRM'', ''CRM'')%' OR pg_get_functiondef(p.oid) LIKE '%''Projects'', ''HRM'', ''CRM'']%'
               OR pg_get_functiondef(p.oid) LIKE '%''HRM'', ''CRM'', ''Journal''%')
  LOOP
    def := pg_get_functiondef(f.oid);
    fixed := replace(replace(replace(def,
      '''Projects'', ''HRM'', ''CRM'')', '''Projects'', ''HRM'', ''CRM'', ''Manpower'')'),
      '''Projects'', ''HRM'', ''CRM'']', '''Projects'', ''HRM'', ''CRM'', ''Manpower'']'),
      '''HRM'', ''CRM'', ''Journal''', '''HRM'', ''CRM'', ''Manpower'', ''Journal''');
    IF fixed <> def THEN EXECUTE fixed; END IF;
  END LOOP;
END $$;

-- the standard job titles that already exist get a sensible start on the new module (others can be set by the Administrator)
UPDATE client_roles SET permissions = permissions || jsonb_build_object('Manpower', CASE WHEN name = 'Client accountant' THEN 'edit' ELSE 'view' END)
WHERE name IN ('Client accountant', 'Client management', 'Owner', 'Finance') AND NOT permissions ? 'Manpower';

-- ---------------------------------------------------------------------------
-- Accounts: added to a company's chart only while it has the module.
-- ---------------------------------------------------------------------------
CREATE FUNCTION add_manpower_accounts(p_company uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO accounts (company_id, code, name, name_ar, type, cost_centre_required)
  SELECT p_company, v.code, v.name, v.name_ar, v.type::account_type, v.cc
  FROM (VALUES
    ('1155', 'Employee salary advances',            'سلف رواتب الموظفين',                      'asset',     false),
    ('1160', 'Retention receivable',                'مستحقات الضمان المحتجز',                   'asset',     false),
    ('1170', 'Unbilled revenue (accrued)',          'إيرادات مستحقة غير مفوترة',                'asset',     false),
    ('2240', 'Leave provision',                     'مخصص الإجازات',                           'liability', false),
    ('4110', 'Manpower rental revenue',             'إيرادات تأجير العمالة',                    'income',    false),
    ('4120', 'Recharge income',                     'إيرادات إعادة تحميل التكاليف',             'income',    false),
    ('5010', 'Direct labour cost',                  'تكلفة العمالة المباشرة',                   'expense',   true),
    ('5215', 'Employer social insurance, direct labour', 'تأمينات صاحب العمل، عمالة مباشرة',    'expense',   true),
    ('5225', 'Leave accrual expense',               'مصروف مخصص الإجازات',                     'expense',   true)
  ) v(code, name, name_ar, type, cc)
  WHERE EXISTS (SELECT 1 FROM companies c WHERE c.id = p_company AND 'Manpower' = ANY (c.modules))
  ON CONFLICT (company_id, code) DO NOTHING
$$;
REVOKE ALL ON FUNCTION add_manpower_accounts(uuid) FROM PUBLIC;

CREATE FUNCTION companies_manpower_accounts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF 'Manpower' = ANY (NEW.modules) THEN PERFORM add_manpower_accounts(NEW.id); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER companies_manpower_accounts AFTER INSERT OR UPDATE OF modules ON companies
  FOR EACH ROW EXECUTE FUNCTION companies_manpower_accounts();

-- ---------------------------------------------------------------------------
-- Rules: the company's own values over the defaults in code (src/manpower/rules.ts). Only what the company changed is stored, with when it
-- was last reviewed and whether it has been confirmed against an official source.
-- ---------------------------------------------------------------------------
CREATE TABLE manpower_settings (
  company_id   uuid PRIMARY KEY REFERENCES companies(id),
  rules        jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(rules) = 'object'),
  reviews      jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(reviews) = 'object'),   -- key -> {reviewed, status, by}
  updated_by   uuid REFERENCES users(id),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Contracts with customers, and their rate cards
-- ---------------------------------------------------------------------------
CREATE TABLE manpower_contracts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  number              text NOT NULL CHECK (btrim(number) <> ''),
  customer_id         uuid NOT NULL REFERENCES contacts(id),
  reference           text,                                   -- the customer's own reference or order number
  start_date          date NOT NULL,
  end_date            date,
  billing_cycle       text NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('weekly', 'monthly')),
  cut_off_day         int NOT NULL DEFAULT 0 CHECK (cut_off_day BETWEEN 0 AND 31),    -- 0 = the calendar month
  payment_terms_days  int NOT NULL DEFAULT 30 CHECK (payment_terms_days BETWEEN 0 AND 365),
  ot_mult             int NOT NULL DEFAULT 150 CHECK (ot_mult BETWEEN 100 AND 500),   -- % of the bill rate
  rest_day_mult       int NOT NULL DEFAULT 150 CHECK (rest_day_mult BETWEEN 100 AND 500),
  holiday_mult        int NOT NULL DEFAULT 150 CHECK (holiday_mult BETWEEN 100 AND 500),
  min_guaranteed_hours numeric(8,2) NOT NULL DEFAULT 0 CHECK (min_guaranteed_hours >= 0),
  retention_pct       numeric(5,2) NOT NULL DEFAULT 0 CHECK (retention_pct BETWEEN 0 AND 100),
  vat_code            text NOT NULL DEFAULT 'standard' CHECK (vat_code IN ('standard', 'zero', 'exempt', 'out_of_scope')),
  cost_centre_id      uuid REFERENCES cost_centres(id),
  pass_through        boolean NOT NULL DEFAULT false,         -- the customer agreed to be charged pass-through costs
  status              text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'ended', 'cancelled')),
  notes               text,
  created_by          uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number),
  UNIQUE (company_id, id),
  CHECK (end_date IS NULL OR end_date >= start_date)
);

CREATE TABLE manpower_rates (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  contract_id    uuid NOT NULL REFERENCES manpower_contracts(id),
  role           text NOT NULL CHECK (btrim(role) <> ''),
  per            text NOT NULL CHECK (per IN ('hour', 'day', 'month')),
  rate           numeric(18,2) NOT NULL CHECK (rate > 0),
  effective_from date NOT NULL,
  effective_to   date,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (contract_id, role, effective_from),
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);

-- ---------------------------------------------------------------------------
-- Assignments: a worker placed at a customer under a contract
-- ---------------------------------------------------------------------------
CREATE TABLE manpower_assignments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  contract_id    uuid NOT NULL REFERENCES manpower_contracts(id),
  worker_id      uuid NOT NULL REFERENCES contacts(id),    -- an HRM employee (has an employee_profiles row)
  role           text NOT NULL CHECK (btrim(role) <> ''),
  site           text,
  start_date     date NOT NULL,
  end_date       date,
  bill_rate      numeric(18,2) NOT NULL CHECK (bill_rate > 0),
  bill_per       text NOT NULL DEFAULT 'hour' CHECK (bill_per IN ('hour', 'day', 'month')),
  shift_pattern  text,
  status         text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'active', 'ended', 'cancelled')),
  replaces_id    uuid REFERENCES manpower_assignments(id),
  allow_overlap  boolean NOT NULL DEFAULT false,
  via_ajeer      boolean NOT NULL DEFAULT false,
  ajeer_no       text,
  ajeer_from     date,
  ajeer_to       date,
  ajeer_status   text CHECK (ajeer_status IN ('requested', 'active', 'expired', 'cancelled')),
  created_by     uuid NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  CHECK (end_date IS NULL OR end_date >= start_date),
  CHECK (NOT via_ajeer OR (ajeer_no IS NOT NULL AND btrim(ajeer_no) <> '' AND ajeer_to IS NOT NULL)),
  CHECK (ajeer_from IS NULL OR ajeer_to IS NULL OR ajeer_to >= ajeer_from)
);
CREATE INDEX manpower_assignments_worker ON manpower_assignments (worker_id, start_date);

-- What the worker is paid on this assignment, if it differs from the HRM record. Only people with HRM access may read or change it (the API
-- enforces it; the table is separate so the assignment itself carries no pay).
CREATE TABLE manpower_assignment_pay (
  assignment_id uuid PRIMARY KEY REFERENCES manpower_assignments(id),
  company_id    uuid NOT NULL REFERENCES companies(id),
  pay_rate      numeric(18,2) NOT NULL CHECK (pay_rate > 0),
  pay_per       text NOT NULL DEFAULT 'hour' CHECK (pay_per IN ('hour', 'day', 'month')),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Pass-through charge types (mobilisation, uniform, accommodation, transport, iqama and visa fees, insurance, training...). Optional: billed to
-- the customer with an optional mark-up, or absorbed.
CREATE TABLE manpower_charge_types (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id),
  code               text NOT NULL CHECK (btrim(code) <> ''),
  name               text NOT NULL CHECK (btrim(name) <> ''),
  name_ar            text,
  markup_pct         numeric(6,2) NOT NULL DEFAULT 0 CHECK (markup_pct >= 0 AND markup_pct <= 1000),
  billable           boolean NOT NULL DEFAULT true,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

-- ---------------------------------------------------------------------------
-- Rules enforced by the database
-- ---------------------------------------------------------------------------
CREATE FUNCTION before_manpower_assignment() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE k manpower_contracts; clash manpower_assignments;
BEGIN
  SELECT * INTO k FROM manpower_contracts WHERE id = NEW.contract_id;
  IF k.company_id <> NEW.company_id THEN RAISE EXCEPTION 'The contract belongs to another company.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM employee_profiles p WHERE p.contact_id = NEW.worker_id AND p.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'The worker must be an employee in HRM first.';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.company_id <> OLD.company_id THEN RAISE EXCEPTION 'An assignment stays with its company.'; END IF;
  IF NEW.status = 'active' AND NEW.via_ajeer THEN
    IF NEW.ajeer_to < current_date OR coalesce(NEW.ajeer_status, '') IN ('expired', 'cancelled') THEN
      RAISE EXCEPTION 'The Ajeer permit has expired: the assignment cannot be active.';
    END IF;
  END IF;
  IF NEW.status IN ('planned', 'active') AND NOT NEW.allow_overlap THEN
    SELECT * INTO clash FROM manpower_assignments a
     WHERE a.worker_id = NEW.worker_id AND a.id <> NEW.id AND a.status IN ('planned', 'active')
       AND daterange(a.start_date, coalesce(a.end_date, 'infinity'), '[]') && daterange(NEW.start_date, coalesce(NEW.end_date, 'infinity'), '[]')
     LIMIT 1;
    IF FOUND THEN RAISE EXCEPTION 'The worker already has an assignment in these dates. Allow overlap on the assignment if that is meant.'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER manpower_assignments_rules BEFORE INSERT OR UPDATE ON manpower_assignments FOR EACH ROW EXECUTE FUNCTION before_manpower_assignment();

CREATE FUNCTION before_manpower_rate() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM manpower_contracts k WHERE k.id = NEW.contract_id AND k.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'The contract belongs to another company.';
  END IF;
  IF EXISTS (SELECT 1 FROM manpower_rates r WHERE r.contract_id = NEW.contract_id AND lower(r.role) = lower(NEW.role) AND r.id <> NEW.id
               AND daterange(r.effective_from, coalesce(r.effective_to, 'infinity'), '[]') && daterange(NEW.effective_from, coalesce(NEW.effective_to, 'infinity'), '[]')) THEN
    RAISE EXCEPTION 'This role already has a rate for these dates. End the old rate first.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER manpower_rates_rules BEFORE INSERT OR UPDATE ON manpower_rates FOR EACH ROW EXECUTE FUNCTION before_manpower_rate();

CREATE FUNCTION before_manpower_contract() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = NEW.customer_id AND c.company_id = NEW.company_id AND c.is_customer) THEN
    RAISE EXCEPTION 'Choose one of your customers.';
  END IF;
  IF NEW.cost_centre_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cost_centres cc WHERE cc.id = NEW.cost_centre_id AND cc.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'The cost centre belongs to another company.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER manpower_contracts_rules BEFORE INSERT OR UPDATE ON manpower_contracts FOR EACH ROW EXECUTE FUNCTION before_manpower_contract();

-- ---------------------------------------------------------------------------
-- Row-level security and audit: everyone in the company reads; those who may post write. Nothing here is a posted entry; the money side
-- (invoices, payroll, journals) keeps its own immutability.
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['manpower_settings', 'manpower_contracts', 'manpower_rates', 'manpower_assignments', 'manpower_assignment_pay', 'manpower_charge_types'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_update', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO nusuh_app', t);
  END LOOP;
END $$;
CREATE POLICY manpower_rates_delete ON manpower_rates FOR DELETE USING (app_has_role(company_id, posting_roles()));
CREATE POLICY manpower_assignment_pay_delete ON manpower_assignment_pay FOR DELETE USING (app_has_role(company_id, posting_roles()));
GRANT DELETE ON manpower_rates, manpower_assignment_pay TO nusuh_app;

-- companies that already have the module (none yet) get their accounts
SELECT add_manpower_accounts(id) FROM companies WHERE 'Manpower' = ANY (modules);
