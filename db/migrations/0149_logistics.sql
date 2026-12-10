-- 0149 Logistics, step L1: the industry and the optional module, its accounts, the starting access of the standard job titles, and the tables for
-- locations, drivers, vehicles, customer price lists and jobs.
--
-- Logistics is an OPTIONAL MODULE that stands on its own (owner's decision, 2026-12-10): a company may buy it without Human resources, CRM,
-- Assets or Inventory. So no Logistics table points at the data of another optional module. They point only at the always-on core
-- (companies, users, contacts, cost centres, documents, accounts) and at each other. Links to HR, Assets or Inventory, where a company has them,
-- are added later as separate, optional steps and never as a requirement. A company without the module gets none of its accounts.

-- ---------------------------------------------------------------------------
-- The industry and the module: the checks, and each function that spells the list of modules out (rewritten from its own current definition,
-- so nothing else in it changes).
-- ---------------------------------------------------------------------------
ALTER TABLE companies DROP CONSTRAINT companies_industry_check;
ALTER TABLE companies ADD CONSTRAINT companies_industry_check
  CHECK (industry IN ('trading', 'retail', 'restaurant', 'hospitality', 'services', 'construction', 'manpower', 'logistics', 'manufacturing', 'other'));

ALTER TABLE companies DROP CONSTRAINT companies_modules_check;
ALTER TABLE companies ADD CONSTRAINT companies_modules_check
  CHECK (modules <@ ARRAY['Inventory', 'Restaurant', 'Assets', 'Projects', 'HRM', 'CRM', 'Rentals', 'Rooms', 'Manpower', 'Logistics', 'Portal']);

ALTER TABLE client_roles DROP CONSTRAINT client_roles_requires_module_check;
ALTER TABLE client_roles ADD CONSTRAINT client_roles_requires_module_check
  CHECK (requires_module IS NULL OR requires_module IN ('Inventory', 'Restaurant', 'Rooms', 'Assets', 'Rentals', 'Projects', 'HRM', 'CRM', 'Manpower', 'Logistics', 'Portal'));

DO $$
DECLARE f record; def text; fixed text; n int := 0;
BEGIN
  FOR f IN SELECT p.oid, p.proname FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
           WHERE ns.nspname = 'public' AND p.prokind = 'f'
             AND pg_get_functiondef(p.oid) LIKE '%''HRM'', ''CRM'', ''Manpower''%' AND pg_get_functiondef(p.oid) NOT LIKE '%Logistics%'
  LOOP
    def := pg_get_functiondef(f.oid);
    fixed := replace(def, '''HRM'', ''CRM'', ''Manpower''', '''HRM'', ''CRM'', ''Manpower'', ''Logistics''');
    IF f.proname = 'add_default_client_roles' THEN
      -- Finance looks at it; Operations works in it and, like its other modules, sees no amounts
      fixed := replace(fixed, '"CRM":"view","Manpower":"view"}', '"CRM":"view","Manpower":"view","Logistics":"view"}');
      fixed := replace(fixed, '"Projects":"edit","Assets":"view"}', '"Projects":"edit","Assets":"view","Logistics":"edit"}');
      fixed := replace(fixed, '"hideAmounts":["Inventory","Restaurant","Rooms","Rentals","Projects","Assets"]', '"hideAmounts":["Inventory","Restaurant","Rooms","Rentals","Projects","Assets","Logistics"]');
    END IF;
    IF fixed <> def THEN EXECUTE fixed; n := n + 1; END IF;
  END LOOP;
  IF n < 9 THEN RAISE EXCEPTION 'Logistics: expected to update at least 9 functions that list the modules, updated %', n; END IF;
END $$;

-- the standard job titles that already exist get a start on the new module (an Administrator can change it). A title that was edited keeps its choices.
UPDATE client_roles SET permissions = permissions || jsonb_build_object('Logistics', CASE WHEN name = 'Client accountant' THEN 'edit' ELSE 'view' END)
WHERE name IN ('Client accountant', 'Client management', 'Owner', 'Finance') AND NOT permissions ? 'Logistics';
-- Operations works in Logistics only where the title still hides amounts (so it cannot see a rate or a price); a title that shows amounts gets nothing here
UPDATE client_roles SET permissions = permissions || '{"Logistics":"edit"}'::jsonb,
                        limits = jsonb_set(limits, '{hideAmounts}', (limits -> 'hideAmounts') || '"Logistics"'::jsonb)
WHERE name = 'Operations' AND NOT permissions ? 'Logistics' AND jsonb_typeof(limits -> 'hideAmounts') = 'array' AND NOT (limits -> 'hideAmounts') ? 'Logistics';

-- ---------------------------------------------------------------------------
-- Accounts: added to a company's chart only while it has the module, and they stay (a posted account is never removed).
-- ---------------------------------------------------------------------------
CREATE FUNCTION add_logistics_accounts(p_company uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO accounts (company_id, code, name, name_ar, type, cost_centre_required)
  SELECT p_company, v.code, v.name, v.name_ar, v.type::account_type, v.cc
  FROM (VALUES
    ('4130', 'Freight revenue',                   'إيرادات الشحن',                 'income',  false),
    ('5310', 'Vehicle fuel',                      'وقود المركبات',                  'expense', true),
    ('5320', 'Vehicle maintenance and tyres',     'صيانة المركبات والإطارات',        'expense', true),
    ('5330', 'Tolls and permits',                 'الرسوم والتصاريح',               'expense', true),
    ('5340', 'Driver trip allowances',            'بدلات رحلات السائقين',            'expense', true),
    ('5350', 'Subcontracted freight cost',        'تكلفة الشحن من الباطن',          'expense', true)
  ) v(code, name, name_ar, type, cc)
  WHERE EXISTS (SELECT 1 FROM companies c WHERE c.id = p_company AND 'Logistics' = ANY (c.modules))
  ON CONFLICT (company_id, code) DO NOTHING
$$;
REVOKE ALL ON FUNCTION add_logistics_accounts(uuid) FROM PUBLIC;

CREATE FUNCTION companies_logistics_accounts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF 'Logistics' = ANY (NEW.modules) THEN PERFORM add_logistics_accounts(NEW.id); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER companies_logistics_accounts AFTER INSERT OR UPDATE OF modules ON companies
  FOR EACH ROW EXECUTE FUNCTION companies_logistics_accounts();

-- ---------------------------------------------------------------------------
-- Locations: depots, customer sites, ports. Their own list: a company with Inventory may later link one to a warehouse, but never needs to.
-- ---------------------------------------------------------------------------
CREATE TABLE logistics_locations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  name       text NOT NULL CHECK (btrim(name) <> ''),
  name_ar    text,
  kind       text NOT NULL DEFAULT 'other' CHECK (kind IN ('depot', 'customer_site', 'port', 'other')),
  city       text,
  address    text,
  notes      text,
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, name),
  UNIQUE (company_id, id)
);

