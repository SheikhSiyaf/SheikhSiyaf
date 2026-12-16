-- Gate pass (Inventory): security registers a truck when it arrives; operations picks it on a delivery note; once that note is posted the truck
-- shows "Ready" and security approves the exit. Nothing here posts to the ledger: it is a record of who came in, with what, and who let it leave.
-- A delivery note does not need a truck: a company that does not use the gate simply never registers one.

-- ---------------------------------------------------------------------------
-- Who may run the gate: the company Administrator, the firm's own staff (no client title), and a title whose limits say gateOnly (Security).
-- ---------------------------------------------------------------------------
CREATE FUNCTION app_can_gate(p_company uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT app_is_company_admin(p_company)
      OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = app_user_id() AND m.company_id = p_company AND m.client_role_id IS NULL)
      OR coalesce((SELECT (r.limits ->> 'gateOnly') = 'true' FROM memberships m JOIN client_roles r ON r.id = m.client_role_id
                   WHERE m.user_id = app_user_id() AND m.company_id = p_company), false)
$$;
REVOKE ALL ON FUNCTION app_can_gate(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_can_gate(uuid) TO nusuh_app;

-- ---------------------------------------------------------------------------
-- One row per truck visit.
-- ---------------------------------------------------------------------------
CREATE TABLE gate_visits (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  number           text NOT NULL CHECK (btrim(number) <> ''),
  truck_number     text NOT NULL CHECK (btrim(truck_number) <> ''),
  truck_type       text,
  driver_name      text NOT NULL CHECK (btrim(driver_name) <> ''),
  driver_id_number text NOT NULL CHECK (btrim(driver_id_number) <> ''),   -- Iqama, national ID or passport number, kept as typed
  driver_phone     text,
  transporter      text,
  notes            text,
  status           text NOT NULL DEFAULT 'inside' CHECK (status IN ('inside', 'left', 'cancelled')),
  entered_at       timestamptz NOT NULL DEFAULT now(),
  entered_by       uuid NOT NULL REFERENCES users(id),
  left_at          timestamptz,
  released_by      uuid REFERENCES users(id),
  cancelled_at     timestamptz,
  cancel_reason    text,
  UNIQUE (company_id, number),
  UNIQUE (company_id, id),
  CHECK ((status = 'left') = (left_at IS NOT NULL AND released_by IS NOT NULL)),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
);
-- a truck is inside once at a time
CREATE UNIQUE INDEX gate_visits_one_inside ON gate_visits (company_id, upper(btrim(truck_number))) WHERE status = 'inside';
CREATE INDEX gate_visits_status ON gate_visits (company_id, status, entered_at DESC);

ALTER TABLE stock_notes ADD COLUMN gate_visit_id uuid;
ALTER TABLE stock_notes ADD FOREIGN KEY (company_id, gate_visit_id) REFERENCES gate_visits (company_id, id);
CREATE INDEX stock_notes_gate ON stock_notes (gate_visit_id) WHERE gate_visit_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Numbering (GP-0001 per company) and the rules for a visit.
-- ---------------------------------------------------------------------------
CREATE FUNCTION before_gate_visit_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE posted int; drafts int;
BEGIN
  IF NOT app_can_gate(NEW.company_id) THEN
    RAISE EXCEPTION 'Only the gate (Security) or the Administrator can register trucks and approve their exit.' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'inside' THEN RAISE EXCEPTION 'A truck is registered as inside.' USING ERRCODE = '23514'; END IF;
    PERFORM pg_advisory_xact_lock(hashtext('gate:' || NEW.company_id::text));
    NEW.number := 'GP-' || lpad((SELECT count(*) + 1 FROM gate_visits WHERE company_id = NEW.company_id)::text, 4, '0');
    NEW.entered_by := app_user_id();
    RETURN NEW;
  END IF;
  IF OLD.status <> 'inside' THEN RAISE EXCEPTION 'A truck that has % cannot be changed.', CASE OLD.status WHEN 'left' THEN 'left' ELSE 'been cancelled' END USING ERRCODE = '23514'; END IF;
  IF NEW.number <> OLD.number OR NEW.company_id <> OLD.company_id OR NEW.entered_at <> OLD.entered_at OR NEW.entered_by <> OLD.entered_by THEN
    RAISE EXCEPTION 'The number and the arrival record cannot be changed.' USING ERRCODE = '23514';
  END IF;
  SELECT count(*) FILTER (WHERE status = 'posted'), count(*) FILTER (WHERE status = 'draft') INTO posted, drafts FROM stock_notes WHERE gate_visit_id = OLD.id;
  IF NEW.status = 'left' THEN
    -- ready = at least one delivery note, and every delivery note for this truck posted
    IF posted = 0 OR drafts > 0 THEN
      RAISE EXCEPTION 'The truck is not ready: every delivery note for it must be issued first.' USING ERRCODE = '23514';
    END IF;
    NEW.left_at := now(); NEW.released_by := app_user_id();
  ELSIF NEW.status = 'cancelled' THEN
    IF posted > 0 THEN RAISE EXCEPTION 'A delivery note was already issued for this truck, so the visit cannot be cancelled.' USING ERRCODE = '23514'; END IF;
    IF NEW.cancel_reason IS NULL OR btrim(NEW.cancel_reason) = '' THEN RAISE EXCEPTION 'Give a reason for cancelling.' USING ERRCODE = '23514'; END IF;
    NEW.cancelled_at := now();
    UPDATE stock_notes SET gate_visit_id = NULL WHERE gate_visit_id = OLD.id AND status = 'draft';   -- the drafts are free again
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER gate_visits_steps BEFORE INSERT OR UPDATE ON gate_visits FOR EACH ROW EXECUTE FUNCTION before_gate_visit_change();

-- a delivery note may carry a truck only while that truck is inside, and the truck must not have left before the note is issued
CREATE FUNCTION before_stock_note_gate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE st text;
BEGIN
  IF NEW.gate_visit_id IS NULL THEN RETURN NEW; END IF;
  IF NEW.type <> 'gdn' THEN RAISE EXCEPTION 'Only a delivery note carries a truck.' USING ERRCODE = '23514'; END IF;
  IF TG_OP = 'UPDATE' AND OLD.gate_visit_id IS NOT DISTINCT FROM NEW.gate_visit_id AND NOT (OLD.status = 'draft' AND NEW.status = 'posted') THEN RETURN NEW; END IF;
  SELECT status INTO st FROM gate_visits WHERE id = NEW.gate_visit_id;
  IF st IS DISTINCT FROM 'inside' THEN RAISE EXCEPTION 'That truck is not inside the gate (it has left or was cancelled).' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stock_notes_gate BEFORE INSERT OR UPDATE ON stock_notes FOR EACH ROW EXECUTE FUNCTION before_stock_note_gate();

-- audit, row-level security (members read their company's rows; the posting roles write, the trigger above narrows who at the gate); nothing is deleted
CREATE TRIGGER gate_visits_audit AFTER INSERT OR UPDATE OR DELETE ON gate_visits FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE gate_visits ENABLE ROW LEVEL SECURITY;
CREATE POLICY gate_visits_read   ON gate_visits FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY gate_visits_insert ON gate_visits FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY gate_visits_update ON gate_visits FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE ON gate_visits TO nusuh_app;

-- ---------------------------------------------------------------------------
-- The Security title: sees the gate pass page and nothing else; works only in Inventory, which the company must have.
-- ---------------------------------------------------------------------------
DO $$
DECLARE def text; fixed text;
BEGIN
  def := pg_get_functiondef('add_default_client_roles(uuid)'::regprocedure);
  fixed := replace(def, $q$'HRM', 9)$q$, $q$'HRM', 9),
    ('Security', 'الأمن', 'The gate: registers trucks as they arrive and approves their exit once the delivery note is issued. Sees nothing else', 'none',
      '{"Inventory":"edit"}'::jsonb, false, NULL, false, '{"gateOnly":true,"hideAmounts":["Inventory"]}'::jsonb, 'Inventory', 10)$q$);
  IF fixed = def THEN RAISE EXCEPTION 'Security title: the standard job titles were not found where expected'; END IF;
  EXECUTE fixed;
