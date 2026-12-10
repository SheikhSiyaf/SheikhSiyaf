-- Logistics, step L2: every vehicle has a cost centre of its own, and a vehicle cost (fuel, maintenance, tolls, driver allowance, other) is entered once and
-- posted as an ordinary expense on that cost centre. The expense is the existing expense document (nothing new posts to the ledger), so VAT, the payee,
-- the bank or cash account, voiding, locked months and the audit log all work as they do in Expenses. A vehicle cost never needs HRM, CRM, Assets or
-- Inventory; a vehicle is not linked to a fixed asset here (a company that buys Assets enters those entries itself, or a later optional step links them).

-- the new kind of cost centre. (It is not used in this file; the service creates the cost centres, after this has committed.)
ALTER TYPE cc_kind ADD VALUE IF NOT EXISTS 'vehicle';

CREATE TABLE logistics_vehicle_costs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  vehicle_id   uuid NOT NULL,
  job_id       uuid,
  kind         text NOT NULL CHECK (kind IN ('fuel', 'maintenance', 'tolls', 'allowance', 'other')),
  cost_date    date NOT NULL,
  -- the expense that holds the amounts, the VAT, the payee and the journal entry
  document_id  uuid NOT NULL UNIQUE REFERENCES documents (id),
  odometer_km  numeric(12,1) CHECK (odometer_km IS NULL OR odometer_km >= 0),
  litres       numeric(12,2) CHECK (litres IS NULL OR litres >= 0),
  notes        text,
  created_by   uuid NOT NULL REFERENCES users (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, vehicle_id) REFERENCES logistics_vehicles (company_id, id),
  FOREIGN KEY (company_id, job_id)     REFERENCES logistics_jobs (company_id, id)
);
CREATE INDEX logistics_vehicle_costs_vehicle ON logistics_vehicle_costs (company_id, vehicle_id, cost_date DESC);
CREATE INDEX logistics_vehicle_costs_job     ON logistics_vehicle_costs (job_id) WHERE job_id IS NOT NULL;

-- documents has no (company_id, id) key, so the same-company and the type are checked here, as logistics_same_company does for customers
CREATE FUNCTION logistics_cost_document() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = NEW.document_id AND d.company_id = NEW.company_id AND d.type = 'expense') THEN
    RAISE EXCEPTION 'A vehicle cost must carry an expense of its own company.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER logistics_vehicle_costs_document BEFORE INSERT ON logistics_vehicle_costs FOR EACH ROW EXECUTE FUNCTION logistics_cost_document();

-- a recorded cost is never edited or deleted: a wrong one is corrected by voiding its expense (Expenses), which posts a reversal
CREATE FUNCTION logistics_cost_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A recorded vehicle cost cannot be changed. Void its expense and record it again.' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER logistics_vehicle_costs_final BEFORE UPDATE OR DELETE ON logistics_vehicle_costs FOR EACH ROW EXECUTE FUNCTION logistics_cost_final();

CREATE TRIGGER logistics_vehicle_costs_audit AFTER INSERT OR UPDATE OR DELETE ON logistics_vehicle_costs FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE logistics_vehicle_costs ENABLE ROW LEVEL SECURITY;
CREATE POLICY logistics_vehicle_costs_read   ON logistics_vehicle_costs FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY logistics_vehicle_costs_insert ON logistics_vehicle_costs FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT ON logistics_vehicle_costs TO nusuh_app;