-- ---------------------------------------------------------------------------
-- Drivers: their own list (name, phone, licence). Not Human resources: pay stays wherever the company keeps it.
-- ---------------------------------------------------------------------------
CREATE TABLE logistics_drivers (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  name           text NOT NULL CHECK (btrim(name) <> ''),
  name_ar        text,
  phone          text,
  id_number      text,
  licence_no     text,
  licence_expiry date,
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  notes          text,
  created_by     uuid NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX logistics_drivers_licence ON logistics_drivers (company_id, lower(licence_no)) WHERE licence_no IS NOT NULL AND btrim(licence_no) <> '';

-- ---------------------------------------------------------------------------
-- Vehicles: plate, type, capacity, the dates that expire. The cost centre is optional here and used by the vehicle-cost step.
-- ---------------------------------------------------------------------------
CREATE TABLE logistics_vehicles (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  plate_no            text NOT NULL CHECK (btrim(plate_no) <> ''),
  name                text,
  vehicle_type        text NOT NULL DEFAULT 'truck' CHECK (vehicle_type IN ('truck', 'trailer', 'van', 'pickup', 'car', 'other')),
  capacity_kg         numeric(12,2) CHECK (capacity_kg IS NULL OR capacity_kg >= 0),
  make                text,
  model               text,
  model_year          int CHECK (model_year IS NULL OR model_year BETWEEN 1950 AND 2100),
  registration_expiry date,
  insurance_expiry    date,
  inspection_expiry   date,
  cost_centre_id      uuid,
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'sold')),
  notes               text,
  created_by          uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, plate_no),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, cost_centre_id) REFERENCES cost_centres (company_id, id)
);