END $$;

-- firms that already have the standard titles get this one (a firm that deleted another title does not get it back)
INSERT INTO client_roles (firm_id, name, name_ar, description, permissions, can_approve, default_for, can_manage_users, limits, requires_module)
SELECT f.id, 'Security', 'الأمن', 'The gate: registers trucks as they arrive and approves their exit once the delivery note is issued. Sees nothing else',
       (SELECT jsonb_object_agg(k, CASE WHEN k = 'Inventory' THEN 'edit' ELSE 'none' END)
        FROM unnest(ARRAY['Sales', 'Purchases', 'Expenses', 'Bank', 'Inventory', 'Restaurant', 'Assets', 'Rentals', 'Rooms', 'Projects',
                          'HRM', 'CRM', 'Manpower', 'Logistics', 'Production', 'Journal', 'Ledger', 'Ownership', 'OwnerReports', 'Reports']) k),
       false, NULL, false, '{"gateOnly":true,"hideAmounts":["Inventory"]}'::jsonb, 'Inventory'
FROM firms f
WHERE EXISTS (SELECT 1 FROM client_roles r WHERE r.firm_id = f.id AND lower(r.name) = 'operations')
  AND NOT EXISTS (SELECT 1 FROM client_roles r WHERE r.firm_id = f.id AND lower(r.name) = 'security');
