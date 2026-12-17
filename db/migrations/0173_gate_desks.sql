-- Gate desks, step 1. The gate pass (0167) knew only delivery notes. Now:
--   * a goods-received note can carry the truck that brought the goods, exactly like a delivery note (a stock adjustment never carries a truck);
--   * a truck is Ready when it has at least one goods note and every goods note on it is issued;
--   * a truck that carries no goods (an empty truck, a visitor) may leave only with a reason, recorded with who and when;
--   * the Storekeeper is a standard title that opens straight into the warehouse desk (counter only), Inventory only, no amounts.
-- Nothing here posts to the ledger.

ALTER TABLE gate_visits ADD COLUMN release_reason text;
ALTER TABLE gate_visits ADD CONSTRAINT gate_visits_reason_only_when_left CHECK (release_reason IS NULL OR status = 'left');

-- a goods note may carry a truck only while that truck is inside
CREATE OR REPLACE FUNCTION before_stock_note_gate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE st text;
BEGIN
  IF NEW.gate_visit_id IS NULL THEN RETURN NEW; END IF;
  IF NEW.adjustment THEN RAISE EXCEPTION 'A stock adjustment does not carry a truck.' USING ERRCODE = '23514'; END IF;
  IF TG_OP = 'UPDATE' AND OLD.gate_visit_id IS NOT DISTINCT FROM NEW.gate_visit_id AND NOT (OLD.status = 'draft' AND NEW.status = 'posted') THEN RETURN NEW; END IF;
  SELECT status INTO st FROM gate_visits WHERE id = NEW.gate_visit_id;
  IF st IS DISTINCT FROM 'inside' THEN RAISE EXCEPTION 'That truck is not inside the gate (it has left or was cancelled).' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;

-- the rules for a visit: who runs the gate, ready before exit (or a reason when there are no goods), nothing changes once it has left
CREATE OR REPLACE FUNCTION before_gate_visit_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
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
    -- ready = every goods note on the truck is issued, and there is at least one; a truck with no goods needs a reason instead
    IF drafts > 0 OR (posted = 0 AND btrim(coalesce(NEW.release_reason, '')) = '') THEN
      RAISE EXCEPTION 'The truck is not ready: every goods note on it must be issued first, or give a reason when it carries no goods.' USING ERRCODE = '23514';
    END IF;
    IF posted > 0 THEN NEW.release_reason := NULL; ELSE NEW.release_reason := btrim(NEW.release_reason); END IF;
    NEW.left_at := now(); NEW.released_by := app_user_id();
  ELSIF NEW.status = 'cancelled' THEN
    IF posted > 0 THEN RAISE EXCEPTION 'A goods note was already issued for this truck, so the visit cannot be cancelled.' USING ERRCODE = '23514'; END IF;
    IF NEW.cancel_reason IS NULL OR btrim(NEW.cancel_reason) = '' THEN RAISE EXCEPTION 'Give a reason for cancelling.' USING ERRCODE = '23514'; END IF;
    NEW.cancelled_at := now();
    UPDATE stock_notes SET gate_visit_id = NULL WHERE gate_visit_id = OLD.id AND status = 'draft';   -- the drafts are free again
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- The Storekeeper title: the warehouse desk only (counter only), Inventory only, no amounts; needs the Inventory module.
-- pos_mode is set in the same insert, only for a title being created now: an Administrator who turned the counter off for a Storekeeper
-- is not overruled the next time the standard titles are added.
-- ---------------------------------------------------------------------------
DO $$
DECLARE def text; fixed text;
BEGIN
  def := pg_get_functiondef('add_default_client_roles(uuid)'::regprocedure);
  fixed := replace(def, $q$"hideAmounts":["Inventory"]}'::jsonb, 'Inventory', 10)$q$, $q$"hideAmounts":["Inventory"]}'::jsonb, 'Inventory', 10),
    ('Storekeeper', 'أمين المخزن', 'The warehouse desk: goods in and out with the trucks at the gate. Sees no prices, invoices or reports', 'none',
      '{"Inventory":"edit"}'::jsonb, false, NULL, false, '{"hideAmounts":["Inventory"]}'::jsonb, 'Inventory', 11)$q$);
  IF fixed = def THEN RAISE EXCEPTION 'Storekeeper title: the standard job titles were not found where expected'; END IF;
  def := fixed;
  fixed := replace(def, 'can_manage_users, limits, requires_module)', 'can_manage_users, limits, requires_module, pos_mode)');
  fixed := replace(fixed, 'v.manages, v.limits, v.requires', $q$v.manages, v.limits, v.requires, (v.name = 'Storekeeper')$q$);
  IF fixed = def THEN RAISE EXCEPTION 'Storekeeper title: the standard job titles could not be put on the counter'; END IF;
  EXECUTE fixed;
END $$;

-- firms that already have the standard titles get this one (a firm that deleted another title does not get it back)
INSERT INTO client_roles (firm_id, name, name_ar, description, permissions, can_approve, default_for, can_manage_users, limits, requires_module, pos_mode)
SELECT f.id, 'Storekeeper', 'أمين المخزن', 'The warehouse desk: goods in and out with the trucks at the gate. Sees no prices, invoices or reports',
       (SELECT jsonb_object_agg(k, CASE WHEN k = 'Inventory' THEN 'edit' ELSE 'none' END)
        FROM unnest(ARRAY['Sales', 'Purchases', 'Expenses', 'Bank', 'Inventory', 'Restaurant', 'Assets', 'Rentals', 'Rooms', 'Projects',
                          'HRM', 'CRM', 'Manpower', 'Logistics', 'Production', 'Journal', 'Ledger', 'Ownership', 'OwnerReports', 'Reports']) k),
       false, NULL, false, '{"hideAmounts":["Inventory"]}'::jsonb, 'Inventory', true
FROM firms f
WHERE EXISTS (SELECT 1 FROM client_roles r WHERE r.firm_id = f.id AND lower(r.name) = 'operations')
  AND NOT EXISTS (SELECT 1 FROM client_roles r WHERE r.firm_id = f.id AND lower(r.name) = 'storekeeper');