-- ---------------------------------------------------------------------------
-- Price lists: what a trip costs a customer (or everyone, when no customer is named). Amounts are in riyals.
-- ---------------------------------------------------------------------------
CREATE TABLE logistics_rates (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),
  customer_id             uuid REFERENCES contacts(id),
  name                    text NOT NULL CHECK (btrim(name) <> ''),
  basis                   text NOT NULL CHECK (basis IN ('trip', 'km', 'ton', 'container', 'pallet', 'day')),
  unit_price              numeric(18,2) NOT NULL CHECK (unit_price >= 0),
  origin_id               uuid,
  destination_id          uuid,
  waiting_hour_rate       numeric(18,2) NOT NULL DEFAULT 0 CHECK (waiting_hour_rate >= 0),
  extra_stop_rate         numeric(18,2) NOT NULL DEFAULT 0 CHECK (extra_stop_rate >= 0),
  fuel_surcharge_rate_pct numeric(6,2) NOT NULL DEFAULT 0 CHECK (fuel_surcharge_rate_pct BETWEEN 0 AND 100),
  vat_code                text NOT NULL DEFAULT 'standard' CHECK (vat_code IN ('standard', 'zero', 'exempt', 'out_of_scope')),
  valid_from              date NOT NULL DEFAULT current_date,
  valid_to                date,
  status                  text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by              uuid NOT NULL REFERENCES users(id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  FOREIGN KEY (company_id, origin_id) REFERENCES logistics_locations (company_id, id),
  FOREIGN KEY (company_id, destination_id) REFERENCES logistics_locations (company_id, id)
);

-- ---------------------------------------------------------------------------
-- Jobs: one shipment from pickup to delivery. "Job completed" (status delivered) is pressed by the operations team; the accountant then creates
-- the draft invoice from it (a later step). document_id is that invoice, set only by that step.
-- ---------------------------------------------------------------------------
CREATE TABLE logistics_jobs (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  number               text NOT NULL CHECK (btrim(number) <> ''),
  customer_id          uuid NOT NULL REFERENCES contacts(id),
  status               text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'assigned', 'in_transit', 'delivered', 'invoiced', 'cancelled')),
  pickup_location_id   uuid,
  pickup_text          text,
  delivery_location_id uuid,
  delivery_text        text,
  pickup_at            timestamptz,
  delivery_due         date,
  cargo_description    text,
  weight_kg            numeric(12,2) CHECK (weight_kg IS NULL OR weight_kg >= 0),
  quantity             numeric(12,3) CHECK (quantity IS NULL OR quantity >= 0),
  distance_km          numeric(10,1) CHECK (distance_km IS NULL OR distance_km >= 0),
  waiting_hours        numeric(6,2) NOT NULL DEFAULT 0 CHECK (waiting_hours >= 0),
  extra_stops          int NOT NULL DEFAULT 0 CHECK (extra_stops BETWEEN 0 AND 100),
  vehicle_id           uuid,
  driver_id            uuid,
  rate_id              uuid,
  agreed_amount        numeric(18,2) CHECK (agreed_amount IS NULL OR agreed_amount >= 0),
  transport_doc_no     text,                     -- the electronic transport document's number, kept as typed (no connection to any authority's system)
  customer_reference   text,
  notes                text,
  completed_at         timestamptz,
  completed_by         uuid REFERENCES users(id),
  document_id          uuid REFERENCES documents(id),
  created_by           uuid NOT NULL REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, pickup_location_id)   REFERENCES logistics_locations (company_id, id),
  FOREIGN KEY (company_id, delivery_location_id) REFERENCES logistics_locations (company_id, id),
  FOREIGN KEY (company_id, vehicle_id)           REFERENCES logistics_vehicles (company_id, id),
  FOREIGN KEY (company_id, driver_id)            REFERENCES logistics_drivers (company_id, id),
  FOREIGN KEY (company_id, rate_id)              REFERENCES logistics_rates (company_id, id),
  CHECK ((status IN ('delivered', 'invoiced')) = (completed_at IS NOT NULL)),
  CHECK ((status = 'invoiced') = (document_id IS NOT NULL))
);
CREATE INDEX logistics_jobs_status ON logistics_jobs (company_id, status);

-- a customer must be a contact of the same company (the database checks it, since the pointer is to a table shared with every module)
CREATE FUNCTION logistics_same_company() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.customer_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = NEW.customer_id AND c.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'The customer belongs to another company.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER logistics_rates_company BEFORE INSERT OR UPDATE ON logistics_rates FOR EACH ROW EXECUTE FUNCTION logistics_same_company();
CREATE TRIGGER logistics_jobs_company  BEFORE INSERT OR UPDATE ON logistics_jobs  FOR EACH ROW EXECUTE FUNCTION logistics_same_company();

-- the steps a job may take: draft -> assigned -> in transit -> delivered (completed) -> invoiced; it may go back one step before it is invoiced, and
-- be cancelled until it is delivered. Delivered stamps the time and the person; going back clears them. An invoiced or cancelled job is final.
CREATE FUNCTION before_logistics_job_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status <> OLD.status THEN
    IF OLD.status IN ('invoiced', 'cancelled') THEN
      RAISE EXCEPTION 'A % job cannot change any more.', OLD.status USING ERRCODE = '23514';
    END IF;
    IF NOT ((OLD.status = 'draft'      AND NEW.status IN ('assigned', 'cancelled'))
         OR (OLD.status = 'assigned'   AND NEW.status IN ('draft', 'in_transit', 'cancelled'))
         OR (OLD.status = 'in_transit' AND NEW.status IN ('assigned', 'delivered', 'cancelled'))
         OR (OLD.status = 'delivered'  AND NEW.status IN ('in_transit', 'invoiced'))) THEN
      RAISE EXCEPTION 'A job cannot go from % to %.', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'delivered' THEN
      NEW.completed_at := coalesce(NEW.completed_at, now());
      NEW.completed_by := coalesce(NEW.completed_by, app_user_id());
    ELSIF NEW.status <> 'invoiced' THEN
      NEW.completed_at := NULL; NEW.completed_by := NULL;
    END IF;
  ELSIF TG_OP = 'INSERT' AND NEW.status <> 'draft' THEN
    RAISE EXCEPTION 'A new job starts as a draft.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER logistics_jobs_steps BEFORE INSERT OR UPDATE ON logistics_jobs FOR EACH ROW EXECUTE FUNCTION before_logistics_job_change();

-- ---------------------------------------------------------------------------
-- Audit and row-level security: members read their company's rows; the posting roles write. Nothing is deleted (archive, inactive, cancelled).
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['logistics_locations', 'logistics_drivers', 'logistics_vehicles', 'logistics_rates', 'logistics_jobs'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_update', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO nusuh_app', t);
  END LOOP;
END $$;

-- companies that already have the module (none today) get the accounts too
SELECT add_logistics_accounts(id) FROM companies WHERE 'Logistics' = ANY (modules);
